import { useState, useRef, useCallback, useEffect, type SetStateAction } from "react";
import { saveAttachments } from "./use-attachment-store";
import { toast } from "sonner";

export interface Attachment {
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  attachments?: Attachment[];
  /** Legacy DOM cache retained only for stored-data compatibility. */
  cachedHtml?: string;
}

export type ReasoningEffort = "low" | "medium" | "high";

export interface InferenceParams {
  systemPrompt: string;
  temperature: number | null;
  topP: number | null;
  topK: number | null;
  maxTokens: number | null;
  frequencyPenalty: number | null;
  presencePenalty: number | null;
  stop: string;
  seed: number | null;
  reasoningEffort: ReasoningEffort | null;
}

export interface ChatConfig {
  endpoint: string;
  apiKey: string;
  model: string;
  params: InferenceParams;
}

export const defaultParams: InferenceParams = {
  systemPrompt: "",
  temperature: null,
  topP: null,
  topK: null,
  maxTokens: null,
  frequencyPenalty: null,
  presencePenalty: null,
  stop: "",
  seed: null,
  reasoningEffort: null,
};

export function useChat(
  config: ChatConfig,
  onMessagesChange?: (messages: Message[]) => void,
) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const messagesRef = useRef<Message[]>([]);
  const isLoadingRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const onMessagesChangeRef = useRef(onMessagesChange);
  onMessagesChangeRef.current = onMessagesChange;
  const configRef = useRef(config);
  configRef.current = config;

  const updateMessages = useCallback((next: SetStateAction<Message[]>) => {
    setMessages((previous) => {
      const resolved = typeof next === "function" ? next(previous) : next;
      messagesRef.current = resolved;
      return resolved;
    });
  }, []);

  useEffect(() => {
    onMessagesChangeRef.current?.(messages);
  }, [messages]);

  /** Convert a Message to the OpenAI API content format */
  function messageToApi(m: Message): { role: string; content: unknown } {
    if (!m.attachments?.length) {
      return { role: m.role, content: m.content };
    }
    const parts: Record<string, unknown>[] = [];
    for (const a of m.attachments) {
      if (a.mimeType.startsWith("image/")) {
        parts.push({ type: "image_url", image_url: { url: a.dataUrl } });
      } else {
        // For non-image files, include as text with filename context
        parts.push({
          type: "text",
          text: `[Attached file: ${a.name}]`,
        });
      }
    }
    if (m.content) {
      parts.push({ type: "text", text: m.content });
    }
    return { role: m.role, content: parts };
  }

  const loadMessages = useCallback(
    (msgs: Message[] | ((prev: Message[]) => Message[])) => {
      updateMessages(msgs);
    },
    [updateMessages]
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    isLoadingRef.current = false;
    setIsLoading(false);
  }, []);

  /**
   * Core streaming function. Takes the conversation history to send
   * and the assistant message ID to stream into.
   */
  const streamResponse = useCallback(
    async (
      history: { role: string; content: unknown }[],
      assistantId: string,
    ) => {
      const cfg = configRef.current;
      const abortController = new AbortController();
      abortRef.current = abortController;

      try {
        const apiMessages: { role: string; content: unknown }[] = [];
        if (cfg.params.systemPrompt.trim()) {
          apiMessages.push({
            role: "system",
            content: cfg.params.systemPrompt.trim(),
          });
        }
        apiMessages.push(...history);

        const baseUrl = cfg.endpoint.replace(/\/+$/, "");
        const url = baseUrl.endsWith("/chat/completions")
          ? baseUrl
          : `${baseUrl}/chat/completions`;

        const { params } = cfg;
        const body: Record<string, unknown> = {
          model: cfg.model,
          messages: apiMessages,
          stream: true,
        };

        if (params.temperature !== null) body.temperature = params.temperature;
        if (params.topP !== null) body.top_p = params.topP;
        if (params.topK !== null) body.top_k = params.topK;
        if (params.maxTokens !== null) body.max_tokens = params.maxTokens;
        if (params.frequencyPenalty !== null) body.frequency_penalty = params.frequencyPenalty;
        if (params.presencePenalty !== null) body.presence_penalty = params.presencePenalty;
        if (params.seed !== null) body.seed = params.seed;
        if (params.reasoningEffort !== null) body.reasoning_effort = params.reasoningEffort;

        const stopSeqs = params.stop
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (stopSeqs.length > 0) body.stop = stopSeqs;

        const res = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(cfg.apiKey && { Authorization: `Bearer ${cfg.apiKey}` }),
          },
          body: JSON.stringify(body),
          signal: abortController.signal,
        });

        if (!res.ok) {
          const errorText = await res.text();
          throw new Error(`API error ${res.status}: ${errorText}`);
        }

        const reader = res.body?.getReader();
        if (!reader) throw new Error("No response body");

        const decoder = new TextDecoder();
        let buffer = "";

        // Batch updates with requestAnimationFrame to reduce re-renders
        let pendingContent = "";
        let pendingReasoning = "";
        let rafScheduled = false;

        const flushUpdates = () => {
          rafScheduled = false;
          if (!pendingContent && !pendingReasoning) return;

          const contentToAdd = pendingContent;
          const reasoningToAdd = pendingReasoning;
          pendingContent = "";
          pendingReasoning = "";

          updateMessages((prev) => {
            const lastIndex = prev.length - 1;
            const index =
              prev[lastIndex]?.id === assistantId
                ? lastIndex
                : prev.findIndex((message) => message.id === assistantId);
            if (index < 0) return prev;

            const message = prev[index];
            const next = prev.slice();
            next[index] = {
              ...message,
              content: contentToAdd
                ? message.content + contentToAdd
                : message.content,
              reasoning: reasoningToAdd
                ? (message.reasoning ?? "") + reasoningToAdd
                : message.reasoning,
            };
            return next;
          });
        };

        const scheduleFlush = () => {
          if (!rafScheduled) {
            rafScheduled = true;
            requestAnimationFrame(flushUpdates);
          }
        };

        const processSseLine = (line: string): boolean => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data:")) return false;
          const data = trimmed.slice(5).trimStart();
          if (!data) return false;
          if (data === "[DONE]") return true;

          try {
            const parsed = JSON.parse(data);
            const delta = parsed.choices?.[0]?.delta;
            if (!delta) return false;

            const content = delta.content;
            // Support multiple reasoning formats:
            // - reasoning_content (DeepSeek, some providers)
            // - reasoning_details (OpenRouter)
            // - reasoning (generic)
            let reasoning = delta.reasoning_content ?? delta.reasoning;

            // OpenRouter returns reasoning_details as an array
            if (delta.reasoning_details) {
              const details = delta.reasoning_details;
              if (Array.isArray(details)) {
                reasoning = details
                  .map((d: { content?: string; text?: string }) => d.content ?? d.text ?? "")
                  .join("");
              } else if (typeof details === "string") {
                reasoning = details;
              }
            }

            if (content) pendingContent += content;
            if (reasoning) pendingReasoning += reasoning;
            if (content || reasoning) scheduleFlush();
          } catch {
            // skip malformed JSON chunks
          }
          return false;
        };

        let streamFinished = false;
        let transportClosed = false;
        while (!streamFinished && !transportClosed) {
          const { done, value } = await reader.read();
          if (done) {
            // Flush any bytes buffered internally by TextDecoder.
            buffer += decoder.decode();
            transportClosed = true;
            continue;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (processSseLine(line)) {
              streamFinished = true;
              break;
            }
          }
        }

        // Some compatible APIs close the response without a trailing newline.
        // That final SSE event must still be applied before the last flush.
        if (!streamFinished) {
          for (const line of buffer.split("\n")) {
            if (processSseLine(line)) {
              streamFinished = true;
              break;
            }
          }
        }

        // [DONE] is the protocol terminator. Do not wait indefinitely for a
        // compatible server to close its HTTP connection as well.
        if (streamFinished && !transportClosed) {
          try {
            await reader.cancel();
          } catch {
            // The transport may have closed between [DONE] and cancellation.
          }
        }

        // Final flush for any remaining content
        flushUpdates();
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          // user cancelled
        } else {
          const errorMsg =
            err instanceof Error ? err.message : "Unknown error";
          // Show error toast
          toast.error("Request failed", {
            description: errorMsg,
          });
          // Also update message content to show error
          updateMessages((prev) => {
            const lastIndex = prev.length - 1;
            const index =
              prev[lastIndex]?.id === assistantId
                ? lastIndex
                : prev.findIndex((message) => message.id === assistantId);
            if (index < 0) return prev;
            const next = prev.slice();
            next[index] = { ...prev[index], content: `Error: ${errorMsg}` };
            return next;
          });
        }
      } finally {
        isLoadingRef.current = false;
        setIsLoading(false);
        abortRef.current = null;
      }
    },
    [updateMessages]
  );

  const send = useCallback(
    async (content: string, attachments?: Attachment[]) => {
      if ((!content.trim() && (!attachments || attachments.length === 0)) || isLoadingRef.current) return;

      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: content.trim(),
        attachments: attachments?.length ? attachments : undefined,
      };
      const assistantMessage: Message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
      };

      // Persist attachments to IndexedDB
      if (userMessage.attachments?.length) {
        saveAttachments(userMessage.id, userMessage.attachments);
      }

      const previousMessages = messagesRef.current;
      updateMessages((prev) => [...prev, userMessage, assistantMessage]);
      isLoadingRef.current = true;
      setIsLoading(true);

      const history = [...previousMessages, userMessage].map(messageToApi);

      await streamResponse(history, assistantMessage.id);
    },
    [streamResponse, updateMessages]
  );

  /** Edit a message in-place without re-requesting */
  const editMessage = useCallback(
    (messageId: string, newContent: string) => {
      updateMessages((prev) =>
        prev.map((m) =>
          m.id === messageId ? { ...m, content: newContent } : m
        )
      );
    },
    [updateMessages]
  );

  /** Edit a user message, truncate everything after it, and re-request */
  const resend = useCallback(
    async (messageId: string, newContent: string) => {
      if (isLoadingRef.current) return;

      const currentMessages = messagesRef.current;
      const idx = currentMessages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      const edited: Message = { ...currentMessages[idx], content: newContent.trim() };
      const kept = [...currentMessages.slice(0, idx), edited];
      const assistantMessage: Message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
      };

      updateMessages([...kept, assistantMessage]);
      isLoadingRef.current = true;
      setIsLoading(true);

      const history = kept.map(messageToApi);
      await streamResponse(history, assistantMessage.id);
    },
    [streamResponse, updateMessages]
  );

  /** Regenerate an assistant response (re-request using messages up to the preceding user message) */
  const regenerate = useCallback(
    async (messageId: string) => {
      if (isLoadingRef.current) return;

      const currentMessages = messagesRef.current;
      const idx = currentMessages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;

      const kept = currentMessages.slice(0, idx);
      const assistantMessage: Message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
      };

      updateMessages([...kept, assistantMessage]);
      isLoadingRef.current = true;
      setIsLoading(true);

      const history = kept.map(messageToApi);
      await streamResponse(history, assistantMessage.id);
    },
    [streamResponse, updateMessages]
  );

  const clear = useCallback(() => {
    stop();
    updateMessages([]);
  }, [stop, updateMessages]);

  return {
    messages,
    isLoading,
    send,
    stop,
    clear,
    loadMessages,
    editMessage,
    resend,
    regenerate,
  };
}
