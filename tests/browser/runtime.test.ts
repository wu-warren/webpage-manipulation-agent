import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { LocalAdapter } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "ab".repeat(12);
const adapter = new LocalAdapter(["example.com"]);
let handle = "";
const call = (name: string, args: unknown = {}) => adapter.withPage(handle, (p) => callRuntime<any>(p, KEY, name, args));

describe("page runtime on grocery fixture", () => {
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/grocery-a.html`)).handle;
  });
  afterAll(async () => adapter.close(handle));

  it("inspects the page", async () => {
    const r = await call("inspect_page", {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.title).toContain("FreshCart");
    expect(r.data.repeatedGroups[0].itemCount).toBe(6);
    const reasons = r.data.distractionCandidates.map((d: any) => d.desc + ":" + d.reasons.join(","));
    expect(reasons.join(" ")).toMatch(/promo-banner/);
    expect(reasons.join(" ")).toMatch(/cookie-popup/);
  });

  it("hides, observes and undoes", async () => {
    const f = await call("find_elements", { query: "promo banner" });
    expect(f.ok).toBe(true);
    if (!f.ok) return;
    const ref = f.data.matches[0].ref;
    const h = await call("hide_elements", { refs: [ref], txId: "t1" });
    expect(h.ok).toBe(true);
    if (!h.ok) return;
    let o = await call("observe", { queries: [{ type: "element", ref }] });
    expect(o.ok && o.data[0].visible).toBe(false);
    const u = await call("undo_steps", { stepIds: [h.data.stepId] });
    expect(u.ok && u.data[0].ok).toBe(true);
    o = await call("observe", { queries: [{ type: "element", ref }] });
    expect(o.ok && o.data[0].visible).toBe(true);
  });

  it("refuses to hide main content", async () => {
    const f = await call("find_elements", { query: "", role: "main" });
    const ref = f.ok ? f.data.matches[0].ref : "";
    const h = await call("hide_elements", { refs: [ref], txId: "t2", userExplicitlyRequested: true });
    expect(h.ok).toBe(false);
    if (!h.ok) expect(h.error.code).toBe("protected");
  });

  it("extracts records with struck price handling", async () => {
    const g = await call("find_repeated_groups", {});
    const gref = g.ok ? g.data.groups[0].groupRef : "";
    const r = await call("extract_records", { groupRef: gref, fields: [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }, { name: "link", kind: "link" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const vals = r.data.records.map((x: any) => x.values);
    expect(vals[0]).toMatchObject({ title: "House Blend Ground Coffee", price: "$12.99", link: "https://example.com/p/1" });
    expect(vals[0].quantity).toMatch(/12 oz/);
    expect(vals[2].price).toMatch(/13\.49/);
    expect(vals[2].price).not.toMatch(/15\.99/);
  });

  it("rejects stale and forged refs", async () => {
    const r = await call("hide_elements", { refs: ["e_zzzzzz_1"], txId: "t3" });
    expect(r.ok).toBe(false);
    const r2 = await call("hide_elements", { refs: ["body"], txId: "t3" });
    expect(r2.ok).toBe(false);
  });
});

describe("hidden-text price trap", () => {
  it("ignores display:none prices inside items", async () => {
    const a = new LocalAdapter([]);
    const { handle: h } = await a.open(`${FIXTURE_ORIGIN}/dev/hidden-price.html`);
    const r = await a.withPage(h, async (p) => {
      const g = await callRuntime<any>(p, KEY, "find_repeated_groups", {});
      return callRuntime<any>(p, KEY, "extract_records", { groupRef: g.ok ? g.data.groups[0].groupRef : "", fields: [{ name: "price", kind: "price" }] });
    });
    expect(r.ok && r.data.records[0].values.price).toBe("$3.00");
    await a.close(h);
  });
});
