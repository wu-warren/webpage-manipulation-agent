import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { LocalAdapter } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "ab".repeat(12);
const adapter = new LocalAdapter();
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

  it("hides main content when asked (no protected regions)", async () => {
    const f = await call("find_elements", { query: "", role: "main" });
    const ref = f.ok ? f.data.matches[0].ref : "";
    const h = await call("hide_elements", { refs: [ref], txId: "t2" });
    expect(h.ok).toBe(true);
    if (h.ok) await call("undo_steps", { stepIds: [h.data.stepId] });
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
    const a = new LocalAdapter();
    const { handle: h } = await a.open(`${FIXTURE_ORIGIN}/dev/hidden-price.html`);
    const r = await a.withPage(h, async (p) => {
      const g = await callRuntime<any>(p, KEY, "find_repeated_groups", {});
      return callRuntime<any>(p, KEY, "extract_records", { groupRef: g.ok ? g.data.groups[0].groupRef : "", fields: [{ name: "price", kind: "price" }] });
    });
    expect(r.ok && r.data.records[0].values.price).toBe("$3.00");
    await a.close(h);
  });
});

describe("text and DOM editing tools", () => {
  const a = new LocalAdapter();
  let h = "";
  const c = (name: string, args: unknown = {}) => a.withPage(h, (p) => callRuntime<any>(p, KEY, name, args));
  const text = (sel: string) => a.withPage(h, (p) => p.$eval(sel, (e) => (e as HTMLElement).innerText));
  beforeAll(async () => {
    h = (await a.open(`${FIXTURE_ORIGIN}/dev/article-a.html`)).handle;
    await a.withPage(h, (p) => p.evaluate(`document.querySelector("article").insertAdjacentHTML("beforeend", '<p id="t">He is the <a href="/x">father of\\n  theoretical</a> computer science. It\u2019s true.</p>')`));
  });
  afterAll(() => a.close(h));

  it("replace_text edits text across inline tags and undoes exactly", async () => {
    const before = await a.withPage(h, (p) => p.$eval("#t", (e) => e.innerHTML));
    const r = await c("replace_text", { find: "father of theoretical computer science", replace: "founder of modern computing", txId: "x" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.replaced).toBe(1);
    expect(await text("#t")).toBe("He is the founder of modern computing. It\u2019s true.");
    expect(await a.withPage(h, (p) => p.$eval("#t a", (e) => e.getAttribute("href")))).toBe("/x"); // link kept
    const u = await c("undo_steps", { stepIds: [r.data.stepId] });
    expect(u.ok && u.data[0].ok).toBe(true);
    expect(await a.withPage(h, (p) => p.$eval("#t", (e) => e.innerHTML))).toBe(before);
  });

  it("replace_text matches curly quotes, case options, regex groups, and reports not_found", async () => {
    const q = await c("replace_text", { find: "It's true", replace: "Really", txId: "x" });
    expect(q.ok).toBe(true);
    const ci = await c("replace_text", { find: "MIYAWAKI", replace: "Pocket", txId: "x" });
    expect(ci.ok).toBe(false);
    if (!ci.ok) expect(ci.error.message).toMatch(/caseSensitive:false/);
    const ok = await c("replace_text", { find: "MIYAWAKI", replace: "Pocket", caseSensitive: false, txId: "x" });
    expect(ok.ok).toBe(true);
    const re = await c("replace_text", { find: "(\\d+) min read", replace: "$1 minutes", regex: true, txId: "x" });
    expect(re.ok).toBe(true);
    expect(await text(".byline")).toContain("6 minutes");
    const nf = await c("replace_text", { find: "zzz not on page", replace: "y", txId: "x" });
    expect(nf.ok).toBe(false);
    if (!nf.ok) expect(nf.error.code).toBe("not_found");
  });

  it("set_text, set_html, insert_html, remove_elements, set_attributes, add_css are journaled and undoable", async () => {
    const h1 = (await c("find_elements", { query: "Why cities are planting tiny forests", role: "heading" })) as any;
    const ref = h1.data.matches[0].ref;
    const steps: string[] = [];
    const st = (await c("set_text", { ref, text: "New headline", txId: "y" })) as any;
    expect(st.ok).toBe(true);
    steps.push(st.data.stepId);
    expect(await text("h1")).toBe("New headline");
    const ins = (await c("insert_html", { anchorRef: ref, position: "after", html: "<p class='sum'>Summary <b>here</b></p>", txId: "y" })) as any;
    expect(ins.ok).toBe(true);
    steps.push(ins.data.stepId);
    expect(await text(".sum")).toBe("Summary here");
    const sumRef = ins.data.insertedRefs[0];
    const sh = (await c("set_html", { ref: sumRef, html: "<i>Rewritten</i>", txId: "y" })) as any;
    expect(sh.ok).toBe(true);
    steps.push(sh.data.stepId);
    const ad = (await c("find_elements", { query: "Mortgage rates" })) as any;
    const rm = (await c("remove_elements", { refs: [ad.data.matches[0].ref], txId: "y" })) as any;
    expect(rm.ok).toBe(true);
    steps.push(rm.data.stepId);
    const at = (await c("set_attributes", { ref, attributes: { title: "hello", id: null }, txId: "y" })) as any;
    expect(at.ok).toBe(true);
    steps.push(at.data.stepId);
    const css = (await c("add_css", { css: "body { background: rgb(1, 2, 3) }", txId: "y" })) as any;
    expect(css.ok).toBe(true);
    steps.push(css.data.stepId);
    expect(await a.withPage(h, (p) => p.evaluate("getComputedStyle(document.body).backgroundColor"))).toBe("rgb(1, 2, 3)");
    const status = await c("step_status", { stepIds: steps });
    expect(status.ok && status.data.every((x: any) => x.intact)).toBe(true);
    const u = await c("undo_steps", { stepIds: steps });
    expect(u.ok && u.data.every((x: any) => x.ok)).toBe(true);
    expect(await text("h1")).toBe("Why cities are planting tiny forests");
    expect(await a.withPage(h, (p) => p.$$eval(".sum", (e) => e.length))).toBe(0);
    expect(await text("article")).toContain("Mortgage rates just dropped");
    expect(await a.withPage(h, (p) => p.evaluate("getComputedStyle(document.body).backgroundColor"))).toBe("rgba(0, 0, 0, 0)");
  });

  it("read_text pages through visible text; form inputs get refs", async () => {
    const r = await c("read_text", { limit: 200 });
    expect(r.ok && r.data.total > 200 && r.data.nextOffset === 200).toBe(true);
    const f = (await c("find_elements", { query: "", role: "textbox" })) as any;
    const inp = await c("find_elements", { query: "email" });
    expect(f.ok || inp.ok).toBe(true);
  });
});
