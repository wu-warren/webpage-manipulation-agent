// Server-side bridge to the in-page runtime. Installs the bundle under a per-session secret key and
// calls fixed runtime functions with JSON data only.
import type { Page } from "playwright-core";
import { RUNTIME_BUNDLE } from "./page-runtime.generated";

export type RuntimeResult<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

export async function ensureRuntime(page: Page, key: string): Promise<boolean> {
  if (!/^__wma_[a-f0-9]{16,64}$/.test(key)) throw new Error("bad runtime key");
  const src = `(function(){var __wmaBundle;${RUNTIME_BUNDLE};return __wmaBundle.install(${JSON.stringify(key)});})()`;
  return (await page.evaluate(src)) as boolean;
}

export async function callRuntime<T = unknown>(page: Page, key: string, name: string, args: unknown): Promise<RuntimeResult<T>> {
  await ensureRuntime(page, key);
  const expr = `window[${JSON.stringify(key)}].call(${JSON.stringify(name)}, ${JSON.stringify(args ?? {})})`;
  try {
    return (await page.evaluate(expr)) as RuntimeResult<T>;
  } catch (e) {
    const msg = (e as Error).message || "";
    if (/Execution context was destroyed|navigation/i.test(msg)) return { ok: false, error: { code: "navigated", message: "Page navigated during the call; re-inspect" } };
    return { ok: false, error: { code: "runtime_exception", message: msg.split("\n")[0]!.slice(0, 300) } };
  }
}
