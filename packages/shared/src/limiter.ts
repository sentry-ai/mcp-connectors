/**
 * Per-key rate limiter: at most `perMinute` calls started in any rolling
 * window (60 seconds by default) and at most `concurrent` in flight, per key.
 * A connector keys it on the organisation it is reading, sets the numbers a
 * little under the vendor's documented limits, and so a 429 is the exception,
 * not the routine.
 *
 * In-process: each server process keeps its own counts, so with N processes
 * the true ceiling is N times these. The connector's own 429 handling (one
 * backoff, then fail) remains the backstop.
 *
 * A caller waits at most `maxWaitMs` for a slot and then gets a
 * LimiterBusyError, so a tool call can never queue indefinitely.
 */

export class LimiterBusyError extends Error {
  /** Roughly how long until a slot frees, when the per-minute window is what is full; null when only a call finishing frees one. */
  readonly retryInMs: number | null;
  constructor(message: string, retryInMs: number | null = null) {
    super(message);
    this.name = "LimiterBusyError";
    this.retryInMs = retryInMs;
  }
}

export type LimiterOptions = {
  perMinute?: number;
  concurrent?: number;
  maxWaitMs?: number;
  windowMs?: number;
  now?: () => number;
  /** The refusal when no slot frees in time. A connector names its own system here. */
  busyMessage?: string;
};

type Bucket = { starts: number[]; inFlight: number; waiters: (() => void)[] };

export class TenantLimiter {
  private readonly perMinute: number;
  private readonly concurrent: number;
  private readonly maxWaitMs: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly busyMessage: string;
  private readonly buckets = new Map<string, Bucket>();

  constructor(opts: LimiterOptions = {}) {
    this.perMinute = opts.perMinute ?? 60;
    this.concurrent = opts.concurrent ?? 5;
    this.maxWaitMs = opts.maxWaitMs ?? 10_000;
    this.windowMs = opts.windowMs ?? 60_000;
    this.now = opts.now ?? Date.now;
    this.busyMessage = opts.busyMessage ?? "Too many calls for this organisation right now. Try again in a minute.";
  }

  private bucket(key: string): Bucket {
    let b = this.buckets.get(key);
    if (!b) {
      b = { starts: [], inFlight: 0, waiters: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  /** Milliseconds until a slot frees, 0 when one is free now, -1 when only a release can free one. */
  private waitFor(b: Bucket): number {
    const t = this.now();
    while (b.starts.length && t - b.starts[0] >= this.windowMs) b.starts.shift();
    if (b.inFlight >= this.concurrent) return -1;
    if (b.starts.length >= this.perMinute) return this.windowMs - (t - b.starts[0]);
    return 0;
  }

  /**
   * The key's room in the current minute, without taking any: `remaining`
   * calls can start now before the per-minute window is full, and the oldest
   * start leaves the window in `resetInMs` (0 when nothing has started). A
   * paged tool reads this first and spends only what is left, so a second call
   * inside the minute answers with what it could read instead of "busy".
   */
  headroom(key: string): { remaining: number; resetInMs: number } {
    const b = this.buckets.get(key);
    if (!b) return { remaining: this.perMinute, resetInMs: 0 };
    const t = this.now();
    while (b.starts.length && t - b.starts[0] >= this.windowMs) b.starts.shift();
    return {
      remaining: Math.max(0, this.perMinute - b.starts.length),
      resetInMs: b.starts.length ? Math.max(0, this.windowMs - (t - b.starts[0])) : 0,
    };
  }

  /** Run `fn` inside the key's limits. */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const b = this.bucket(key);
    const deadline = this.now() + this.maxWaitMs;
    for (;;) {
      const wait = this.waitFor(b);
      if (wait === 0) break;
      const left = deadline - this.now();
      if (left <= 0 || (wait > 0 && wait > left)) {
        throw new LimiterBusyError(this.busyMessage, wait > 0 ? wait : null);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, wait > 0 ? wait : left);
        function done() {
          clearTimeout(timer);
          const i = b.waiters.indexOf(done);
          if (i >= 0) b.waiters.splice(i, 1);
          resolve();
        }
        b.waiters.push(done);
      });
    }
    b.starts.push(this.now());
    b.inFlight += 1;
    try {
      return await fn();
    } finally {
      b.inFlight -= 1;
      b.waiters.shift()?.();
    }
  }
}
