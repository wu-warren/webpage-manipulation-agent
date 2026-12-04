// translate_page against a German fixture with a deterministic fake translator (no model is called).
// Covers segment collection/skips, journaled apply + exact undo, the digit-run guard, stale collections,
// batching, verification rollback, scoped translation and the mock-planner loop.
import { describe, it, expect, afterEach } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { ToolExecutor, newRunState, type RunState } from "@/lib/tools/executor";
import { runAgent } from "@/lib/agent/loop";
import { MockScriptedProvider } from "@/lib/agent/providers/mock";
import type { Translator, TranslateLimits } from "@/lib/tools/translate";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "7e".repeat(12);
const adapter = new LocalAdapter();
let handle = "";
afterEach(async () => {
  if (handle) await adapter.close(handle);
  handle = "";
});

const DICT: Record<string, string> = {
  Startseite: "Home",
  Anmelden: "Log in",
  "Nachrichten aus Berlin": "News from Berlin",
  "Das Ticket kostet 19,99 € statt 24,50 €.": "The ticket costs €19.99 instead of €24.50.",
  "Am 4. Dezember 2026 kamen rund 12.500 Menschen zur Eröffnung.": "On December 4, 2026, around 12,500 people came to the opening.",
};
function fakeTranslator(override?: (s: string) => string | undefined) {
  const stats = { calls: 0, active: 0, peak: 0, sizes: [] as number[] };
  const t: Translator = {
    async translateBatch({ texts }) {
      stats.calls++;
      stats.sizes.push(texts.length);
      stats.active++;
      stats.peak = Math.max(stats.peak, stats.active);
      await new Promise((r) => setTimeout(r, 5));
      stats.active--;
      return { translations: texts.map((s) => override?.(s) ?? DICT[s] ?? `[EN] ${s}`), usage: { inputTokens: 100, outputTokens: 40 } };
    },
  };
  return { t, stats };
}

