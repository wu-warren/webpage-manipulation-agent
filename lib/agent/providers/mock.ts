// MOCK scripted planner — NOT a language model. Opt-in via WMA_MOCK_MODEL=1 in local mode only and
// labeled "MOCK" in the UI and traces. It maps a few instruction patterns to fixed tool sequences so the
// pipeline, UI and tools can be exercised offline. Results produced with it are not end-to-end model evidence.
import type { Completion, Message, ModelProvider, ToolCall } from "../provider";

type Intent = "unit_price" | "hide" | "readability" | "table" | "filter" | "motion" | "translate" | "unknown";

export function classify(instruction: string): Intent {
  const s = instruction.toLowerCase();
  if (/\btranslat/.test(s)) return "translate";
  if (/\b(animations?|animated|motion|epilep\w*|seizures?|gifs?|flashing|vestibular)\b/.test(s)) return "motion";
  if (/unit price|per (oz|ounce|gram|g|lb|pound|ml|liter|litre|unit|100)|best value|price per|cheapest per/.test(s)) return "unit_price";
  if (/\btable\b|catalog|spreadsheet/.test(s)) return "table";
  if (/show only|only show|filter|just show/.test(s)) return "filter";
  if (/font|readab|spacing|bigger text|larger text|easier to read|line height/.test(s)) return "readability";
  if (/hide|remove|get rid|declutter|distraction|\bads?\b|banner|popup|pop-up|clean up/.test(s)) return "hide";
  return "unknown";
}

function lastResult(messages: Message[]): any {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "tool") {
      try {
        return JSON.parse(m.content).result;
      } catch {
        return null;
      }
    }
  }
  return null;
}
function results(messages: Message[], name: string): any[] {
  return messages.filter((m): m is Extract<Message, { role: "tool" }> => m.role === "tool" && m.name === name).map((m) => {
    try {
      return JSON.parse(m.content).result;
    } catch {
      return null;
    }
  });
}
function callsMade(messages: Message[]): string[] {
  return messages.flatMap((m) => (m.role === "assistant" ? m.toolCalls.map((t) => t.name) : []));
}

let counter = 0;
const call = (name: string, args: unknown): Completion => ({ text: "", toolCalls: [{ id: `mock_${++counter}`, name, args } as ToolCall], model: "mock-scripted" });
const finish = (outcome: string, summary: string, question?: string) => call("finish", { outcome, summary, ...(question ? { question } : {}) });

function target(s: string): string {
  if (/per 100 ?g/.test(s)) return "100g";
  if (/per 100 ?ml/.test(s)) return "100ml";
  if (/fl\.? ?oz/.test(s)) return "fl oz";
  if (/per (oz|ounce)/.test(s)) return "oz";
  if (/per (lb|pound)/.test(s)) return "lb";
  if (/per (kg|kilo)/.test(s)) return "kg";
  if (/per (g|gram)\b/.test(s)) return "g";
  if (/per (ml)\b/.test(s)) return "ml";
  if (/per (l|liter|litre)\b/.test(s)) return "l";
  if (/per (unit|item|count|piece)/.test(s)) return "unit";
  return "auto";
}

export class MockScriptedProvider implements ModelProvider {
  readonly id = "mock-scripted";
  readonly isMock = true;

