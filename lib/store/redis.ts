// Upstash Redis via its REST API (no SDK dependency). Commands are sent as JSON arrays.
import type { KV } from "./interface";

export class UpstashKV implements KV {
  readonly kind = "redis" as const;
  constructor(private url: string, private token: string) {
    if (!/^https:\/\//.test(url)) throw new Error("UPSTASH_REDIS_REST_URL must be https");
  }
  private async cmd(args: (string | number)[]): Promise<unknown> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`store error ${res.status}`);
    const j = (await res.json()) as { result?: unknown; error?: string };
    if (j.error) throw new Error("store error");
    return j.result;
  }
  async get<T>(key: string): Promise<T | null> {
    const r = await this.cmd(["GET", key]);
    return typeof r === "string" ? (JSON.parse(r) as T) : null;
  }
  async set(key: string, value: unknown, ttlSec: number) {
    await this.cmd(["SET", key, JSON.stringify(value), "EX", ttlSec]);
  }
  async setNX(key: string, value: unknown, ttlSec: number) {
    return (await this.cmd(["SET", key, JSON.stringify(value), "NX", "EX", ttlSec])) === "OK";
  }
  async del(key: string) {
    await this.cmd(["DEL", key]);
  }
  async incr(key: string, ttlSec: number) {
    const n = Number(await this.cmd(["INCR", key]));
    if (n === 1) await this.cmd(["EXPIRE", key, ttlSec]);
    return n;
  }
}
