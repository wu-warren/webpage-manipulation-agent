// In-process Chromium adapter. Used in `local` (developer machine) and `server` (exactly one always-on
// public instance) modes. Never on serverless platforms (getBrowserAdapter refuses on Vercel).
// Each session gets its own BrowserContext (separate cookies/storage); contexts are capped and swept
// when idle so abandoned sessions cannot exhaust memory.
import type { Browser, BrowserContext, Page } from "playwright-core";
import { randomUUID } from "node:crypto";
import type { BrowserAdapter, OpenResult } from "./adapter";
import { BrowserGoneError } from "./adapter";
import { installGuard, type GuardStats } from "./guard";

export class CapacityError extends Error {
  name = "CapacityError";
}

interface Entry { context: BrowserContext; page: Page; stats: GuardStats; busy: Promise<unknown>; lastUsed: number }
interface State { browser?: Promise<Browser>; entries: Map<string, Entry>; sweeper?: NodeJS.Timeout }
const g = globalThis as unknown as { __wmaLocal?: State };
g.__wmaLocal ??= { entries: new Map() };
const state = g.__wmaLocal;

async function browser(): Promise<Browser> {
  if (state.browser) {
    const b = await state.browser.catch(() => null);
    if (b && b.isConnected()) return b;
    state.browser = undefined; // crashed: relaunch; old sessions are gone
    state.entries.clear();
  }
  const args = ["--disable-dev-shm-usage", "--disable-extensions", "--disable-background-networking", "--no-first-run"];
  // Containers without user namespaces cannot run the Chromium sandbox. Opt-in only; see Dockerfile.
  if (process.env.CHROMIUM_NO_SANDBOX === "1") args.push("--no-sandbox");
  // `playwright` (runtime dependency) knows where its downloaded Chromium lives.
  state.browser = import("playwright").then((m) => m.chromium.launch({ headless: true, args }));
  const b = await state.browser;
  b.on("disconnected", () => {
    state.browser = undefined;
    state.entries.clear();
  });
  return b;
}

export class LocalAdapter implements BrowserAdapter {
  readonly kind = "local" as const;
  private maxSessions: number;
  private idleTtlMs: number;

  constructor(opts: { maxSessions?: number; idleTtlMs?: number } = {}) {
    this.maxSessions = opts.maxSessions ?? 20;
    this.idleTtlMs = opts.idleTtlMs ?? 15 * 60_000;
    if (!state.sweeper) {
      state.sweeper = setInterval(() => void this.sweep(), 30_000);
      state.sweeper.unref?.();
    }
  }

  /** Close contexts idle longer than the session TTL (sessions whose owners walked away). */
  async sweep(now = Date.now()) {
    for (const [h, e] of state.entries) {
      if (now - e.lastUsed > this.idleTtlMs) {
        state.entries.delete(h);
        await e.context.close().catch(() => {});
      }
    }
  }

  async open(url: string): Promise<OpenResult> {
    await this.sweep();
    if (state.entries.size >= this.maxSessions) throw new CapacityError("All browser slots are in use. Try again in a few minutes.");
    const b = await browser();
    const context = await b.newContext({
      acceptDownloads: false,
      viewport: { width: 1280, height: 860 },
      serviceWorkers: "block",
      permissions: [],
      javaScriptEnabled: true,
      bypassCSP: false,
    });
    const stats: GuardStats = { blocked: [] };
    await installGuard(context, { allowFixtures: true }, stats);
    const page = await context.newPage();
    page.on("dialog", (d) => d.dismiss().catch(() => {}));
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      { await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => {}); }
    } catch (e) {
      await context.close();
      throw new Error(`Page failed to load: ${(e as Error).message.split("\n")[0]}`);
    }
    const handle = randomUUID();
    state.entries.set(handle, { context, page, stats, busy: Promise.resolve(), lastUsed: Date.now() });
    return { handle, finalUrl: page.url(), title: await page.title() };
  }

  async withPage<T>(handle: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const e = state.entries.get(handle);
    if (!e || e.page.isClosed()) throw new BrowserGoneError("Browser session ended");
    e.lastUsed = Date.now();
    const run = e.busy.then(() => fn(e.page));
    e.busy = run.catch(() => {});
    return run.finally(() => {
      e.lastUsed = Date.now();
    });
  }

  async close(handle: string) {
    const e = state.entries.get(handle);
    state.entries.delete(handle);
    if (e) await e.context.close().catch(() => {});
  }
}

/** Test/eval helper: guard stats for a handle. */
export function localGuardStats(handle: string): GuardStats | null {
  return state.entries.get(handle)?.stats ?? null;
}

export function localSessionCount(): number {
  return state.entries.size;
}
