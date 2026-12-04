// Browserbase adapter: remote isolated Chromium, reached per request over CDP with playwright-core.
// Sessions are created with keepAlive so edits survive between serverless requests (requires a paid
// Browserbase plan). If keepAlive is unavailable we fail with an explicit error instead of faking persistence.
// UNVERIFIED: not exercised against a live Browserbase account in this repository yet.
import Browserbase from "@browserbasehq/sdk";
import { chromium, type Page } from "playwright-core";
import type { BrowserAdapter, OpenResult } from "./adapter";
import { BrowserGoneError } from "./adapter";
import { installGuard } from "./guard";

export class BrowserbaseAdapter implements BrowserAdapter {
  readonly kind = "browserbase" as const;
  private bb: Browserbase;
  constructor(private apiKey: string, private projectId: string, private ttlSec: number, private riskPolicyId?: string) {
    this.bb = new Browserbase({ apiKey });
  }

  private async connect(handle: string) {
    const s = await this.bb.sessions.retrieve(handle);
    if (s.status !== "RUNNING") throw new BrowserGoneError("Browser session ended");
    const connectUrl = (s as unknown as { connectUrl?: string }).connectUrl;
    if (!connectUrl) throw new BrowserGoneError("Browser session has no connect URL");
    const browser = await chromium.connectOverCDP(connectUrl, { timeout: 15_000 });
    const context = browser.contexts()[0];
    if (!context) throw new BrowserGoneError("No browser context");
    // Routes are per-connection; re-install on every connect so every request this connection sees is checked.
    await installGuard(context, { allowFixtures: true }, { blocked: [] });
    const cdp = await browser.newBrowserCDPSession();
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
    const page = context.pages()[0] ?? (await context.newPage());
    return { browser, page };
  }

  async open(url: string): Promise<OpenResult> {
    const session = await this.bb.sessions.create({
      projectId: this.projectId,
      keepAlive: true,
      api_timeout: Math.min(21600, Math.max(60, this.ttlSec + 60)), // seconds; SDK 2.30 field name
      browserSettings: {
        blockAds: false,
        solveCaptchas: false, // never defeat bot controls
        recordSession: false,
        logSession: false,
        ...(this.riskPolicyId ? { riskPolicyId: this.riskPolicyId } : {}),
      } as never,
    });
    const handle = session.id;
    try {
      return await this.withPage(handle, async (page) => {
        page.on("dialog", (d) => d.dismiss().catch(() => {}));
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
        { await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => {}); }
        return { handle, finalUrl: page.url(), title: await page.title() };
      });
    } catch (e) {
      await this.close(handle);
      throw e;
    }
  }

  async withPage<T>(handle: string, fn: (page: Page) => Promise<T>): Promise<T> {
    const { browser, page } = await this.connect(handle);
    try {
      return await fn(page);
    } finally {
      // Disconnect only. For connectOverCDP, close() drops our connection; keepAlive keeps the session.
      await browser.close().catch(() => {});
    }
  }

  async close(handle: string) {
    await this.bb.sessions.update(handle, { projectId: this.projectId, status: "REQUEST_RELEASE" } as never).catch(() => {});
  }
}
