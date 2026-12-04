// Tool argument contracts. Every model tool call is validated here (shape only) before it runs.
import { z } from "zod";
import { TARGET_UNITS } from "./units";

export const Ref = z.string().regex(/^e_[a-z0-9]{1,12}_\d{1,7}$/, "must be an element ref like e_ab12cd_3 returned by a tool");
export const GroupRef = z.string().regex(/^g_[a-z0-9]{1,12}_\d{1,7}$/, "must be a group ref like g_ab12cd_1 returned by find_repeated_groups");
const Id = (p: string) => z.string().regex(new RegExp(`^${p}_[a-z0-9]{1,12}$`));
export const DatasetId = Id("ds");
export const CalcId = Id("calc");

export const Styles = z
  .record(z.string().regex(/^(--[a-zA-Z0-9_-]{1,60}|-?[a-z][a-z0-9-]{0,60})$/, "CSS property name in kebab-case"), z.string().max(2000))
  .refine((o) => Object.keys(o).length > 0 && Object.keys(o).length <= 60, "1-60 properties");

const LabelText = z.string().min(1).max(1000);
// Checked with refine (not a JSON-schema pattern) so the \p{L} class never reaches provider schema validators.
const LanguageName = z
  .string()
  .min(2)
  .max(30)
  .refine((s) => /^\p{L}[\p{L} -]*$/u.test(s), "letters, spaces and hyphens only, e.g. English");

const Field = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/),
  kind: z.enum(["title", "price", "quantity", "link", "code", "text", "number"]),
  hint: z.string().max(40).regex(/^[a-zA-Z0-9 ]*$/).optional(),
});

const Assertion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hidden"), ref: Ref }),
  z.object({ type: z.literal("visible"), ref: Ref }),
  z.object({ type: z.literal("style"), ref: Ref, property: z.string().max(60), equals: z.string().max(200) }),
  z.object({ type: z.literal("text_count"), ref: Ref.optional(), text: z.string().min(1).max(2000), regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), expected: z.number().int().min(-1).describe("exact count; -1 = at least one") }),
  z.object({ type: z.literal("removed"), ref: Ref }),
  z.object({ type: z.literal("labels_present"), calcId: CalcId }),
  z.object({ type: z.literal("sorted_by_unit_price"), groupRef: GroupRef, calcId: CalcId }),
  z.object({ type: z.literal("source_unchanged"), groupRef: GroupRef.optional(), refs: z.array(Ref).max(100).optional() }),
  z.object({ type: z.literal("table_rows"), tableRef: Ref, expected: z.number().int().min(0).max(300) }),
  z.object({ type: z.literal("protected_visible") }),
  z.object({ type: z.literal("motion_stopped"), ref: Ref.optional() }),
  z.object({ type: z.literal("text_not_clipped") }).describe("no main-content text newly cut off by an overflow-clipping container or the viewport edge since this run started"),
]);
export type AssertionT = z.infer<typeof Assertion>;

/** Dataset field: one named in extract_records, or a built-in (_text = item's visible text, _link = its main link). */
const FieldName = z.string().regex(/^(?:[a-z][a-z0-9_]{0,23}|_text|_link)$/);

const Where = z.object({
  field: FieldName,
  op: z.enum(["contains", "not_contains", "equals", "lt", "lte", "gt", "gte"]),
  value: z.union([z.string().max(60), z.number()]),
});
export type WhereT = z.infer<typeof Where>;

