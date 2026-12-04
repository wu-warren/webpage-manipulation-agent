// Server-side bridge to the in-page runtime. Installs the bundle under a per-session secret key and
// calls fixed runtime functions with JSON data only.
import type { CDPSession, Page } from "playwright-core";
import { RUNTIME_BUNDLE } from "./page-runtime.generated";

export type RuntimeResult<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

/** Per-call limit for code we run in the page. A page whose main thread is busy (e.g. an endless loop) never answers. */
export const PAGE_CALL_TIMEOUT_MS = 20_000;

export class PageTimeoutError extends Error {}

// A CDP session can only be attached while the page is responsive, so one is opened ahead of time per page
// (on its first call) and kept for interrupting it later. Measured: attaching to an already-busy page hangs.
const interruptSessions = new WeakMap<Page, Promise<CDPSession | null>>();
function interruptSession(page: Page): Promise<CDPSession | null> {
  let s = interruptSessions.get(page);
  if (!s) {
    s = Promise.race([
      page.context().newCDPSession(page).then((c) => {
        c.on("Detached" as never, () => interruptSessions.delete(page));
        return c;
      }),
      new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
    ]).catch(() => null);
    interruptSessions.set(page, s);
    void s.then((c) => {
      if (!c) interruptSessions.delete(page);
    });
  }
  return s;
}

/** Open the interrupt session now (call right after a page opens, while it is responsive). */
export async function prepareInterrupt(page: Page): Promise<void> {
  await interruptSession(page);
}

/**
 * Stop whatever script is running in the page's main thread (Chromium Runtime.terminateExecution), so a
 * frozen page answers again. Best effort; never throws.
 */
export async function interruptPage(page: Page): Promise<void> {
  try {
    const cdp = await interruptSession(page);
    if (!cdp) return;
    await Promise.race([cdp.send("Runtime.terminateExecution"), new Promise((r) => setTimeout(r, 2_000))]);
    // terminateExecution also cancels the NEXT script if none was running; spend it on a no-op.
    await Promise.race([page.evaluate("0").catch(() => {}), new Promise((r) => setTimeout(r, 2_000))]);
  } catch {
    /* page closed or CDP unavailable */
  }
}

/** page.evaluate with a time limit; on timeout the page's running script is terminated and PageTimeoutError thrown. */
export async function evaluateWithTimeout<T>(page: Page, expr: string, ms = PAGE_CALL_TIMEOUT_MS): Promise<T> {
  await interruptSession(page); // cached after the first call
  let timer: NodeJS.Timeout | undefined;
  const call = page.evaluate(expr) as Promise<T>;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new PageTimeoutError(`Page did not respond within ${Math.round(ms / 1000)} s (a script in it was busy and was stopped)`)), ms);
      }),
    ]);
  } catch (e) {
    if (e instanceof PageTimeoutError) {
      call.catch(() => {}); // settles (rejects) once the script is terminated
      await interruptPage(page);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureRuntime(page: Page, key: string, timeoutMs = PAGE_CALL_TIMEOUT_MS): Promise<boolean> {
  if (!/^__wma_[a-f0-9]{16,64}$/.test(key)) throw new Error("bad runtime key");
  const src = `(function(){var __wmaBundle;${RUNTIME_BUNDLE};return __wmaBundle.install(${JSON.stringify(key)});})()`;
  return evaluateWithTimeout<boolean>(page, src, timeoutMs);
}

export async function callRuntime<T = unknown>(page: Page, key: string, name: string, args: unknown, timeoutMs = PAGE_CALL_TIMEOUT_MS): Promise<RuntimeResult<T>> {
  const expr = `window[${JSON.stringify(key)}].call(${JSON.stringify(name)}, ${JSON.stringify(args ?? {})})`;
  try {
    await ensureRuntime(page, key, timeoutMs);
    return await evaluateWithTimeout<RuntimeResult<T>>(page, expr, timeoutMs);
  } catch (e) {
    if (e instanceof PageTimeoutError) return { ok: false, error: { code: "page_timeout", message: e.message } };
    const msg = (e as Error).message || "";
    if (/Execution context was destroyed|navigation/i.test(msg)) return { ok: false, error: { code: "navigated", message: "Page navigated during the call; re-inspect" } };
    if (/bad runtime key/.test(msg)) throw e;
    return { ok: false, error: { code: "runtime_exception", message: msg.split("\n")[0]!.slice(0, 300) } };
  }
}
