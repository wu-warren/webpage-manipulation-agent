// Minimal KV contract used for sessions, locks, idempotency keys, rate limits and journals.
export interface KV {
  readonly kind: "memory" | "redis";
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSec: number): Promise<void>;
  /** Set only if absent. Returns true if set. */
  setNX(key: string, value: unknown, ttlSec: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Increment counter, applying TTL on first increment. Returns new value. */
  incr(key: string, ttlSec: number): Promise<number>;
}