async function open() {
  handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/german-news.html`)).handle;
}
const withPage = <T>(fn: (p: Page) => Promise<T>) => adapter.withPage(handle, fn);
const rt = (name: string, args: unknown = {}): Promise<any> => withPage((p) => callRuntime<any>(p, KEY, name, args));
const snapshot = () => withPage((p) => p.evaluate(() => document.documentElement.getAttribute("lang") + "|" + document.body.innerHTML));
const text = (sel: string) => withPage((p) => p.$eval(sel, (e) => (e.textContent || "").replace(/\s+/g, " ").trim()));
function executor(translator?: Translator, limits?: Partial<TranslateLimits>, state: RunState = newRunState("tx_tr" + Math.random().toString(36).slice(2, 8)), deadline?: number) {
  return { state, run: (name: string, args: unknown) => withPage((p) => new ToolExecutor(p, KEY, state, { translator, translateLimits: limits, deadline }).execute(name, args)) };
}

describe("translate_page runtime: collect_text_segments", () => {
  it("collects visible letter text and skips scripts, code, form fields, translate=no, hidden and generated nodes", async () => {
    await open();
    const r = await rt("collect_text_segments", {});
    expect(r.ok).toBe(true);
    const texts: string[] = r.data.segments.filter((s: any) => !s.fixed).map((s: any) => s.text);
    for (const want of ["Startseite", "Anmelden", "Nachrichten aus Berlin", "Neue Straßenbahn fährt ab Montag", "Das Ticket kostet 19,99 € statt 24,50 €.", "Inhalt im Contents-Container", "Sichtbar", "und weiter", "Weiterlesen", "Impressum und Datenschutz"])
      expect(texts, want).toContain(want);
    const all = texts.join("\n");
    for (const never of ["Morgenpost Kompakt", "Eigenname", "Skript", "Geheimer Hinweis", "Verborgener Text", "Unsichtbarer Zusatz", "var preis", "Kommentar schreiben", "Alle Rubriken", "Suchbegriff", "Vom Agenten erzeugt", "+3,5"])
      expect(all, never).not.toContain(never);
    expect(r.data.skipped).toMatchObject({ generatedSubtrees: 1, hiddenText: 1 });
    expect(r.data.skipped.excludedSubtrees).toBeGreaterThanOrEqual(5); // brand, notranslate, form fields, code
    expect(r.data.skipped.hiddenSubtrees).toBe(2); // [hidden], display:none
    expect(r.data.skipped.noLetters).toBeGreaterThanOrEqual(1); // "+3,5 % · 2026"
    // the >1000-char paragraph is split into sentence-bounded parts of one text node
    const long = r.data.segments.filter((s: any) => s.text.includes("Weihnachtsmarkt auf dem Alexanderplatz") || s.text.includes("Feuerwerk"));
    const node = long[0].id.split(".")[0];
    const parts = r.data.segments.filter((s: any) => s.id.startsWith(node + "."));
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.every((s: any) => s.text.length <= 1000 && /[.!?]$/.test(s.text))).toBe(true);
    expect(r.data.truncated.textNodesNotCollected).toBe(0);
  });

  it("ignores a page-wide notranslate on <html>/<body> but respects element markers", async () => {
    await open();
    await withPage((p) => p.evaluate(() => { document.documentElement.setAttribute("translate", "no"); document.body.classList.add("notranslate"); }));
    const r = await rt("collect_text_segments", {});
    const texts: string[] = r.data.segments.map((s: any) => s.text);
    expect(texts).toContain("Nachrichten aus Berlin");
    expect(texts.join("\n")).not.toContain("Morgenpost Kompakt");
    const f = await rt("find_elements", { query: "Eigenname Events" });
    expect(await rt("collect_text_segments", { ref: f.data.matches[0].ref })).toMatchObject({ ok: false, error: { code: "excluded" } });
  });

  it("bounds the collection and reports what was not collected", async () => {
    await open();
    const r = await rt("collect_text_segments", { maxSegments: 5 });
    expect(r.ok && r.data.segments.length).toBe(5);
    expect(r.data.truncated.textNodesNotCollected).toBeGreaterThan(10);
  });

  it("refuses stale, forged and foreign segment ids", async () => {
    await open();
    const c1 = await rt("collect_text_segments", {});
    const c2 = await rt("collect_text_segments", {});
    const item = { id: c1.data.segments[0].id, text: "X" };
    expect(await rt("apply_text_segments", { collectionId: c1.data.collectionId, items: [item], txId: "t" })).toMatchObject({ ok: false, error: { code: "stale_collection" } });
    expect(await rt("apply_text_segments", { collectionId: "tc_zzzzzz_1", items: [item], txId: "t" })).toMatchObject({ ok: false, error: { code: "stale_collection" } });
    expect(await rt("apply_text_segments", { collectionId: c2.data.collectionId, items: [{ id: "99999.0", text: "X" }], txId: "t" })).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    await withPage((p) => p.reload());
    expect(await rt("apply_text_segments", { collectionId: c2.data.collectionId, items: [item], txId: "t" })).toMatchObject({ ok: false, error: { code: "stale_collection" } });
    expect(await text("h1")).toBe("Nachrichten aus Berlin");
  });
});

describe("translate_page tool (fake translator)", () => {
  it("translates the page in place, verifies it, and undo restores the exact original", async () => {
    await open();
    const before = await snapshot();
    const { t } = fakeTranslator();
    const ex = executor(t);
    const r: any = await ex.run("translate_page", { targetLanguage: "English" });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(await text("h1")).toBe("News from Berlin");
    expect(await text("#login")).toBe("Log in");
    expect(await text("#price")).toBe("The ticket costs €19.99 instead of €24.50.");
    expect(await text("header .brand")).toBe("Morgenpost Kompakt"); // translate="no"
    expect(await text("#long")).toMatch(/^\[EN\] Der Weihnachtsmarkt .*\[EN\] /);
    expect(await withPage((p) => p.evaluate(() => document.documentElement.lang))).toBe("en");
    expect(await withPage((p) => p.$eval("#story a", (a) => a.getAttribute("href")))).toBe("https://example.com/markt");
    expect(r.data.translated).toBe(r.data.collected.segments);
    expect(r.data.skipped).toEqual({ numbersChanged: 0, tooLong: 0, empty: 0, batchFailed: 0, changedOnPage: 0 });
    expect(r.data.lang).toBe("en");
    expect(r.data.verified.join(" ")).toMatch(/translations_applied.*links_unchanged.*lang\(html\)/);
    expect(ex.state.steps.map((s) => s.tool)).toEqual(["translate_page"]);
    expect(ex.state.subUsage.inputTokens).toBeGreaterThan(0);
    const u = await rt("undo_steps", { stepIds: [r.data.stepId] });
    expect(u.ok && u.data[0]).toMatchObject({ ok: true, conflicts: [] });
    expect(await snapshot()).toBe(before);
  });

  it("keeps the original for a segment whose translation changes a number", async () => {
    await open();
    const { t } = fakeTranslator((s) => (s.startsWith("Das Ticket") ? "The ticket costs €29.99 instead of €24.50." : undefined));
    const r: any = await executor(t).run("translate_page", { targetLanguage: "English" });
    expect(r.ok).toBe(true);
    expect(r.data.skipped.numbersChanged).toBe(1);
    expect(r.data.translated).toBe(r.data.collected.segments - 1);
    expect(await text("#price")).toBe("Das Ticket kostet 19,99 € statt 24,50 €.");
    expect(await text(".date")).toBe("On December 4, 2026, around 12,500 people came to the opening.");
  });

  it("batches with bounded concurrency and counts failed batches", async () => {
    await open();
    const { t, stats } = fakeTranslator();
    // the batch holding the nav links always gets an unusable reply
    const flaky: Translator = { translateBatch: (req) => (req.texts.includes("Startseite") ? Promise.resolve({ translations: null, error: "reply was not valid JSON" }) : t.translateBatch(req)) };
    const r: any = await executor(flaky, { batchSegments: 4, concurrency: 2 }).run("translate_page", { targetLanguage: "English" });
    expect(r.ok).toBe(true);
    const segments = r.data.collected.segments;
    const batches = Math.ceil(segments / 4);
    expect(r.data.batches).toMatchObject({ total: batches, failed: 1, retried: 1, errors: ["reply was not valid JSON"] });
    expect(r.data.skipped.batchFailed).toBe(4); // the first batch failed twice; its segments stay German
    expect(r.data.translated).toBe(segments - 4);
    expect(stats.peak).toBeLessThanOrEqual(2);
    expect(Math.max(...stats.sizes)).toBeLessThanOrEqual(4);
    expect(await text("nav")).toContain("Startseite");
  });

  it("applies what finished before the run deadline; a second call translates only the rest", async () => {
    await open();
    const before = await snapshot();
    const { t } = fakeTranslator();
    // the nav batch hangs until the time budget aborts it
    const hanging: Translator = {
      translateBatch: (req) =>
        req.texts.includes("Startseite") ? new Promise((_r, rej) => req.signal.addEventListener("abort", () => rej(new Error("Run aborted")))) : t.translateBatch(req),
    };
    const state = newRunState("tx_deadline");
    const first: any = await executor(hanging, { batchSegments: 4, concurrency: 2 }, state, Date.now() + 10_000 + 6_500).run("translate_page", { targetLanguage: "English" });
    expect(first.ok, JSON.stringify(first.error)).toBe(true);
    expect(first.data.skipped.batchFailed).toBe(4);
    expect(first.data.summary).toMatch(/stopped at the time limit/);
    expect(await text("h1")).toBe("News from Berlin");
    expect(await text("nav")).toContain("Startseite");
    const second: any = await executor(t, undefined, state).run("translate_page", { targetLanguage: "English" });
    expect(second.ok).toBe(true);
    expect(second.data.collected.segments).toBe(4); // only the nav links were left
    expect(second.data.collected.excluded.alreadyTranslated).toBe(first.data.collected.textNodes - 4);
    expect(await text("nav")).toBe("Home[EN] Politik[EN] Wirtschaft[EN] SportLog in");
    expect(state.steps.map((s) => s.tool)).toEqual(["translate_page", "translate_page"]);
    const u = await rt("undo_steps", { stepIds: state.steps.map((s) => s.stepId) });
    expect(u.ok && u.data.every((x: any) => x.ok)).toBe(true);
    expect(await snapshot()).toBe(before);
  }, 20_000);

  it("a repeat call skips text already translated or returned unchanged (names)", async () => {
    await open();
    const { t } = fakeTranslator((s) => (s === "Impressum und Datenschutz" ? s : undefined));
    const ex = executor(t);
    const first: any = await ex.run("translate_page", { targetLanguage: "English" });
    expect(first.ok).toBe(true);
    expect(first.data.unchanged).toBe(1);
    const again: any = await ex.run("translate_page", { targetLanguage: "English" });
    expect(again).toMatchObject({ ok: false, error: { code: "nothing_to_translate" } });
    expect(again.error.message).toMatch(/already translated into English/);
    // another target language starts from what is on the page now
    const french: any = await ex.run("translate_page", { targetLanguage: "French" });
    expect(french.ok).toBe(true);
    expect(french.data.collected.segments).toBe(first.data.collected.segments);
  });

  it("translates only the given element and sets lang there", async () => {
    await open();
    const f = await rt("find_elements", { query: "", role: "article" });
    const ref = f.data.matches[0].ref;
    const r: any = await executor(fakeTranslator().t).run("translate_page", { targetLanguage: "English", ref });
    expect(r.ok).toBe(true);
    expect(await text("#price")).toMatch(/^The ticket/);
    expect(await text("h1")).toBe("Nachrichten aus Berlin");
    expect(await text("nav")).toContain("Startseite");
    expect(await withPage((p) => p.evaluate(() => [document.documentElement.lang, document.getElementById("story")!.lang]))).toEqual(["de", "en"]);
  });

  it("rolls back when the page rewrites translated text (verification fails)", async () => {
    await open();
    const before = await snapshot();
    // a page script that "re-renders" the heading back to German whenever it changes
    await withPage((p) =>
      p.evaluate(() => {
        const h = document.querySelector("h1")!;
        new MutationObserver(() => {
          if (h.firstChild && h.firstChild.nodeValue !== "Nachrichten aus Berlin") h.firstChild.nodeValue = "Nachrichten aus Berlin";
        }).observe(h, { characterData: true, subtree: true });
      }),
    );
    const ex = executor(fakeTranslator().t);
    const r: any = await ex.run("translate_page", { targetLanguage: "English" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("verification_failed");
    expect(r.error.message).toMatch(/rolled back/);
    expect(ex.state.steps).toEqual([]);
    expect(await snapshot()).toBe(before);
  });

  it("without a translator returns a clear error and changes nothing", async () => {
    await open();
    const before = await snapshot();
    const r: any = await executor(undefined).run("translate_page", { targetLanguage: "English" });
    expect(r).toMatchObject({ ok: false, error: { code: "no_translator" } });
    expect(await snapshot()).toBe(before);
  });
});

describe("translate_page in the agent loop (mock planner)", () => {
  const limits = { maxRounds: 6, maxToolCalls: 10, maxRepairs: 2, runTimeoutMs: 30000, maxObservationBytes: 50000 };
  const loop = (translator?: Translator | null) =>
    withPage((page) => runAgent({ page, runtimeKey: KEY, txId: "tx_loop", instruction: "Translate this page into English.", recipeHints: [], provider: new MockScriptedProvider(), limits, emit: () => {}, signal: new AbortController().signal, translator }));

  it("one translate_page call; verified, usage counted, undoable", async () => {
    await open();
    const before = await snapshot();
    const s = await loop(fakeTranslator().t);
    expect(s.status).toBe("verified");
    expect(s.toolCalls.map((c) => c.name)).toEqual(["inspect_page", "translate_page"]);
    expect(s.usage.inputTokens).toBeGreaterThan(0);
    expect(await text("h1")).toBe("News from Berlin");
    const u = await rt("undo_steps", { stepIds: s.steps.map((x) => x.stepId) });
    expect(u.ok && u.data.every((x: any) => x.ok)).toBe(true);
    expect(await snapshot()).toBe(before);
  });

  it("mock mode has no translator: honest refusal, page unchanged", async () => {
    await open();
    const before = await snapshot();
    const s = await loop(undefined);
    expect(s.status).toBe("refused");
    expect(s.message).toMatch(/translator/);
    expect(await snapshot()).toBe(before);
  });
});
