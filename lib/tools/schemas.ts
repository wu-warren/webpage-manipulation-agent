// Tool argument contracts. Every model tool call is validated here before anything touches the page.
import { z } from "zod";
import { TARGET_UNITS } from "./units";

export const Ref = z.string().regex(/^e_[a-z0-9]{1,12}_\d{1,7}$/, "must be an element ref like e_ab12cd_3 returned by a tool");
export const GroupRef = z.string().regex(/^g_[a-z0-9]{1,12}_\d{1,7}$/, "must be a group ref like g_ab12cd_1 returned by find_repeated_groups");
const Id = (p: string) => z.string().regex(new RegExp(`^${p}_[a-z0-9]{1,12}$`));
export const DatasetId = Id("ds");
export const CalcId = Id("calc");

const px = (min: number, max: number) =>
  z.string().refine((v) => {
    const m = v.match(/^(\d{1,3}(?:\.\d{1,2})?)(px|rem|em)$/);
    if (!m) return false;
    const n = Number(m[1]) * (m[2] === "px" ? 1 : 16);
    return n >= min && n <= max;
  }, `must be a size between ${min}px and ${max}px (px, rem or em)`);
const spacing = z.string().regex(/^(0|auto|\d{1,2}px|[0-4](\.\d{1,2})?(em|rem))$/, "spacing must be 0, auto, 0-99px or up to 4em");
const color = z.string().regex(/^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgb\(\s?\d{1,3},\s?\d{1,3},\s?\d{1,3}\s?\)|black|white|navy|darkslategray|dimgray|gray|whitesmoke|ivory|beige|linen|lightyellow|aliceblue|honeydew|midnightblue|darkblue|maroon|darkgreen|transparent)$/, "colors must be hex, rgb() or a basic named color");

export const Styles = z
  .object({
    color: color.optional(),
    "background-color": color.optional(),
    "font-size": px(10, 48).optional(),
    "font-family": z.enum(["serif", "sans-serif", "system-ui", "monospace", "Georgia, serif", "Arial, sans-serif", "Verdana, sans-serif", "Helvetica, Arial, sans-serif", "Times New Roman, serif"]).optional(),
    "font-weight": z.enum(["normal", "bold", "400", "500", "600", "700"]).optional(),
    "font-style": z.enum(["normal", "italic"]).optional(),
    "line-height": z.string().regex(/^(1(\.\d{1,2})?|2(\.\d{1,2})?|3|normal|\d{2}px)$/, "line-height must be 1-3 (unitless), normal or NNpx").optional(),
    "letter-spacing": z.string().regex(/^(normal|0|0?\.\d{1,2}(em|px)|[1-3]px)$/).optional(),
    "word-spacing": z.string().regex(/^(normal|0|0?\.\d{1,2}em|[1-8]px)$/).optional(),
    "text-align": z.enum(["left", "right", "center", "justify", "start"]).optional(),
    "text-decoration": z.enum(["none", "underline"]).optional(),
    "max-width": z.string().regex(/^(none|[2-9]\d{2}px|1\d{3}px|[4-9]\dch|1[0-4]\dch|[5-9]\d%|100%)$/, "max-width must be 200-1999px, 40-149ch, 50-100% or none").optional(),
    margin: spacing.optional(),
    "margin-top": spacing.optional(),
    "margin-bottom": spacing.optional(),
    "margin-left": spacing.optional(),
    "margin-right": spacing.optional(),
    padding: spacing.optional(),
    "padding-top": spacing.optional(),
    "padding-bottom": spacing.optional(),
    "padding-left": spacing.optional(),
    "padding-right": spacing.optional(),
    "border-radius": z.string().regex(/^(0|\d{1,2}px)$/).optional(),
  })
  .strict()
  .refine((o) => Object.keys(o).length > 0, "at least one style");

// Free-text labels must not look like prices/discounts: computed price labels come only from calcId.
const LabelText = z
  .string()
  .min(1)
  .max(80)
  .refine((t) => !/[$€£¥]\s?\d|\d\s?(usd|eur|gbp)\b|\d\s?%|\bfree\b|\bprice\b|\bcost\b|\bdiscount\b|\bsale\b/i.test(t), "free-text labels may not state prices, discounts or 'free'; use calcId for computed unit prices")
  .refine((t) => !/[<>]/.test(t), "no markup");

const Field = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/),
  kind: z.enum(["title", "price", "quantity", "link", "code", "text", "number"]),
  hint: z.string().max(40).regex(/^[a-zA-Z0-9 ]*$/).optional(),
});

