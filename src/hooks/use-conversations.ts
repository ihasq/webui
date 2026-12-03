import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { get, set } from "idb-keyval";
import type { Message } from "./use-chat";
import { deleteAttachments } from "./use-attachment-store";

// Debounce save to IndexedDB to avoid stuttering during streaming
const SAVE_DEBOUNCE_MS = 500;

export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  createdAt: number;
  pinned?: boolean;
}

const STORAGE_KEY = "webui-conversations";

function withoutLegacyHtmlCache(message: Message): Message {
  if (!message.cachedHtml) return message;
  const next = { ...message };
  delete next.cachedHtml;
  return next;
}

function stripLegacyHtmlCaches(conversations: Conversation[]): Conversation[] {
  let changed = false;
  const next = conversations.map((conversation) => {
    if (!conversation.messages.some((message) => message.cachedHtml)) {
      return conversation;
    }
    changed = true;
    return {
      ...conversation,
      messages: conversation.messages.map(withoutLegacyHtmlCache),
    };
  });
  return changed ? next : conversations;
}

// Strip base64 attachment data before saving to reduce storage size
function stripAttachments(conversations: Conversation[]): Conversation[] {
  return conversations.map((c) => ({
    ...c,
    messages: c.messages.map((m) => {
      const message = withoutLegacyHtmlCache(m);
      if (!message.attachments?.length) return message;
      return {
        ...message,
        attachments: message.attachments.map((a) => ({
          name: a.name,
          mimeType: a.mimeType,
          dataUrl: "", // strip data; full data stored separately via use-attachment-store
        })),
      };
    }),
  }));
}

async function loadFromIdb(): Promise<Conversation[]> {
  try {
    const stored = await get<Conversation[]>(STORAGE_KEY);
    if (stored) return stripLegacyHtmlCaches(stored);
    // Migrate from localStorage if exists
    const legacy = localStorage.getItem(STORAGE_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy) as Conversation[];
      const migrated = stripLegacyHtmlCaches(parsed);
      await set(STORAGE_KEY, migrated);
      localStorage.removeItem(STORAGE_KEY);
      return migrated;
    }
  } catch {
    // ignore
  }
  return [];
}

async function saveToIdb(conversations: Conversation[]) {
  const stripped = stripAttachments(conversations);
  await set(STORAGE_KEY, stripped);
}

export function useConversations() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Debounced save timer ref
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef<Conversation[] | null>(null);

  // Debounced save function
  const debouncedSave = useCallback((data: Conversation[]) => {
    pendingSaveRef.current = data;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      if (pendingSaveRef.current) {
        saveToIdb(pendingSaveRef.current);
        pendingSaveRef.current = null;
      }
      saveTimerRef.current = null;
    }, SAVE_DEBOUNCE_MS);
  }, []);

  // Flush pending save on unmount
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        if (pendingSaveRef.current) {
          saveToIdb(pendingSaveRef.current);
        }
      }
    };
  }, []);

  // Load conversations from IndexedDB on mount
  useEffect(() => {
    loadFromIdb().then((loaded) => {
      setConversations(loaded);
      setIsLoading(false);
    });
  }, []);

  const active = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? null,
    [conversations, activeId]
  );

  const persist = useCallback((next: Conversation[]) => {
    setConversations(next);
    saveToIdb(next);
  }, []);

  const createConversation = useCallback((): string => {
    const id = crypto.randomUUID();
    const conv: Conversation = {
      id,
      title: "New chat",
      messages: [],
      createdAt: Date.now(),
    };
    persist([conv, ...conversations]);
    setActiveId(id);
    return id;
  }, [conversations, persist]);

  const selectConversation = useCallback((id: string | null) => {
    setActiveId(id);
  }, []);

  const updateMessages = useCallback(
    (id: string, messages: Message[]) => {
      setConversations((prev) => {
        const index = prev.findIndex((conversation) => conversation.id === id);
        if (index === -1 || prev[index].messages === messages) return prev;

        const conversation = prev[index];
        const title =
          conversation.title === "New chat"
            ? messages.find((m) => m.role === "user")?.content.slice(0, 40) ??
              conversation.title
            : conversation.title;
        const next = prev.slice();
        next[index] = { ...conversation, messages, title };
        // Use debounced save to avoid stuttering during streaming
        debouncedSave(next);
        return next;
      });
    },
    [debouncedSave]
  );

  const deleteConversation = useCallback(
    (id: string) => {
      const conv = conversations.find((c) => c.id === id);
      if (conv) {
        for (const m of conv.messages) {
          if (m.attachments?.length) deleteAttachments(m.id);
        }
      }
      const next = conversations.filter((c) => c.id !== id);
      persist(next);
      if (activeId === id) setActiveId(null);
    },
    [conversations, activeId, persist]
  );

  const duplicateConversation = useCallback(
    (id: string) => {
      const src = conversations.find((c) => c.id === id);
      if (!src) return;
      const newId = crypto.randomUUID();
      const conv: Conversation = {
        id: newId,
        title: src.title,
        messages: src.messages.map((m) => ({ ...m, id: crypto.randomUUID() })),
        createdAt: Date.now(),
      };
      persist([conv, ...conversations]);
      setActiveId(newId);
    },
    [conversations, persist]
  );

  const togglePin = useCallback(
    (id: string) => {
      const next = conversations.map((c) =>
        c.id === id ? { ...c, pinned: !c.pinned } : c
      );
      persist(next);
    },
    [conversations, persist]
  );

  const newChat = useCallback(() => {
    setActiveId(null);
  }, []);

  // Sort conversations: pinned first, then by createdAt descending
  const sortedConversations = useMemo(() => {
    return [...conversations].sort((a, b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      return b.createdAt - a.createdAt;
    });
  }, [conversations]);

  return {
    conversations: sortedConversations,
    active,
    activeId,
    isLoading,
    createConversation,
    selectConversation,
    updateMessages,
    deleteConversation,
    duplicateConversation,
    togglePin,
    newChat,
  };
}
