import { describe, it, expect } from "vitest";
import { parseConcept, resolveLink, isConcept, markdownLinks } from "@/lib/okf/frontmatter";
import { curatedRecipes, selectRecipes, recipeFromMarkdown } from "@/lib/okf/recipes";
import { buildBundle, redactPersonal, type ExportRun } from "@/lib/okf/bundle";

describe("OKF frontmatter", () => {
  it("parses a concept and preserves unknown keys", () => {
    const r = parseConcept("---\ntype: Transformation Recipe\nx-other-thing: {a: 1}\nfuture_key: yes\n---\nbody");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.frontmatter!["x-other-thing"]).toEqual({ a: 1 });
      expect(r.frontmatter!.future_key).toBe("yes"); // YAML 1.2 core: 'yes' is a string
    }
  });
  it("rejects duplicate keys, custom tags, aliases bombs, unterminated and oversized frontmatter", () => {
    expect(parseConcept("---\ntype: a\ntype: b\n---\n").ok).toBe(false);
    expect(parseConcept("---\ntype: !!js/function 'x'\n---\n").ok).toBe(false);
    expect(parseConcept("---\ntype: !custom x\n---\n").ok).toBe(false);
    expect(parseConcept("---\na: &x [1]\nb: *x\ntype: t\n---\n").ok).toBe(false);
    expect(parseConcept("---\ntype: a\n").ok).toBe(false);
    expect(parseConcept("---\n" + "k: " + "x".repeat(9000) + "\n---\n").ok).toBe(false);
    expect(parseConcept("---\n- a\n- b\n---\n").ok).toBe(false);
  });
  it("treats missing frontmatter as non-concept, reserved names as non-concepts", () => {
    const r = parseConcept("# hello");
    expect(r.ok && r.frontmatter).toBe(null);
    expect(isConcept("index.md", { type: "X" })).toBe(false);
    expect(isConcept("a/log.md", { type: "X" })).toBe(false);
    expect(isConcept("a/b.md", { type: "Unknown Future Type" })).toBe(true);
    expect(isConcept("a/b.md", { title: "no type" })).toBe(false);
  });
  it("resolves relative and root-relative links and refuses escapes", () => {
    expect(resolveLink("playbooks/unit-price.md", "../tools/contracts.md")).toEqual({ path: "tools/contracts.md" });
    expect(resolveLink("playbooks/unit-price.md", "/evals/acceptance.md")).toEqual({ path: "evals/acceptance.md" });
    expect(resolveLink("a/b.md", "c%20d.md#frag")).toEqual({ path: "a/c d.md" });
    expect(resolveLink("a/b.md", "../../etc/passwd")).toEqual({ escapes: true });
    expect(resolveLink("a/b.md", "%2e%2e/%2e%2e/x")).toEqual({ escapes: true });
    expect(resolveLink("a/b.md", ".git/config")).toEqual({ escapes: true });
    expect(resolveLink("a/b.md", "https://example.com/x")).toEqual({ external: "https://example.com/x" });
    expect(markdownLinks("see [a](x.md) and ![img](y.png) and [[wiki]]")).toEqual(["x.md"]);
  });
});

describe("recipes", () => {
  it("loads curated recipes from the knowledge bundle", () => {
    const rs = curatedRecipes();
    expect(rs.map((r) => r.intent).sort()).toEqual(["cleanup", "filter", "readability", "table", "unit_price"]);
    expect(rs.find((r) => r.intent === "unit_price")!.steps.map((x) => x.tool)).toEqual(["find_repeated_groups", "compare_unit_prices"]);
  });
  it("selects by intent deterministically", () => {
    expect(selectRecipes("rank these by price per ounce", curatedRecipes())[0]!.intent).toBe("unit_price");
    expect(selectRecipes("remove the popups and ads", curatedRecipes())[0]!.intent).toBe("cleanup");
    expect(selectRecipes("hello there", curatedRecipes())).toEqual([]);
  });
  it("drops unknown tools and rejects non-recipe concepts", () => {
    const r = recipeFromMarkdown("x.md", "---\ntype: Transformation Recipe\ntitle: t\nx-wma-steps:\n  - tool: run_javascript\n    purpose: evil\n  - tool: hide_elements\n    purpose: ok\n---\n", "imported");
    expect(r.ok && r.recipe.steps.map((s) => s.tool)).toEqual(["hide_elements"]);
    expect(recipeFromMarkdown("x.md", "---\ntype: Note\n---\n", "imported").ok).toBe(false);
  });
});

describe("bundle export", () => {
  const run: ExportRun = {
    runId: "r1", at: "2026-12-03T20:00:00Z", instruction: "rank by unit price, email me at a@b.com", status: "verified", message: "ok", model: "parley:test", isMock: false,
    durationMs: 1200, toolCalls: 6, steps: [{ stepId: "s1", tool: "add_labels", summary: "added 3 label(s)", verified: true }],
    verifications: [{ tool: "add_labels", assertion: "labels_present", pass: true, expected: 3, actual: "all present" }],
    profile: { title: "Shop", url: "https://shop.example/x", hasMainContent: true, landmarks: 2, distractionCandidates: 1, groups: [{ signature: "div.card", itemCount: 3, coverage: { price: 1 } }], extractedFields: [{ name: "price", kind: "price", missing: 0, total: 3 }] },
    usedSteps: [{ tool: "calculate_unit_prices", args: { targetUnit: "oz" } }], recipeHintsUsed: [],
  };
  it("produces linked, parseable concepts with okf_version and no personal data", () => {
    const files = buildBundle({ pageUrl: "https://shop.example/x", pageTitle: "Shop", runs: [run], exportedAt: run.at });
    expect(files["index.md"]).toMatch(/okf_version: "0.3"/);
    const all = Object.values(files).join("\n");
    expect(all).not.toContain("a@b.com");
    for (const [p, t] of Object.entries(files)) {
      if (p === "index.md" || p === "log.md") continue;
      const c = parseConcept(t);
      expect(c.ok, p).toBe(true);
      if (c.ok) expect(isConcept(p, c.frontmatter)).toBe(true);
      for (const l of markdownLinks(c.ok ? c.body : "")) {
        const res = resolveLink(p, l);
        expect("path" in res && files[res.path], `${p} -> ${l}`).toBeTruthy();
      }
    }
    const result = parseConcept(files["results/r1.md"]!);
    expect(result.ok && (result.frontmatter!.verified as any[])[0].by).toMatch(/verifier/);
    const recipePath = Object.keys(files).find((p) => p.startsWith("recipes/"))!;
    const rec = recipeFromMarkdown(recipePath, files[recipePath]!, "exported");
    expect(rec.ok && rec.recipe.intent).toBe("unit_price");
  });
  it("does not mark failed runs as verified and makes no recipe", () => {
    const files = buildBundle({ pageUrl: "https://s.example/", pageTitle: "S", runs: [{ ...run, status: "failed" }], exportedAt: run.at });
    expect(files["results/r1.md"]).not.toMatch(/^verified:/m);
    expect(Object.keys(files).some((p) => p.startsWith("recipes/"))).toBe(false);
  });
  it("redacts", () => {
    expect(redactPersonal("call +1 (617) 555-1234, https://x.com/a?token=abc")).toBe("call [number], https://x.com/a");
  });
});
