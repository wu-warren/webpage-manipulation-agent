// Live view: input forwarding, input rules (sensitive fields, form submits, lock), navigation handling,
// ownership and the frame stream. Local Chromium + memory store + MOCK planner (for one edit).
import { describe, it, expect, beforeAll } from "vitest";
import type { Page } from "playwright-core";

beforeAll(() => {
  process.env.APP_MODE = "local";
  process.env.WMA_MOCK_MODEL = "1";
  process.env.APPROVED_DOMAINS = "en.wikipedia.org";
});

const FX = "https://fixtures.wma.invalid";
const LIVE = `${FX}/dev/live-a.html`;
const ownerId = (c: string) => c.repeat(32);

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, ms = 10_000): Promise<string> {
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), deadline - Date.now()))]);
    if (!r || r.done) break;
    buf += dec.decode(r.value, { stream: true });
    if (buf.includes(needle)) return buf;
  }
  throw new Error(`stream never contained ${JSON.stringify(needle)}; got ${JSON.stringify(buf.slice(0, 120))}`);
}

describe("live view", async () => {
  const svc = await import("@/lib/session/service");
  const live = await import("@/lib/session/live");
  const { getStore } = await import("@/lib/store");
  const { getBrowserAdapter } = await import("@/lib/browser");
  const { localGuardStats } = await import("@/lib/browser/local");

  const handleOf = async (id: string) => (await getStore().get<{ handle: string }>(`wma:s:${id}`))!.handle;
  const withPage = async <T,>(id: string, fn: (p: Page) => Promise<T>) => (await getBrowserAdapter()).withPage(await handleOf(id), fn);
  const at = (id: string, sel: string) =>
    withPage(id, async (p) => {
      const b = (await p.locator(sel).boundingBox())!;
      const vp = p.viewportSize()!;
      return { x: (b.x + b.width / 2) / (vp.width - 1), y: (b.y + b.height / 2) / (vp.height - 1) };
    });
  const click = (pt: { x: number; y: number }) => [{ t: "down", ...pt }, { t: "up", ...pt }];
  const keys = (s: string) => [...s].map((key) => ({ t: "key", key }));
  const send = (id: string, o: string, events: unknown[]) => live.liveInput(id, o, live.LiveInputBody.parse({ events }).events);

  it("forwards clicks and typing", async () => {
    const o = ownerId("1");
    const s = await svc.createSession(o, "ip", LIVE);
    await send(s.id, o, click(await at(s.id, "#btn")));
    expect(await withPage(s.id, (p) => p.textContent("#clicks"))).toBe("clicks: 1");
    await send(s.id, o, [...click(await at(s.id, "#name")), ...keys("hx"), { t: "key", key: "Backspace" }, ...keys("i")]);
    expect(await withPage(s.id, (p) => p.inputValue("#name"))).toBe("hi");
  });

  it("blocks typing into password and card fields", async () => {
    const o = ownerId("2");
    const s = await svc.createSession(o, "ip", LIVE);
    const r1 = await send(s.id, o, [...click(await at(s.id, "#pw")), ...keys("secret")]);
    expect(r1.blocked?.code).toBe("password");
    expect(await withPage(s.id, (p) => p.inputValue("#pw"))).toBe("");
    const r2 = await send(s.id, o, [...click(await at(s.id, "#cc")), ...keys("4242")]);
    expect(r2.blocked?.code).toBe("sensitive");
    expect(await withPage(s.id, (p) => p.inputValue("#cc"))).toBe("");
  });

  it("stops form submission but allows a GET site search", async () => {
    const o = ownerId("3");
    const s = await svc.createSession(o, "ip", LIVE);
    await send(s.id, o, [...click(await at(s.id, "#msg")), ...keys("hello"), { t: "key", key: "Enter" }]);
    await send(s.id, o, click(await at(s.id, "#send")));
    await withPage(s.id, (p) => p.waitForTimeout(600));
    expect(await withPage(s.id, async (p) => [p.url(), await p.title()])).toEqual([LIVE, "Live input test page"]);

    await send(s.id, o, [...click(await at(s.id, "#q")), ...keys("cs"), { t: "key", key: "Enter" }]);
    await withPage(s.id, (p) => p.waitForURL(/catalog-a\.html\?q=cs/, { timeout: 5000 }));
    const pub = await svc.getPublic(s.id, o);
    expect(pub.url).toBe(`${FX}/dev/catalog-a.html`);
    expect(pub.notice).toBeUndefined(); // no edits existed, so nothing was discarded
  });

  it("opens target=_blank links in the same tab", async () => {
    const o = ownerId("4");
    const s = await svc.createSession(o, "ip", LIVE);
    await send(s.id, o, click(await at(s.id, "#blank")));
    await withPage(s.id, (p) => p.waitForURL(/catalog-a\.html/, { timeout: 5000 }));
    expect(await withPage(s.id, async (p) => p.context().pages().length)).toBe(1);
  });

  it("a link outside the allowlist is blocked and the original page is kept", async () => {
    const o = ownerId("5");
    const s = await svc.createSession(o, "ip", LIVE);
    await send(s.id, o, click(await at(s.id, "#outside")));
    await withPage(s.id, (p) => p.waitForTimeout(800));
    const pub = await svc.getPublic(s.id, o);
    expect(pub.url).toBe(LIVE);
    expect(await withPage(s.id, async (p) => p.url())).toBe(LIVE);
    expect(localGuardStats(await handleOf(s.id))!.blocked.some((b) => b.reason === "navigation outside allowlist")).toBe(true);
  });

  it("navigating away or reloading discards edits and disables undo", async () => {
    const o = ownerId("6");
    const s = await svc.createSession(o, "ip", `${FX}/dev/grocery-a.html`);
    const prep = await svc.prepareRun(s.id, o, "ip", "Add unit prices per oz", "req-live0001", false);
    await svc.executeRun(prep, "Add unit prices per oz", () => {}, new AbortController().signal);
    expect((await svc.getPublic(s.id, o)).canUndo).toBe(true);
    await withPage(s.id, (p) => p.goto(`${FX}/dev/article-a.html`));
    const pub = await svc.getPublic(s.id, o);
    expect(pub.url).toBe(`${FX}/dev/article-a.html`);
    expect(pub.canUndo).toBe(false);
    expect(pub.notice).toMatch(/discarded/);
    await expect(svc.undoLatest(s.id, o)).rejects.toMatchObject({ code: "nothing_to_undo" });

    const prep2 = await svc.prepareRun(s.id, o, "ip", "Remove the ads", "req-live0002", false);
    await svc.executeRun(prep2, "Remove the ads", () => {}, new AbortController().signal);
    expect((await svc.getPublic(s.id, o)).canUndo).toBe(true);
    await withPage(s.id, (p) => p.reload());
    const after = await svc.getPublic(s.id, o);
    expect(after.canUndo).toBe(false);
    expect(after.notice).toMatch(/reloaded/);
  });

  it("pauses input while the agent holds the session lock", async () => {
    const o = ownerId("7");
    const s = await svc.createSession(o, "ip", LIVE);
    await getStore().set(`wma:lock:${s.id}`, "agent", 30);
    await expect(send(s.id, o, click(await at(s.id, "#btn")))).rejects.toMatchObject({ status: 409, code: "busy" });
    await getStore().del(`wma:lock:${s.id}`);
    expect(await withPage(s.id, (p) => p.textContent("#clicks"))).toBe("clicks: 0");
  });

  it("enforces ownership on input and on the stream", async () => {
    const o = ownerId("8");
    const s = await svc.createSession(o, "ip", LIVE);
    await expect(send(s.id, ownerId("9"), [{ t: "move", x: 0.5, y: 0.5 }])).rejects.toMatchObject({ status: 404 });
    await expect(live.openLive(s.id, ownerId("9"), new AbortController().signal)).rejects.toMatchObject({ status: 404 });
  });

  it("rejects malformed input events", () => {
    const bad = [
      [{ t: "key", key: "Control+a" }],
      [{ t: "key", key: "\u0000" }],
      [{ t: "move", x: 2, y: 0 }],
      [{ t: "eval", code: "alert(1)" }],
      [{ t: "click", selector: "#btn" }],
      Array.from({ length: 61 }, () => ({ t: "move", x: 0, y: 0 })),
    ];
    for (const events of bad) expect(live.LiveInputBody.safeParse({ events }).success).toBe(false);
  });

  it("streams frames and navigation events; a second viewer replaces the first", async () => {
    const o = ownerId("a");
    const s = await svc.createSession(o, "ip", LIVE);
    const ac1 = new AbortController();
    const r1 = (await live.openLive(s.id, o, ac1.signal)).getReader();
    expect(await readUntil(r1, "event: frame")).toContain("event: ready");
    await send(s.id, o, click(await at(s.id, "#link")));
    expect(await readUntil(r1, "event: nav")).toContain("article-a.html");
    const ac2 = new AbortController();
    const r2 = (await live.openLive(s.id, o, ac2.signal)).getReader();
    expect(await readUntil(r1, "event: end")).toContain("replaced");
    await readUntil(r2, "event: frame");
    ac1.abort();
    ac2.abort();
  });
});
