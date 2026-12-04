// In-process Chromium adapter. Used in `local` (developer machine) and `server` (exactly one always-on
// public instance) modes. Never on serverless platforms (getBrowserAdapter refuses on Vercel).
// Each session gets its own BrowserContext (separate cookies/storage); contexts are capped and swept
// when idle so abandoned sessions cannot exhaust memory.
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { randomUUID } from "node:crypto";
import type { BrowserAdapter, LiveListener, OpenResult } from "./adapter";
import { BrowserGoneError } from "./adapter";
import { installGuard, type GuardStats } from "./guard";
import { prepareInterrupt } from "../runtime/bridge";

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
    const t0 = Date.now();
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
    const contextMs = Date.now() - t0;
    let domMs = 0;
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      domMs = Date.now() - t0;
      // Return at DOM ready; the live view shows the rest loading and runAgent settles the page first (lib/browser/settle.ts).
    } catch (e) {
      await context.close();
      throw new Error(`Page failed to load: ${(e as Error).message.split("\n")[0]}`);
    }
    await prepareInterrupt(page); // lets a frozen page be stopped later (lib/runtime/bridge.ts)
    const handle = randomUUID();
    state.entries.set(handle, { context, page, stats, busy: Promise.resolve(), lastUsed: Date.now() });
    const title = await page.title();
    return { handle, finalUrl: page.url(), title, timing: { contextMs, domMs, totalMs: Date.now() - t0 } };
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

  /**
   * Live view: CDP Page.startScreencast on the session's page. Frames are acknowledged immediately so
   * Chromium keeps sending them; the caller throttles what it forwards. The screencast is restarted after
   * main-frame navigations, and an initial screenshot is sent so static pages show something at once.
   */
  async live(handle: string, l: LiveListener): Promise<() => Promise<void>> {
    const e = state.entries.get(handle);
    if (!e || e.page.isClosed()) throw new BrowserGoneError("Browser session ended");
    const page = e.page;
    const vp = page.viewportSize() ?? { width: 1280, height: 860 };
    const cdp = await page.context().newCDPSession(page);
    let stopped = false;
    let restart: NodeJS.Timeout | undefined;
    cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number }) => {
      cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      if (!stopped) l.frame(f.data);
    });
    const start = async () => {
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: vp.width, maxHeight: vp.height, everyNthFrame: 1 }).catch(() => {});
      // Not awaited: withPage queues behind an agent run, and the stream must not wait for that.
      void this.withPage(handle, (p) => p.screenshot({ type: "jpeg", quality: 60, timeout: 10_000 }))
        .then((shot) => {
          if (!stopped) l.frame(Buffer.from(shot).toString("base64"));
        })
        .catch(() => {});
    };
    const onNav = (f: Frame) => {
      if (f !== page.mainFrame() || stopped) return;
      l.navigated(f.url());
      clearTimeout(restart);
      restart = setTimeout(() => {
        if (stopped) return;
        void cdp.send("Page.stopScreencast").catch(() => {}).then(start);
      }, 400);
    };
    const onClose = () => {
      if (!stopped) l.closed();
    };
    page.on("framenavigated", onNav);
    page.on("close", onClose);
    await start();
    return async () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(restart);
      page.off("framenavigated", onNav);
      page.off("close", onClose);
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
    };
  }
}

/** Test/eval helper: guard stats for a handle. */
export function localGuardStats(handle: string): GuardStats | null {
  return state.entries.get(handle)?.stats ?? null;
}

export function localSessionCount(): number {
  return state.entries.size;
}
