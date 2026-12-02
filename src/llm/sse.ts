/**
 * The streaming transport the raw-fetch clients share (Chat Completions and
 * Responses): one POST, its retries, and the server-sent events it streams.
 *
 * Retry policy: 429 and 5xx are retried with exponential backoff + jitter
 * while ESTABLISHING the call; other 4xx are deterministic and throw
 * immediately (a bad key retried three times is just a slower error). A
 * stream that dies mid-flight (the connection cut, or no bytes for
 * `streamIdleMs`) is the same call made again, up to `streamRetries` times:
 * nothing has acted on a response that never finished, so the retry is safe.
 * The deltas of the cut attempt were already delivered, so a consumer that
 * renders them sees the answer start again. A stream that still dies after
 * its retries throws, and the caller's abort is never retried.
 */

/** A stream that died before its response finished: the call is made again. */
export class StreamDroppedError extends Error {
  constructor(readonly cause: unknown) {
    super(`the response stream ended before it finished: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "StreamDroppedError";
  }
}

export class LLMApiError extends Error {
  constructor(
    readonly status: number,
    readonly bodyExcerpt: string,
  ) {
    super(`LLM API error ${status}: ${bodyExcerpt}`);
    this.name = "LLMApiError";
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SsePost {
  fetchImpl: typeof fetch;
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  maxRetries: number;
  retryBaseDelayMs: number;
  streamIdleMs: number;
  signal?: AbortSignal;
}

/**
 * POST `body`, retrying while the call is established, then hand each SSE
 * `data:` payload to `onData` until the stream ends. A stream that dies
 * mid-flight throws StreamDroppedError; `withStreamRetries` makes it again.
 */
export async function consumeSse(post: SsePost, onData: (payload: string) => void): Promise<void> {
  // This attempt's own abort: the caller's, or this transport's when the stream goes silent.
  const attempt = new AbortController();
  const forward = () => attempt.abort(post.signal?.reason);
  if (post.signal?.aborted) forward();
  else post.signal?.addEventListener("abort", forward, { once: true });
  try {
    const res = await establish(post, attempt.signal);
    if (!res.body) throw new Error("LLM response has no body to stream");
    await readEvents(res, post, attempt, onData);
  } finally {
    post.signal?.removeEventListener("abort", forward);
  }
}

async function establish(post: SsePost, signal: AbortSignal): Promise<Response> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= post.maxRetries; attempt++) {
    if (attempt > 0) await sleep(post.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * 250);
    try {
      const candidate = await post.fetchImpl(post.url, {
        method: "POST",
        headers: { authorization: `Bearer ${post.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(post.body),
        signal,
      });
      if (candidate.ok) return candidate;
      const excerpt = (await candidate.text()).slice(0, 400);
      const retryable = candidate.status === 429 || candidate.status >= 500;
      if (!retryable) throw new LLMApiError(candidate.status, excerpt);
      lastError = new LLMApiError(candidate.status, excerpt);
    } catch (err) {
      if (err instanceof LLMApiError && err.status !== 429 && err.status < 500) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError ?? new Error("LLM request failed after retries");
}

async function readEvents(res: Response, post: SsePost, attempt: AbortController, onData: (payload: string) => void): Promise<void> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return; // comments, keep-alives and `event:` lines are skipped
    const payload = trimmed.slice(5).trim();
    if (payload === "" || payload === "[DONE]") return;
    onData(payload);
  };
  // Each read is bounded: a stream silent for streamIdleMs is cut here and counted as dropped.
  const silence = () => new Error(`no data for ${post.streamIdleMs} ms`);
  const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        attempt.abort(silence());
        reject(new StreamDroppedError(silence()));
      }, post.streamIdleMs);
    });
    try {
      return await Promise.race([reader.read(), idle]);
    } catch (err) {
      if (err instanceof StreamDroppedError) throw err;
      // The caller's abort stays an abort; anything else that ends the read is a dropped stream.
      if (post.signal?.aborted && !(attempt.signal.reason instanceof Error && /no data for/.test(attempt.signal.reason.message))) throw err;
      throw new StreamDroppedError(err);
    } finally {
      clearTimeout(timer);
    }
  };
  for (;;) {
    const { done, value } = await read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  if (buffer !== "") handleLine(buffer); // last line without trailing newline
}

/** Run one streamed call, making it again when its stream dies mid-flight (never after the caller's abort). */
export async function withStreamRetries<T>(
  run: () => Promise<T>,
  opts: { signal?: AbortSignal; streamRetries: number; retryBaseDelayMs: number },
): Promise<T> {
  for (let streamAttempt = 0; ; streamAttempt++) {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof StreamDroppedError) || opts.signal?.aborted || streamAttempt >= opts.streamRetries) throw err;
      await sleep(opts.retryBaseDelayMs * 2 ** streamAttempt + Math.random() * 250);
    }
  }
}
