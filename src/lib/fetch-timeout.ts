/**
 * Cross-browser fetch wrapper with timeout support for older browsers (Chrome < 103
 * and Smart TV WebViews where AbortSignal.timeout is unavailable).
 */
export async function fetchWithTimeout(
  fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  if (typeof AbortController === "undefined") {
    return fetcher(input, init);
  }
  const controller = new AbortController();
  const timerId = window.setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    return await fetcher(input, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    window.clearTimeout(timerId);
  }
}
