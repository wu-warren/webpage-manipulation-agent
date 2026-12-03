// LOCAL DEVELOPMENT ADAPTER. Keeps Chromium in this Node process's memory. Not for serverless/public use.
import type { Browser, BrowserContext, Page } from "playwright-core";
import { randomUUID } from "node:crypto";
import type { BrowserAdapter, OpenResult } from "./adapter";
import { BrowserGoneError } from "./adapter";
import { installGuard, type GuardStats } from "./guard";

interface Entry { context: BrowserContext; page: Page; stats: GuardStats; busy: Promise<unknown> }
const g = globalThis as unknown as { __wmaLocal?: { browser?: Promise<Browser>; entries: Map<string, Entry> } };
g.__wmaLocal ??= { entries: new Map() };
const state = g.__wmaLocal;

async function browser(): Promise<Browser> {
  if (!state.browser) {
    // `playwright` (dev dependency) knows where its downloaded Chromium lives.
    state.browser = import("playwright").then((m) => m.chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] }));
  }
  return state.browser;
}

export class LocalAdapter implements BrowserAdapter {
  readonly kind = "local" as const;
  constructor(private approvedDomains: string[]) {}

  async open(url: string): Promise<OpenResult> {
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
    await installGuard(context, { approvedDomains: this.approvedDomains, allowFixtures: true }, stats);
    const page = await context.newPage();
    page.on("dialog", (d) => d.dismiss().catch(() => {}));
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
    } catch (e) {
      await context.close();
      throw new Error(`Page failed to load: ${(e as Error).message.split("\n")[0]}`);
    }
    const handle = randomUUID();
    state.entries.set(handle, { context, page, stats, busy: Promise.resolve() });
    return { handle, finalUrl: page.url(), title: await page.title() };
  }

  async withPage<T>(handle: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const e = state.entries.get(handle);
    if (!e || e.page.isClosed()) throw new BrowserGoneError("Browser session ended");
    const run = e.busy.then(() => fn(e.page));
    e.busy = run.catch(() => {});
    return run;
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