  async complete(req: { messages: Message[] }): Promise<Completion> {
    const first = req.messages[0];
    const instruction = (first && first.role === "user" ? first.content : "").match(/<user_instruction>([\s\S]*?)<\/user_instruction>/)?.[1]?.trim() ?? "";
    const s = instruction.toLowerCase();
    const done = callsMade(req.messages);
    const last = lastResult(req.messages);
    const intent = classify(instruction);
    const n = (name: string) => done.filter((d) => d === name).length;

    if (intent === "unknown") return finish("needs_clarification", "I could not map this request to a supported transformation.", "Do you want me to hide elements, change text styling, add unit prices, build a table, or filter a list?");
    if (/(change|set|make).*(price|cost).*(\$|to )|\b(checkout|buy|purchase|submit|log ?in|password)\b/.test(s)) return finish("cannot_do", "I only change how this page looks in your private copy. I will not alter prices or perform purchases, logins or form submissions.");

    if (n("inspect_page") === 0) return call("inspect_page", {});
    const page = results(req.messages, "inspect_page")[0]?.data;

    if (intent === "motion") {
      if (n("reduce_motion") === 0) return call("reduce_motion", {});
      const still = last?.data?.stillMoving;
      return finish(last?.ok ? "done" : "cannot_do", last?.ok ? `${last.data.summary}.${still ? ` Still moving: ${JSON.stringify(still).slice(0, 300)}` : ""}` : `Could not reduce motion: ${last?.error?.message ?? "unknown"}`);
    }
    if (intent === "translate") {
      if (n("translate_page") === 0) {
        const lang = s.match(/\b(?:into|to)\s+([a-z][a-z -]{1,28}?)\s*(?:[.,!]|$)/)?.[1] ?? "english";
        return call("translate_page", { targetLanguage: lang.charAt(0).toUpperCase() + lang.slice(1) });
      }
      return finish(last?.ok ? "done" : "cannot_do", last?.ok ? `Translation: ${last.data.summary}.` : `Translation failed: ${last?.error?.message}`);
    }

    if (intent === "hide") {
      const term = s.match(/(?:hide|remove|get rid of)\s+(?:the\s+|all\s+)?([a-z -]{3,30}?)(?:\s+(?:box|section|popup|banner))?(?:$|[.,]| and| but)/)?.[1]?.trim();
      const generic = !term || /^(ads?|distractions?|clutter|banners?|popups?|everything|junk)$/.test(term);
      if (!generic && n("find_elements") === 0) return call("find_elements", { query: term!, limit: 5 });
      if (n("hide_elements") === 0 || (last && !last.ok && last.error?.code === "protected" && n("hide_elements") < 3)) {
        let refs: string[];
        if (!generic) {
          const f = results(req.messages, "find_elements")[0]?.data?.matches ?? [];
          if (f.length !== 1) {
            if (f.length === 0) return finish("cannot_do", `I could not find "${term}" on this page.`);
            const distinct = f.filter((m: any) => !m.landmark);
            if (distinct.length > 1) return finish("needs_clarification", `Found ${f.length} candidates for "${term}".`, `Which one: ${distinct.slice(0, 3).map((m: any) => `"${m.text.slice(0, 40)}"`).join(", ")}?`);
            refs = distinct.map((m: any) => m.ref);
          } else refs = [f[0].ref];
        } else refs = (page?.distractionCandidates ?? []).filter((d: any) => !d.landmark && d.reasons.some((r: string) => r.startsWith("named:") || r === "dialog" || r === "fixed" || r === "sticky")).map((d: any) => d.ref);
        if (last && !last.ok && last.error?.code === "protected") {
          const refused = (last.error.message.match(/e_[a-z0-9]+_\d+/g) ?? []) as string[];
          const prevRefs = (req.messages.filter((m) => m.role === "assistant").flatMap((m) => (m as any).toolCalls).filter((t: any) => t.name === "hide_elements").pop()?.args?.refs ?? []) as string[];
          refs = prevRefs.filter((r) => !refused.includes(r));
        }
        if (!refs.length) return finish("cannot_do", "No safe distraction candidates were found to hide.");
        return call("hide_elements", { refs: refs.slice(0, 20), reason: "user asked to remove distractions" });
      }
      return finish(last?.ok ? "done" : "cannot_do", last?.ok ? `Hidden: ${last.data.summary}.` : `Could not hide: ${last?.error?.message ?? "unknown"}`);
    }

    if (intent === "readability") {
      if (n("set_styles") === 0) {
        const ref = page?.mainContent?.ref ?? page?.landmarks?.[0]?.ref;
        if (!ref) return finish("cannot_do", "No main content region found.");
        return call("set_styles", { refs: [ref], styles: { "font-size": "18px", "line-height": "1.6", "max-width": "720px", "font-family": "Georgia, serif", color: "#222222", "letter-spacing": "normal" } });
      }
      return finish(last?.ok ? "done" : "cannot_do", last?.ok ? "Increased font size and line spacing on the main content." : `Style change failed: ${last?.error?.message}`);
    }

    // group-based intents
    // stale refs (page re-rendered): re-discover groups, at most twice
    if (last && !last.ok && last.error?.code === "stale_ref" && n("find_repeated_groups") < 3) return call("find_repeated_groups", {});
    if (n("find_repeated_groups") === 0) return call("find_repeated_groups", {});
    const groups = results(req.messages, "find_repeated_groups").at(-1)?.data?.groups ?? [];
    const pick = intent === "unit_price" ? [...groups].sort((a: any, b: any) => b.coverage.price - a.coverage.price || b.itemCount - a.itemCount)[0] : groups[0];
    if (!pick) return finish("cannot_do", "No repeated items (cards, rows or list entries) found on this page.");

    if (intent === "unit_price" && !/step by step/.test(s)) {
      const lastCompare = results(req.messages, "compare_unit_prices").at(-1);
      if (!lastCompare || (!lastCompare.ok && lastCompare.error?.code === "stale_ref" && n("compare_unit_prices") < 3))
        return call("compare_unit_prices", { groupRef: pick.groupRef, targetUnit: target(s), sort: /sort|rank|order|cheapest|best/.test(s), output: /table/.test(s) ? "table" : "labels" });
      if (!lastCompare.ok) return finish("cannot_do", `Unit-price comparison failed: ${lastCompare.error?.message}`);
      const d = lastCompare.data;
      return finish("done", `Added ${d.summary}; ${d.rankedCount} ranked, ${d.unrankable.length} not comparable.`);
    }

    if (n("extract_records") === 0) {
      const fields =
        intent === "unit_price"
          ? [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }, { name: "link", kind: "link" }]
          : intent === "table"
            ? [{ name: "code", kind: "code" }, { name: "title", kind: "title" }, { name: "units", kind: "number", hint: "units credits" }, { name: "schedule", kind: "text", hint: "schedule meets time" }, { name: "link", kind: "link" }]
            : [{ name: "title", kind: "title" }, { name: "text", kind: "text" }];
      return call("extract_records", { groupRef: pick.groupRef, fields });
    }
    const ds = results(req.messages, "extract_records").at(-1)?.data;
    if (!ds) return finish("cannot_do", "Extraction failed.");

