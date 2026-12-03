import type { KV } from "./interface";
import { MemoryKV } from "./memory";
import { UpstashKV } from "./redis";
import { getConfig, ConfigError } from "../config";

const g = globalThis as unknown as { __wmaKV?: KV };

/** Production fails closed without Redis; local mode uses the clearly non-production memory store. */
export function getStore(): KV {
  if (g.__wmaKV) return g.__wmaKV;
  const { mode } = getConfig();
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) g.__wmaKV = new UpstashKV(url, token);
  else if (mode === "production") throw new ConfigError("Missing required environment variables: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN");
  else g.__wmaKV = new MemoryKV();
  return g.__wmaKV;
}
