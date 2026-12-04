// Session service: ownership, duplicate requests, concurrency lock, rate limits, kill switch. Uses the
// local adapter + memory store + MOCK planner (pipeline only).
import { describe, it, expect, beforeAll } from "vitest";

beforeAll(() => {
  process.env.APP_MODE = "local";
  process.env.WMA_MOCK_MODEL = "1";
  process.env.APPROVED_DOMAINS = "en.wikipedia.org";
  process.env.RATE_LIMIT_RUNS_PER_HOUR = "3";
});

describe("session service", async () => {
  const svc = await import("@/lib/session/service");
  const url = "https://fixtures.wma.invalid/dev/grocery-a.html";

  it("enforces ownership without revealing existence", async () => {
    const s = await svc.createSession("a".repeat(32), "ip1", url);
    await expect(svc.getPublic(s.id, "b".repeat(32))).rejects.toMatchObject({ status: 404 });
    await expect(svc.undoLatest(s.id, "b".repeat(32))).rejects.toMatchObject({ status: 404 });
    await expect(svc.exportBundle(s.id, "b".repeat(32))).rejects.toMatchObject({ status: 404 });
    await expect(svc.getPublic("../../etc", "a".repeat(32))).rejects.toMatchObject({ status: 404 });
    const pub = await svc.getPublic(s.id, "a".repeat(32));
    expect(JSON.stringify(pub)).not.toMatch(/handle|runtimeKey|__wma_/);
  });

  it("rejects duplicate requestIds and concurrent runs", async () => {
    const owner = "c".repeat(32);
    const s = await svc.createSession(owner, "ip2", url);
    const prep1 = await svc.prepareRun(s.id, owner, "ip2", "Add unit prices per oz", "req-aaaaaaaa", false);
    await expect(svc.prepareRun(s.id, owner, "ip2", "Add unit prices per oz", "req-aaaaaaaa", false)).rejects.toMatchObject({ code: "duplicate_request" });
    const prep2 = await svc.prepareRun(s.id, owner, "ip2", "Remove the ads", "req-bbbbbbbb", false);
    const results = await Promise.allSettled([svc.executeRun(prep1, "Add unit prices per oz", () => {}, new AbortController().signal), svc.executeRun(prep2, "Remove the ads", () => {}, new AbortController().signal)]);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.reason.code).toBe("busy");
  });

  it("rate-limits runs per owner", async () => {
    const owner = "d".repeat(32);
    const s = await svc.createSession(owner, "ip3", url);
    for (let i = 0; i < 3; i++) await svc.prepareRun(s.id, owner, "ip3", "x", `req-rl${i}aaaaa`, false);
    await expect(svc.prepareRun(s.id, owner, "ip3", "x", "req-rl9aaaaa", false)).rejects.toMatchObject({ status: 429 });
  });

  it("rejects oversized instructions and honors the kill switch", async () => {
    const owner = "e".repeat(32);
    const s = await svc.createSession(owner, "ip4", url);
    await expect(svc.prepareRun(s.id, owner, "ip4", "x".repeat(20_001), "req-bigaaaaa", false)).rejects.toMatchObject({ status: 400 });
    process.env.WMA_DISABLED = "1";
    await expect(svc.createSession(owner, "ip4", url)).rejects.toMatchObject({ status: 503 });
    delete process.env.WMA_DISABLED;
  });

  it("one active session per owner: opening a new one closes the old", async () => {
    const owner = "f".repeat(32);
    const s1 = await svc.createSession(owner, "ip5", url);
    await svc.createSession(owner, "ip5", url);
    await expect(svc.getPublic(s1.id, owner)).rejects.toMatchObject({ status: 404 });
  });

  it("imports only valid recipes", async () => {
    const owner = "1".repeat(32);
    const s = await svc.createSession(owner, "ip6", url);
    await expect(svc.importRecipe(s.id, owner, "---\ntype: Transformation Recipe\ntype: dup\n---\n")).rejects.toMatchObject({ code: "invalid_recipe" });
    await expect(svc.importRecipe(s.id, owner, "---\ntype: Transformation Recipe\nx-wma-steps:\n  - tool: eval_js\n    purpose: x\n---\n")).rejects.toMatchObject({ code: "invalid_recipe" });
    const ok = await svc.importRecipe(s.id, owner, "---\ntype: Transformation Recipe\ntitle: Mine\nx-wma-intent: unit_price\nx-wma-steps:\n  - tool: find_repeated_groups\n    purpose: find\n---\n");
    expect(ok.title).toBe("Mine");
  });
});
