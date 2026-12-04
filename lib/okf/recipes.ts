// Curated + imported transformation recipes (OKF concepts of type "Transformation Recipe").
// A recipe is declarative intent, never executable code and never permission.
import { parseConcept, type Frontmatter } from "./frontmatter";
import { CURATED_RECIPE_FILES } from "./recipes.generated";

export interface RecipeStep { tool: string; purpose: string }
export interface Recipe {
  path: string;
  title: string;
  description: string;
  tags: string[];
  intent: string | null;
  requires: string[];
  steps: RecipeStep[];
  origin: "curated" | "imported" | "exported";
  frontmatter: Frontmatter;
}

const KNOWN_TOOLS = new Set(["compare_unit_prices", "inspect_page", "find_elements", "inspect_element", "find_repeated_groups", "extract_records", "calculate_unit_prices", "hide_elements", "set_styles", "readability", "add_labels", "reorder_group", "filter_group", "render_table", "verify"]);
const s = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, max) : "");

export function recipeFromMarkdown(path: string, text: string, origin: Recipe["origin"]): { ok: true; recipe: Recipe } | { ok: false; error: string } {
  const p = parseConcept(text);
  if (!p.ok) return p;
  const fm = p.frontmatter;
  if (!fm || fm.type !== "Transformation Recipe") return { ok: false, error: "not an OKF concept of type 'Transformation Recipe'" };
  const rawSteps = Array.isArray(fm["x-wma-steps"]) ? (fm["x-wma-steps"] as unknown[]) : [];
  const steps: RecipeStep[] = [];
  for (const st of rawSteps.slice(0, 12)) {
    if (!st || typeof st !== "object") continue;
    const tool = s((st as Record<string, unknown>).tool, 40);
    if (!KNOWN_TOOLS.has(tool)) continue; // recipes cannot add tools; unknown steps are skipped
    steps.push({ tool, purpose: s((st as Record<string, unknown>).purpose, 200) });
  }
  const tags = Array.isArray(fm.tags) ? fm.tags.map((t) => s(t, 30)).filter(Boolean).slice(0, 12) : typeof fm.tags === "string" ? [s(fm.tags, 30)] : [];
  const requires = Array.isArray(fm["x-wma-requires"]) ? (fm["x-wma-requires"] as unknown[]).map((t) => s(t, 30)).filter(Boolean).slice(0, 8) : [];
  return {
    ok: true,
    recipe: { path, title: s(fm.title, 100) || path, description: s(fm.description, 300), tags, intent: s(fm["x-wma-intent"], 30) || null, requires, steps, origin, frontmatter: fm },
  };
}

let curated: Recipe[] | null = null;
export function curatedRecipes(): Recipe[] {
  if (curated) return curated;
  curated = [];
  for (const f of CURATED_RECIPE_FILES) {
    const r = recipeFromMarkdown(f.path, f.text, "curated");
    if (r.ok) curated.push(r.recipe);
  }
  return curated;
}

const INTENT_WORDS: Record<string, RegExp> = {
  unit_price: /unit price|per (oz|ounce|gram|g|lb|pound|ml|l|liter|unit|100)|best value|cheapest|value/i,
  cleanup: /hide|remove|ads?\b|distract|clutter|banner|popup|clean/i,
  table: /\btable\b|catalog|spreadsheet|columns?/i,
  filter: /only|filter|just show/i,
  readability: /font|read|spacing|bigger|larger|contrast/i,
};

/** Deterministic retrieval: intent keyword match + tag overlap. Returns top `k`. */
export function selectRecipes(instruction: string, pool: Recipe[], k = 2): Recipe[] {
  const words = new Set(instruction.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const scored = pool.map((r) => {
    let score = 0;
    if (r.intent && INTENT_WORDS[r.intent]?.test(instruction)) score += 5;
    score += r.tags.filter((t) => t.split(/[^a-z0-9]+/).some((x) => words.has(x))).length;
    if (r.origin !== "curated") score += 0.5; // the user's own exported/imported recipe wins ties
    return { r, score };
  });
  return scored.filter((x) => x.score >= 5).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.r);
}

export function recipeHint(r: Recipe): string {
  const steps = r.steps.map((st, i) => `${i + 1}. ${st.tool} — ${st.purpose}`).join("\n");
  return `Recipe "${r.title}" (${r.origin}${r.requires.length ? `; requires ${r.requires.join(", ")}` : ""}): ${r.description}\n${steps}`.slice(0, 1500);
}
