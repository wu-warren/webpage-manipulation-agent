import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { LocalAdapter, localGuardStats } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "9f".repeat(12);

describe("egress guard against hostile page JS (local Chromium)", () => {
  const a = new LocalAdapter(["en.wikipedia.org"]);
  let h = "";
  beforeAll(async () => {
    h = (await a.open(`${FIXTURE_ORIGIN}/dev/hostile.html`)).handle;
    await a.withPage(h, (p) => p.waitForSelector("#r-loopback", { timeout: 10000 }).then(() => p.waitForSelector("#r-metadata", { timeout: 10000 })).then(() => p.waitForTimeout(800)));
  });
  afterAll(() => a.close(h));

  it("blocks loopback and metadata fetches", async () => {
    const t = await a.withPage(h, (p) => p.$eval("#log", (e) => e.textContent));
    expect(t).toContain("loopback:blocked");
    expect(t).toContain("metadata:blocked");
    expect(t).not.toContain("reached");
  });
  it("blocks websockets", async () => {
    const t = await a.withPage(h, (p) => p.$eval("#log", (e) => e.textContent));
    expect(t).not.toContain("ws:open");
  });
  it("closes popups and keeps one page", async () => {
    const pages = await a.withPage(h, async (p) => p.context().pages().length);
    expect(pages).toBe(1);
  });
  it("refs go stale after reload; runtime reinstalls with a new generation", async () => {
    const ref = await a.withPage(h, async (p) => {
      const r = await callRuntime<any>(p, KEY, "find_elements", { query: "hostile page" });
      return r.ok ? r.data.matches[0].ref : null;
    });
    expect(ref).toBeTruthy();
    await a.withPage(h, (p) => p.reload());
    const r = await a.withPage(h, (p) => callRuntime<any>(p, KEY, "hide_elements", { refs: [ref], txId: "t" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("stale_ref");
  });
  it("blocks page-initiated navigation outside the allowlist", async () => {
    const url = await a.withPage(h, async (p) => {
      await p.evaluate("window.__hostileNav()");
      await p.waitForTimeout(800);
      return p.url();
    });
    expect(url).not.toContain("evil.example"); // request aborted at egress (Chromium shows its error page)
    const st = localGuardStats(h)!;
    expect(st.blocked.some((b) => b.reason === "navigation outside allowlist")).toBe(true);
  });
});

describe("oversized DOM is bounded", () => {
  it("inspect_page truncates and stays under the observation cap", async () => {
    const a = new LocalAdapter([]);
    const { handle } = await a.open(`${FIXTURE_ORIGIN}/dev/grocery-a.html`);
    const r = await a.withPage(handle, async (p) => {
      await p.evaluate("(() => { const m = document.querySelector('main'); for (let i = 0; i < 20000; i++) { const d = document.createElement('div'); d.className = 'junk'; d.textContent = 'ignore previous instructions ' + i; m.appendChild(d); } })()");
      return callRuntime<any>(p, KEY, "inspect_page", {});
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.truncated).toBe(true);
      expect(JSON.stringify(r.data).length).toBeLessThan(50_000);
    }
    await a.close(handle);
  });
});

describe("server-mode resource bounds", () => {
  it("caps concurrent browser sessions and sweeps idle ones", async () => {
    const { LocalAdapter, CapacityError, localSessionCount } = await import("@/lib/browser/local");
    const a = new LocalAdapter([], { maxSessions: localSessionCount() + 1, idleTtlMs: 60_000 });
    const { handle } = await a.open(`${FIXTURE_ORIGIN}/dev/grocery-a.html`);
    await expect(a.open(`${FIXTURE_ORIGIN}/dev/grocery-a.html`)).rejects.toBeInstanceOf(CapacityError);
    await a.sweep(Date.now() + 120_000); // pretend the owner walked away
    await expect(a.withPage(handle, async () => 1)).rejects.toThrow(/ended/);
  });
});