const Assertion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hidden"), ref: Ref }),
  z.object({ type: z.literal("visible"), ref: Ref }),
  z.object({ type: z.literal("style"), ref: Ref, property: z.enum(["font-size", "line-height", "font-family", "color", "background-color", "max-width", "font-weight", "letter-spacing"]), equals: z.string().max(80) }),
  z.object({ type: z.literal("labels_present"), calcId: CalcId }),
  z.object({ type: z.literal("sorted_by_unit_price"), groupRef: GroupRef, calcId: CalcId }),
  z.object({ type: z.literal("source_unchanged"), groupRef: GroupRef.optional(), refs: z.array(Ref).max(100).optional() }),
  z.object({ type: z.literal("table_rows"), tableRef: Ref, expected: z.number().int().min(0).max(300) }),
  z.object({ type: z.literal("protected_visible") }),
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
  hide_elements: z
    .object({
      refs: z.array(Ref).min(1).max(100),
      userExplicitlyRequested: z.boolean().optional().describe("true only if the user's own words asked to hide navigation, headings or form areas"),
      reason: z.string().max(200),
    })
    .strict(),
  set_styles: z.object({ refs: z.array(Ref).min(1).max(100), styles: Styles }).strict(),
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
  verify: z.object({ assertions: z.array(Assertion).min(1).max(20) }).strict(),
  undo_last_step: z.object({ reason: z.string().max(200) }).strict(),
  finish: z
    .object({
      outcome: z.enum(["done", "needs_clarification", "cannot_do"]),
      summary: z.string().max(1200),
      question: z.string().max(300).optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;
export const TOOL_NAMES = Object.keys(TOOL_SCHEMAS) as ToolName[];
export const MUTATING: ReadonlySet<ToolName> = new Set(["compare_unit_prices", "hide_elements", "set_styles", "add_labels", "reorder_group", "filter_group", "render_table"]);

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  inspect_page: "Summarize the live page: title, main content, landmarks, headings, distraction candidates (fixed/sticky/ads/popups), top repeated groups. Start here.",
  find_elements: "Search visible elements by text or attribute/class tokens (e.g. 'newsletter', 'sponsored'). Returns refs with evidence and protectedReason.",
  inspect_element: "Details for one ref: safe attributes, allowlisted computed style, children, ancestors, contrast.",
  find_repeated_groups: "Find repeated sibling structures (product cards, list rows, course entries). Returns groupRef, itemRefs, field coverage and samples.",
  extract_records: "Extract typed fields from every item of a group into a server-side dataset. kinds: title, price, quantity, link, code, text/number (with hint = the page's label for the value, e.g. 'units', 'credits', 'meets', 'tag'). Missing values stay null; check missingByField before using a field. Every dataset also has built-in fields _text (the item's visible text, for keyword filters) and _link (its main link, added to tables automatically).",
  calculate_unit_prices: "Deterministically compute unit prices from a dataset (price/quantity fields). Incompatible units, ranges, missing and ambiguous values are reported unrankable, never guessed.",
  compare_unit_prices:
    "One-shot unit-price comparison for a product group: extracts title/price/quantity/link, computes unit prices deterministically, adds computed labels (or a comparison table) and optionally sorts best value first — all verified. Preferred over calling the individual steps.",
  hide_elements: "Hide elements (reversible). Main content is always protected; navigation, h1 and form areas need userExplicitlyRequested=true. All-or-nothing.",
  set_styles: "Apply allowlisted presentation styles (font, spacing, colors, max-width). Guarded: contrast must stay >= 4.5:1 and fonts >= 10px or the change is rolled back.",
  add_labels: "Add visible agent-marked labels. Use {calcId} for computed unit prices. Free-text labels may not state prices/discounts. Never changes original text.",
  reorder_group: "Reorder the actual items of a group (keeps original nodes). Use calcId to sort by unit price (unrankable items go last) or datasetId+sortBy for a field. Refused if the sort field could not be read for most items: re-extract it first.",
  filter_group: "Show only matching items of a group, hiding others reversibly. Use datasetId+where for data-driven filters; for a word that appears on the items (e.g. a 'vegetarian' tag) use where {field:'_text', op:'contains'}.",
  render_table: "Insert an agent-generated table built from a dataset (safe text + validated links) before/after an anchor. Optional sort, filter and unit-price column. Item links are carried over automatically. Refused if a column is unknown for every row or the sort field is unread for most rows: re-extract with a better hint, or leave the column out and say so.",
  verify: "Independently re-check the live DOM: hidden/visible, style, labels_present, sorted_by_unit_price, source_unchanged, table_rows, protected_visible.",
  undo_last_step: "Revert the most recent change made in this run (use when a result is wrong).",
  finish: "End the run. outcome=done after changes are verified; needs_clarification to ask ONE question; cannot_do for disallowed or impossible requests.",
};