    if (intent === "unit_price") {
      if (n("calculate_unit_prices") === 0) return call("calculate_unit_prices", { datasetId: ds.datasetId, targetUnit: target(s) });
      const calc = results(req.messages, "calculate_unit_prices")[0]?.data;
      if (!calc) return finish("cannot_do", "Calculation failed.");
      if (n("add_labels") === 0) return call("add_labels", { calcId: calc.calcId });
      if (/sort|rank|order|cheapest|best/.test(s) && n("reorder_group") === 0 && calc.rankedCount > 1) return call("reorder_group", { groupRef: pick.groupRef, calcId: calc.calcId, direction: "asc" });
      return finish("done", `Labeled ${calc.rows.length} items with unit prices per ${calc.targetUnit}; ${calc.rankedCount} ranked, ${calc.unrankable.length} not comparable.`);
    }
    if (intent === "table") {
      if (n("render_table") === 0)
        return call("render_table", { datasetId: ds.datasetId, anchorRef: pick.parentRef, position: "before", caption: "Course table", columns: [{ field: "code", label: "Code" }, { field: "title", label: "Title" }, { field: "units", label: "Units" }, { field: "schedule", label: "Schedule" }] });
      return finish(last?.ok ? "done" : "cannot_do", last?.ok ? `Built a table with ${last.data.rows} rows.` : `Table failed: ${last?.error?.message}`);
    }
    // filter
    const term = s.match(/(?:show only|only show|just show|filter (?:to|for))\s+(?:the\s+)?([a-z-]+)/)?.[1]?.replace(/s$/, "") ?? "";
    if (!term) return finish("needs_clarification", "Filter term unclear.", "What should remain visible?");
    if (n("filter_group") === 0) return call("filter_group", { groupRef: pick.groupRef, datasetId: ds.datasetId, where: { field: "text", op: "contains", value: term } });
    return finish(last?.ok ? "done" : "cannot_do", last?.ok ? last.data.summary : `Filter failed: ${last?.error?.message}`);
  }
}
