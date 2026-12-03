import { useState, useEffect, useRef } from "react";

const MAX_BUFFER = 20; // Maximum characters of delay
const BASE_CHARS_PER_SECOND = 60; // Base typing speed
const RENDER_INTERVAL_MS = 1000 / 60;

/**
 * Smoothly reveals text character-by-character with a natural typing feel.
 * - Maintains a maximum buffer of 20 characters delay
 * - Accelerates smoothly when buffer grows
 * - Flushes quickly when streaming ends
 */
export function useAnimatedText(
  content: string,
  isStreaming: boolean,
): string {
  // For historical (already-complete) messages, skip animation entirely.
  const [displayedLen, setDisplayedLen] = useState(() =>
    isStreaming ? 0 : content.length,
  );

  const lenRef = useRef(displayedLen);
  const contentRef = useRef(content);
  const accumulatorRef = useRef(0); // Sub-character accumulator for smooth animation
  const animationFrameRef = useRef<number | null>(null);
  const isAnimatingRef = useRef(false);

  useEffect(() => {
    contentRef.current = content;

    // The network stream is authoritative. Once it ends, stop the reveal loop
    // and let the render below display the complete response immediately.
    if (!isStreaming) {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      animationFrameRef.current = null;
      isAnimatingRef.current = false;
      accumulatorRef.current = 0;
      lenRef.current = content.length;
      return;
    }

    // An existing loop reads the latest refs. Starting another loop here
    // would duplicate work whenever a network chunk arrives.
    if (isAnimatingRef.current || lenRef.current >= content.length) return;

    isAnimatingRef.current = true;
    let prev: number | undefined;
    let lastRender = 0;

    const tick = (now: number) => {
      if (prev === undefined) {
        prev = now;
        animationFrameRef.current = requestAnimationFrame(tick);
        return;
      }

      const dt = (now - prev) / 1000; // seconds
      prev = now;

      const target = contentRef.current.length;
      const remaining = target - lenRef.current;

      if (remaining > 0) {
        // Calculate speed based on the pending buffer size.
        let charsPerSecond: number;

        if (remaining > MAX_BUFFER) {
          // Buffer exceeded - accelerate to catch up smoothly
          // Use exponential scaling for smooth acceleration
          const excess = remaining - MAX_BUFFER;
          charsPerSecond = BASE_CHARS_PER_SECOND + excess * 10;
        } else {
          // Normal streaming - smooth constant rate with slight acceleration
          // as buffer grows to prevent it from exceeding MAX_BUFFER
          const bufferRatio = remaining / MAX_BUFFER;
          charsPerSecond = BASE_CHARS_PER_SECOND * (1 + bufferRatio);
        }

        // Accumulate fractional characters for sub-frame smoothness
        accumulatorRef.current += charsPerSecond * dt;

        // Only advance when we have at least 1 full character
        if (
          accumulatorRef.current >= 1 &&
          now - lastRender >= RENDER_INTERVAL_MS
        ) {
          const advance = Math.min(Math.floor(accumulatorRef.current), remaining);
          accumulatorRef.current -= advance;
          lenRef.current = lenRef.current + advance;
          lastRender = now;
          setDisplayedLen(lenRef.current);
        }

        animationFrameRef.current = requestAnimationFrame(tick);
      } else {
        accumulatorRef.current = 0;
        isAnimatingRef.current = false;
        animationFrameRef.current = null;
      }
      // Once caught up, stop polling. A new content length restarts the effect.
    };

    animationFrameRef.current = requestAnimationFrame(tick);
  }, [content, isStreaming]);

  useEffect(() => {
    return () => {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      isAnimatingRef.current = false;
    };
  }, []);

  // Never leave the completed response waiting behind the visual reveal.
  if (!isStreaming) {
    return content;
  }

  return content.slice(0, displayedLen);
}
