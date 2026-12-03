// NON-PRODUCTION in-memory KV for local development and tests only. Serverless instances do not share
// memory, so this must never back a public deployment (getStore() refuses it in production mode).
import type { KV } from "./interface";

export class MemoryKV implements KV {
  readonly kind = "memory" as const;
  private m = new Map<string, { v: string; exp: number }>();
  private live(key: string) {
    const e = this.m.get(key);
    if (!e) return null;
    if (Date.now() > e.exp) {
      this.m.delete(key);
      return null;
    }
    return e;
  }
  async get<T>(key: string): Promise<T | null> {
    const e = this.live(key);
    return e ? (JSON.parse(e.v) as T) : null;
  }
  async set(key: string, value: unknown, ttlSec: number) {
    this.m.set(key, { v: JSON.stringify(value), exp: Date.now() + ttlSec * 1000 });
  }
  async setNX(key: string, value: unknown, ttlSec: number) {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSec);
    return true;
  }
  async del(key: string) {
    this.m.delete(key);
  }
  async incr(key: string, ttlSec: number) {
    const e = this.live(key);
    const n = (e ? Number(JSON.parse(e.v)) : 0) + 1;
    this.m.set(key, { v: JSON.stringify(n), exp: e ? e.exp : Date.now() + ttlSec * 1000 });
    return n;
  }
}