export const TOOL_SCHEMAS = {
  inspect_page: z.object({ limit: z.number().int().min(5).max(80).optional() }).strict(),
  find_elements: z
    .object({ query: z.string().max(120), role: z.string().max(30).regex(/^[a-z]*$/).optional(), within: Ref.optional(), limit: z.number().int().min(1).max(30).optional() })
    .strict(),
  inspect_element: z.object({ ref: Ref }).strict(),
  find_repeated_groups: z.object({ within: Ref.optional(), limit: z.number().int().min(1).max(10).optional() }).strict(),
  extract_records: z.object({ groupRef: GroupRef, fields: z.array(Field).min(1).max(10) }).strict(),
  calculate_unit_prices: z
    .object({
      datasetId: DatasetId,
      priceField: z.string().max(24).optional(),
      quantityField: z.string().max(24).optional(),
      targetUnit: z.enum(["auto", ...(Object.keys(TARGET_UNITS) as [string, ...string[]])]),
    })
    .strict(),
  compare_unit_prices: z
    .object({
      groupRef: GroupRef,
      targetUnit: z.enum(["auto", ...(Object.keys(TARGET_UNITS) as [string, ...string[]])]),
      sort: z.boolean().describe("reorder items best value first"),
      output: z.enum(["labels", "table"]).default("labels").describe("table = agent-built comparison table next to the list (use if the page re-renders)"),
    })
    .strict(),
  hide_elements: z.object({ refs: z.array(Ref).min(1).max(500), reason: z.string().max(300).optional() }).strict(),
  set_styles: z.object({ refs: z.array(Ref).min(1).max(500), styles: Styles, important: z.boolean().optional().describe("default true (uses !important)") }).strict(),
  readability: z
    .object({
      preset: z.enum(["dyslexia", "low_vision", "plain"]).optional().describe("default plain; the other arguments override the preset's values"),
      ref: Ref.optional().describe("element whose text to restyle; default the page's main content"),
      fontFamily: z.string().regex(/^[A-Za-z0-9 ,-]{1,120}$/, "comma-separated font names (letters, digits, spaces, hyphens)").optional(),
      fontSize: z.number().min(12).max(40).optional().describe("body text size in px"),
      lineHeight: z.number().min(1).max(3).optional().describe("unitless, e.g. 1.7"),
      letterSpacing: z.number().min(0).max(0.3).optional().describe("in em, e.g. 0.05"),
      wordSpacing: z.number().min(0).max(0.6).optional().describe("in em, e.g. 0.16"),
      maxLineLength: z.number().int().min(30).max(120).optional().describe("max characters per line of paragraphs (ch)"),
      colors: z.enum(["keep", "soft", "high_contrast", "dark"]).optional().describe("soft = dark text on cream, high_contrast = black on white, dark = light text on near-black"),
    })
    .strict(),
  replace_text: z
    .object({
      find: z.string().min(1).max(5000).describe("exact text as shown on the page (whitespace/quote/dash variants match), or a JS regex source if regex=true"),
      replace: z.string().max(20000).describe("replacement text; with regex=true, $1 etc. refer to groups"),
      ref: Ref.optional().describe("limit to this element; omit for the whole page"),
      regex: z.boolean().optional(),
      caseSensitive: z.boolean().optional().describe("default true"),
      maxReplacements: z.number().int().min(1).max(5000).optional().describe("default 500"),
    })
    .strict(),
  block_ads: z.object({ watch: z.boolean().optional().describe("keep blocking popups that appear later (default true)") }).strict(),
  convert_recipe_units: z
    .object({
      lines: z.array(z.string().min(1).max(300)).min(1).max(80).describe("ingredient and instruction lines copied EXACTLY as shown on the page (from read_text)"),
      to: z.enum(["metric", "us"]).describe("metric: dry ingredients in g, liquids in ml, °C. us: cups/tbsp/tsp, oz/lb, °F"),
      scale: z.number().min(0.1).max(20).optional().describe("multiply quantities, e.g. 2 to double the recipe"),
      ref: Ref.optional().describe("limit edits to this element (e.g. the ingredients list)"),
    })
    .strict(),
  translate_page: z
    .object({
      targetLanguage: LanguageName.describe("language to translate into, e.g. English"),
      ref: Ref.optional().describe("translate only this element; omit for the whole page"),
      sourceLanguage: LanguageName.optional().describe("optional; detected automatically"),
    })
    .strict(),
  set_text: z.object({ ref: Ref, text: z.string().max(50000) }).strict(),
  set_html: z.object({ ref: Ref, html: z.string().max(100000) }).strict(),
  insert_html: z.object({ anchorRef: Ref, position: z.enum(["before", "after", "prepend", "append"]), html: z.string().min(1).max(100000) }).strict(),
  add_summary: z
    .object({
      text: z.string().min(1).max(1500).describe('plain text grounded only in this page; one paragraph per line; lines starting with "- " become bullets'),
      heading: z.string().min(1).max(60).optional().describe('default "Summary"'),
      anchorRef: Ref.optional().describe("insert before this element; omit to place it at the start of the article body"),
    })
    .strict(),
  remove_elements: z.object({ refs: z.array(Ref).min(1).max(500) }).strict(),
  set_attributes: z
    .object({ ref: Ref, attributes: z.record(z.string().regex(/^[a-zA-Z_:][a-zA-Z0-9_:.-]{0,60}$/), z.string().max(20000).nullable()).describe("value null removes the attribute") })
    .strict(),
  add_css: z.object({ css: z.string().min(1).max(100000).describe("a stylesheet added to the page, e.g. 'a{color:#0645ad} h1{font-size:2rem}'") }).strict(),
  set_page_background: z.object({ color: z.string().min(1).max(100).describe("CSS color, e.g. 'red' or '#fdf6e3'") }).strict(),
  reduce_motion: z.object({ ref: Ref.optional().describe("limit to this element; omit for the whole page") }).strict(),
  read_text: z.object({ ref: Ref.optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(100).max(30000).optional() }).strict(),
  run_script: z
    .object({ code: z.string().min(1).max(50000).describe("JavaScript function body run in the page; may use await; `return` a JSON-serializable value") })
    .strict(),
  click: z.object({ ref: Ref }).strict(),
  type_text: z.object({ ref: Ref, text: z.string().max(5000), clear: z.boolean().optional().describe("default true"), pressEnter: z.boolean().optional() }).strict(),
  press_key: z.object({ key: z.string().min(1).max(40).describe("Playwright key name, e.g. Enter, Escape, PageDown, Control+A") }).strict(),
  scroll: z.object({ ref: Ref.optional(), y: z.number().int().optional().describe("absolute page Y in px when no ref") }).strict(),
  navigate: z.object({ url: z.string().min(1).max(4096) }).strict(),
  go_back: z.object({}).strict(),
  go_forward: z.object({}).strict(),
  reload: z.object({}).strict(),
  wait: z.object({ ms: z.number().int().min(50).max(10000) }).strict(),
  add_labels: z.union([
    z.object({ calcId: CalcId }).strict(),
    z.object({ items: z.array(z.object({ ref: Ref, text: LabelText })).min(1).max(100) }).strict(),
  ]),
  reorder_group: z.union([
    z.object({ groupRef: GroupRef, calcId: CalcId, direction: z.enum(["asc", "desc"]).default("asc") }).strict(),
    z.object({ groupRef: GroupRef, datasetId: DatasetId, sortBy: z.string().max(24), direction: z.enum(["asc", "desc"]), numeric: z.boolean().optional() }).strict(),
  ]),
  filter_group: z.union([
    z.object({ groupRef: GroupRef, visibleRefs: z.array(Ref).max(200) }).strict(),
    z.object({ groupRef: GroupRef, datasetId: DatasetId, where: Where }).strict(),
  ]),
  render_table: z
    .object({
      datasetId: DatasetId,
      columns: z.array(z.object({ field: z.string().max(24), label: z.string().min(1).max(40) })).min(1).max(8),
      anchorRef: Ref,
      position: z.enum(["before", "after"]).default("before"),
      caption: z.string().max(120),
      sortBy: z.object({ field: z.string().max(24), direction: z.enum(["asc", "desc"]), numeric: z.boolean().optional() }).optional(),
      where: Where.optional(),
      calcId: CalcId.optional().describe("adds a computed unit-price column and sorts by it"),
      hideOriginal: z.boolean().optional().describe("hide the original repeated group after the table is built (reversible)"),
    })
    .strict(),
  convert_units: z
    .object({
      ref: Ref.optional().describe("limit to this element; omit for the whole page"),
      targetCurrency: z.string().regex(/^[A-Za-z]{3}$/, "ISO 4217 code like USD").optional().describe("show prices in this currency (ISO code, e.g. USD)"),
      sourceCurrency: z.string().regex(/^[A-Za-z]{3}$/, "ISO 4217 code like SEK").optional().describe("currency of the page's prices; only needed when the tool reports an ambiguous symbol (kr, $, ¥)"),
      system: z.enum(["imperial", "metric"]).optional().describe("imperial = US customary units (in, ft, mi, oz, lb, tsp, tbsp, cups, qt, gal, °F)"),
      kinds: z.array(z.enum(["currency", "length", "mass", "volume", "temperature"])).min(1).max(5).optional().describe("default: currency if targetCurrency is given, every measurement kind if system is given"),
    })
    .strict(),
  verify: z.object({ assertions: z.array(Assertion).min(1).max(20) }).strict(),
  undo_last_step: z.object({ reason: z.string().max(200) }).strict(),
  finish: z
    .object({
      outcome: z.enum(["done", "needs_clarification", "cannot_do"]),
      summary: z.string().max(4000),
      question: z.string().max(300).optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;
export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as ToolName[];
export const MUTATING: ReadonlySet<ToolName> = new Set([
  "compare_unit_prices", "hide_elements", "set_styles", "readability", "add_labels", "reorder_group", "filter_group", "render_table", "convert_units",
  "replace_text", "translate_page", "convert_recipe_units", "block_ads", "set_text", "set_html", "insert_html", "add_summary", "remove_elements", "set_attributes", "add_css", "set_page_background", "reduce_motion", "run_script",
  "click", "type_text", "press_key", "navigate", "go_back", "go_forward", "reload",
]);
/** Tools whose effects the undo journal cannot reverse. */
export const UNJOURNALED: ReadonlySet<ToolName> = new Set(["run_script", "click", "type_text", "press_key", "navigate", "go_back", "go_forward", "reload"]);

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  inspect_page: "Summarize the live page: title, main content, landmarks, headings, distraction candidates (fixed/sticky/ads/popups), top repeated groups. Already run once at the start of each request; call again after navigation or re-rendering.",
  find_elements: "Search visible elements by text or attribute/class tokens (e.g. 'newsletter', 'sponsored'). Returns refs with evidence; `landmark` notes if an element is/contains main content, navigation, forms or the h1.",
  inspect_element: "Details for one ref: safe attributes, allowlisted computed style, children, ancestors, contrast.",
  find_repeated_groups: "Find repeated sibling structures (product cards, list rows, course entries). Returns groupRef, itemRefs, field coverage and samples.",
  extract_records: "Extract typed fields from every item of a group into a server-side dataset. kinds: title, price, quantity, link, code, text/number (with hint = the page's label for the value, e.g. 'units', 'credits', 'meets', 'tag'). Missing values stay null; check missingByField before using a field. Every dataset also has built-in fields _text (the item's visible text, for keyword filters) and _link (its main link, added to tables automatically).",
  calculate_unit_prices: "Deterministically compute unit prices from a dataset (price/quantity fields). Incompatible units, ranges, missing and ambiguous values are reported unrankable, never guessed.",
  compare_unit_prices:
    "One-shot unit-price comparison for a product group: extracts title/price/quantity/link, computes unit prices deterministically, adds computed labels (or a comparison table) and optionally sorts best value first — all verified. Preferred over calling the individual steps.",
  hide_elements: "Hide elements with display:none (reversible).",
  set_styles: "Set any inline CSS properties on elements (kebab-case names, any valid values). Reversible. Rolled back if it newly cuts off main-content text.",
  readability:
    "Make text easier to read without touching the layout (use for dyslexia, low vision, 'easier to read', 'bigger text', 'shorter lines'). Adds one reversible stylesheet that restyles only text blocks (p, li, dd, blockquote, figcaption, table cells, headings) inside ref (default: main content), not ref itself; line length is limited on the paragraphs themselves. Presets: dyslexia = Verdana-style sans-serif, 20px, line-height 1.7, letter/word spacing, ~65-character lines, left-aligned, dark text on cream; low_vision = 24px, black on white; plain = 18px sans-serif. Explicit arguments override the preset. Verified: styles applied, contrast, and no text newly cut off (widgets that cannot fit bigger text are left unchanged and reported).",
  add_labels: "Add visible agent-marked badge labels to elements. Use {calcId} for computed unit prices.",
  block_ads: "Remove ads and popups in one call: hides known ad-network slots (Google/DFP, Taboola, Outbrain...), ad-sized iframes, modal dialogs, newsletter/cookie/signup popups with close buttons, full-screen overlays and backdrops; re-enables page scrolling; and keeps blocking popups that appear later. Never hides main content, header or navigation. Reversible with one undo. ALWAYS use this for requests to remove ads, popups, banners or overlays.",
  convert_recipe_units: "Convert recipe measurements deterministically (and optionally scale). Knows ingredient densities: dry ingredients (flour, sugar, baking soda, salt, butter...) become grams in metric and cups/spoons in US; liquids become ml or cups; oven temperatures become °C/°F. Converts EVERY measure in a line (method sentences too) and, when scaling, also scales counted items like '2 large eggs'. Keeps the original measure in parentheses. Only yield lines ('Makes 12', 'Serves 4') need replace_text. Pass the lines exactly as on the page; it edits them in place (reversible) and reports each conversion. ALWAYS use this for recipe unit conversion or scaling instead of computing numbers yourself.",
  replace_text: "Edit existing page text in place: find text (literal, or regex=true) and replace it, across the whole page or within ref. Works across inline tags (links, bold). Use this for rewording, translating, correcting or changing any text, numbers or prices. Reversible.",
  translate_page:
    "Translate all visible text of the page (or of ref) into targetLanguage in ONE call: collects text segments, translates them in batches with the model, keeps numbers/prices/links unchanged, writes them in place and verifies. Reports translated/skipped counts. Reversible.",
  set_text: "Replace ALL content of an element with plain text (drops its child elements). Reversible.",
  set_html: "Replace the inner HTML of an element (rewrite a section, restructure content). Scripts inside are not executed. Reversible.",
  insert_html: "Insert new HTML before/after/inside (prepend/append) an anchor element: new paragraphs, banners, images, lists. Returns refs of inserted elements. Reversible. For summaries use add_summary.",
  add_summary:
    "Add a summary / TL;DR / key-points box at the top of the article body. text = plain text you wrote from the page's own content (read_text first); one paragraph per line, lines starting with '- ' become bullets. Placed in normal page flow (never beside the title), layout-checked, marked as generated, verified and undoable. anchorRef optional (inserted before it).",
  remove_elements: "Delete elements from the DOM entirely (unlike hide). Reversible.",
  set_attributes: "Set or remove attributes (href, src, alt, class, id, title, contenteditable, aria-*, data-*...). null removes. Reversible.",
  set_page_background: "Change the background color of the whole page: recolors html, body AND the full-width layers sites paint over body (main wrappers, footers), which body-only CSS misses. ALWAYS use this for 'change the background' requests. Reversible.",
  add_css: "Add a page-wide stylesheet (selectors, :hover, @media, dark mode, fonts, layout). Best for sweeping visual changes. Reversible. Rolled back if it newly cuts off main-content text.",
  reduce_motion:
    "Stop motion for photosensitive/vestibular users: freezes CSS and script animations, pauses videos (and keeps them paused), shows animated GIF/WebP images as a still frame (content stays visible), pauses SVG animations and marquees, and keeps freezing content the page adds later. Then checks the DOM and compares screenshots; returns what still moves (iframes, script-drawn canvases, CSS background GIFs) instead of rolling back. Reversible.",
  read_text: "Read the page's (or an element's) visible text in chunks. Use it to see the actual wording before editing, summarizing or translating.",
  run_script: "Run arbitrary JavaScript in the page (function body; can use await; return a JSON value). Escape hatch for anything other tools cannot do. NOT undoable by the journal — prefer other tools when they suffice.",
  click: "Click an element (links, buttons, tabs, toggles) like a user. May navigate; refs from the old page become stale. Not undoable.",
  type_text: "Type into an input/textarea/contenteditable (clears first by default; pressEnter to submit). Not undoable.",
  press_key: "Press a keyboard key or chord on the page.",
  scroll: "Scroll to an element or a page Y position (also triggers lazy-loaded content).",
  navigate: "Open another URL in this tab (any public http/https site). Earlier edits are discarded with the old page.",
  go_back: "Browser Back.",
  go_forward: "Browser Forward.",
  reload: "Reload the page (discards edits).",
  wait: "Wait for the page (animations, lazy loading, client rendering).",
  reorder_group: "Reorder the actual items of a group (keeps original nodes). Use calcId to sort by unit price (unrankable items go last) or datasetId+sortBy for a field. Refused if the sort field could not be read for most items: re-extract it first.",
  filter_group: "Show only matching items of a group, hiding others reversibly. Use datasetId+where for data-driven filters; for a word that appears on the items (e.g. a 'vegetarian' tag) use where {field:'_text', op:'contains'}.",
  render_table: "Insert an agent-generated table built from a dataset (safe text + validated links) before/after an anchor. Optional sort, filter and unit-price column. Item links are carried over automatically. Refused if a column is unknown for every row or the sort field is unread for most rows: re-extract with a better hint, or leave the column out and say so.",
  convert_units:
    "Convert prices to another currency and/or measurements (length, weight, volume, temperature; sizes like 80x28x202 cm; ranges) to imperial (US) or metric units. Code finds and parses every value (any locale format), converts with exact unit factors and the bundled, dated ECB euro reference rates (no rate is ever chosen by you), and adds a marked '≈ …' label next to each original, which stays unchanged. Verified and undoable. Reports skipped values (ambiguous, unsupported, already in the target units).",
  verify: "Independently re-check the live DOM: hidden/visible, removed, style, text_count, labels_present, sorted_by_unit_price, source_unchanged, table_rows, protected_visible, text_not_clipped, motion_stopped (DOM counts + screenshots).",
  undo_last_step: "Revert the most recent change made in this run (use when a result is wrong).",
  finish: "End the run. outcome=done after the change is made; needs_clarification to ask ONE question; cannot_do only if it is technically impossible.",
};
