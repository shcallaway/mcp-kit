/** Outcome of a limiter check. `resetAt` is the epoch-ms when the window ends. */
export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * In-memory fixed-window limiter: `maximum` hits per key per window. Denied
 * hits don't extend or count against the window. Expired buckets are pruned
 * once the map passes 10k keys.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<
    string,
    { count: number; resetsAt: number }
  >();

  check(
    key: string,
    maximum: number,
    windowMs: number,
    now = Date.now(),
  ): RateLimitDecision {
    const current = this.buckets.get(key);
    if (!current || current.resetsAt <= now) {
      const resetsAt = now + windowMs;
      this.buckets.set(key, { count: 1, resetsAt });
      if (this.buckets.size > 10_000) {
        for (const [candidate, bucket] of this.buckets) {
          if (bucket.resetsAt <= now) this.buckets.delete(candidate);
        }
      }
      return {
        allowed: maximum >= 1,
        remaining: Math.max(0, maximum - 1),
        resetAt: resetsAt,
      };
    }
    if (current.count >= maximum) {
      return { allowed: false, remaining: 0, resetAt: current.resetsAt };
    }
    current.count += 1;
    return {
      allowed: true,
      remaining: maximum - current.count,
      resetAt: current.resetsAt,
    };
  }

  allow(key: string, maximum: number, windowMs: number, now = Date.now()) {
    return this.check(key, maximum, windowMs, now).allowed;
  }
}

/** Whole seconds until `resetAt` (>= 0), for a Retry-After header. */
export const retryAfterSeconds = (resetAt: number, now = Date.now()): number =>
  Math.max(0, Math.ceil((resetAt - now) / 1000));
