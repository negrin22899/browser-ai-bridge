import { useEffect, useRef } from 'react';
import { authHeaders, getApiBaseUrl } from '../lib/api';

interface BabEvent {
  type: string;
  data: unknown;
}

/**
 * Subscribe to the live event stream (SSE) from the BAB server.
 *
 * Implemented with `fetch` instead of `EventSource` because the API requires
 * `Authorization: Bearer <token>` and EventSource cannot send headers — and the
 * token must never travel in the URL. Reconnects automatically when the server
 * restarts.
 */
export function useBabEvents(onEvent: (type: string, data: unknown) => void): void {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;

  useEffect(() => {
    let closed = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed) return;

      controller = new AbortController();
      try {
        const response = await fetch(`${getApiBaseUrl()}/v1/events`, {
          headers: { Accept: 'text/event-stream', ...authHeaders() },
          signal: controller.signal,
        });

        if (!response.ok || !response.body) {
          throw new Error(`Event stream failed: ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          let separator: number;
          while ((separator = buffer.indexOf('\n\n')) >= 0) {
            const rawEvent = buffer.slice(0, separator);
            buffer = buffer.slice(separator + 2);

            const dataLine = rawEvent
              .split('\n')
              .find((line) => line.startsWith('data:'));
            if (!dataLine) continue;

            try {
              const parsed = JSON.parse(dataLine.slice(5).trim()) as BabEvent;
              if (parsed && typeof parsed.type === 'string') {
                handlerRef.current(parsed.type, parsed.data);
              }
            } catch {
              // Ignore malformed messages.
            }
          }
        }
      } catch {
        // Aborted (unmount) or the server went away; retry below.
      }

      if (!closed) {
        retryTimer = setTimeout(connect, 2000);
      }
    };

    connect();

    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      controller?.abort();
    };
  }, []);
}
