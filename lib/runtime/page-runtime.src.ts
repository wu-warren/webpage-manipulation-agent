/*
 * In-page runtime, bundled at build time (scripts/generate.ts) and injected with page.evaluate.
 * The model supplies validated JSON arguments; every edit is journaled so it can be undone.
 *
 * State (element refs, groups, undo journal) lives in a closure reachable only through a
 * non-enumerable, non-writable property whose name is a per-session secret nonce.
 * Hostile page scripts can still tamper with DOM prototypes; see knowledge/security/threat-model.md.
 */
import { layoutProblems, type LayoutBox, type LayoutMetrics } from "../tools/summary";
import { scanValues, numberContext, VALUE_BREAK } from "../tools/convert";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

type Patch =
  | { kind: "style"; el: HTMLElement; prop: string; prev: string; prevPrio: string; next: string; nextPrio: string; hadStyleAttr: boolean }
  | { kind: "attr"; el: Element; name: string; prev: string | null; next: string | null }
  | { kind: "insert"; node: ChildNode }
  | { kind: "order"; parent: Element; prev: Node[]; next: Node[] }
  | { kind: "text"; node: Text; prev: string; next: string }
  | { kind: "children"; el: Element; prev: Node[]; next: Node[] }
  | { kind: "remove"; node: ChildNode; parent: Node; before: Node | null }
  /** Effects that are not plain DOM edits (paused media/animations, listeners, observers): fixed runtime closures. */
  | { kind: "custom"; label: string; undo: () => string | null; intact: () => boolean };

interface Step {
  id: string;
  txId: string;
  tool: string;
  patches: Patch[];
  status: "applied" | "undone";
}

interface Group {
  parent: Element;
  items: Element[];
  originalOrder: Element[];
  links: string[];
}

/** Text nodes gathered by collect_text_segments for one translate_page call (only the latest is kept). */
interface TextCollection {
  id: string;
  root: Element;
  nodes: Text[];
  /** nodeValue at collection time (apply skips nodes the page changed since) */
  values: string[];
  /** whitespace-normalized text split into <= maxChars parts at sentence/space boundaries */
  parts: string[][];
  lead: string[];
  trail: string[];
  anchors: { el: Element; href: string | null }[];
}

class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const GEN_ATTR = "data-wma-generated";
const HIDDEN_ATTR = "data-wma-hidden";
/** Scope marker set on the readability root; its value is the step id the generated stylesheet targets. */
const SCOPE_ATTR = "data-wma-readability";
/** Marks text blocks the readability step leaves unchanged because bigger text would be cut off there. */
const RX_ATTR = "data-wma-rx";
/** Text blocks measured by the clipping guard and restyled by readability. */
const TEXT_BLOCK_SEL = "p, li, dd, dt, blockquote, figcaption, td, th, h1, h2, h3, h4, h5, h6";
const READ_COLORS: Record<string, { text: string; bg: string; link: string }> = {
  soft: { text: "#1f1f1f", bg: "#fbf7ec", link: "#0b4f9c" },
  high_contrast: { text: "#000000", bg: "#ffffff", link: "#0000cc" },
  dark: { text: "#f2f2f2", bg: "#121212", link: "#9ec5ff" },
};
const MAX_WALK = 20000;
const TEXT_CAP = 500;

const PRICE_RE = /(?:[$€£¥]\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|€)\b)/;
const QTY_RE =
  /\d+(?:\.\d+)?[\s-]*(?:fl\.?\s?oz|oz|ounces?|lbs?|pounds?|kg|g|grams?|mg|ml|mL|l|L|liters?|litres?|gal|gallons?|qt|quarts?|pt|pints?|ct|count|pcs|pieces|pack|pk|each|rolls|pods|bags|tablets|capsules)\b/i;
// A real amount of product (mass/volume), as opposed to a bare count like "1 Count (Pack of 1)".
const MEASURE_RE = /\d+(?:\.\d+)?[\s-]*(?:fl\.?\s?oz|oz|ounces?|lbs?|pounds?|kg|g|grams?|mg|ml|l|liters?|litres?|gal|gallons?|qt|quarts?|pt|pints?)\b/i;
// Nutrition facts, not package sizes: "6g Protein", "24g of 100% Whey Protein Per Serving", "11g Collagen per Scoop".
const NUTRIENT_AFTER = /^[^,;|·•()]{0,40}?\b(?:protein|fat|sat(?:urated)?|sugars?|carbs?|carbohydrates?|fib(?:er|re)|sodium|caffeine|calories|cholesterol|potassium|bcaas?|collagen|creatine|electrolytes?)\b|^[^,;|·•()]{0,40}?\bper\s+(?:serving|scoop|bar|cup|piece|capsule|tablet|stick|portion)\b/i;
/** True if the text states a package amount (not just a nutrition fact like "6g Protein"). */
function statesAmount(t: string): boolean {
  for (const m of t.matchAll(new RegExp(MEASURE_RE.source, "gi"))) {
    if (!NUTRIENT_AFTER.test(t.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 60))) return true;
  }
  return false;
}
const CODE_RE = /\b(?:[A-Z]{2,5}\s?-?\d{1,4}[A-Z]?|\d{1,2}\.\d{2,4}[A-Z]?)\b/;
const DISTRACTION_TOKENS = new Set([
  "ad", "ads", "advert", "advertisement", "banner", "promo", "promotion", "popup", "modal", "cookie", "cookies",
  "newsletter", "subscribe", "subscription", "sponsor", "sponsored", "overlay", "social", "share", "related",
  "recommended", "recommendations", "outbrain", "taboola", "paywall-teaser", "signup", "toast",
]);

function install(key: string): boolean {
  const w = window as unknown as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(w, key)) return false;

  const generation = Math.random().toString(36).slice(2, 8);
  let refCounter = 0;
  let groupCounter = 0;
  let stepCounter = 0;
  const refs = new Map<string, Element>();
  const elToRef = new WeakMap<Element, string>();
  const originalFp = new WeakMap<Element, string>();
  const groups = new Map<string, Group>();
  const steps: Step[] = [];
  const ownDetached = new WeakSet<Node>();
  const agentPlaceholders = new WeakMap<Element, string | null>();
  let targetCounter = 0;
  let collectionCounter = 0;
  let latestCollection: TextCollection | null = null;
  /** text nodes written by apply_text_segments and still holding that text: a repeat call skips them */
  const translatedNodes = new WeakMap<Text, { value: string; to: string }>();
  let externalMutations = 0;
  const observer = new MutationObserver((records) => {
    externalMutations += records.length;
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });

  // ---------- helpers ----------
  function clean(s: string | null | undefined, cap = TEXT_CAP): string {
    if (!s) return "";
    const t = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁠-⁤]/g, "").replace(/\s+/g, " ").trim();
    return t.length > cap ? t.slice(0, cap) + "…" : t;
  }
  function isGenerated(el: Element | null): boolean {
    return !!el && !!el.closest(`[${GEN_ATTR}]`);
  }
  function sourceText(el: Element): string {
    // text content excluding agent-generated nodes
    let out = "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const p = n.parentElement;
      if (p && isGenerated(p)) continue;
      if (p && (p.tagName === "SCRIPT" || p.tagName === "STYLE" || p.tagName === "NOSCRIPT")) continue;
      out += n.nodeValue || "";
    }
    return out.replace(/\s+/g, " ").trim();
  }
  function visibleText(el: Element, cap = TEXT_CAP): string {
    const t = (el as HTMLElement).innerText;
    if (typeof t !== "string") return clean(sourceText(el), cap);
    if (!el.querySelector(`[${GEN_ATTR}]`)) return clean(t, cap);
    const clone = el.cloneNode(true) as Element;
    clone.querySelectorAll(`[${GEN_ATTR}]`).forEach((g) => g.remove());
    return clean(clone.textContent, cap);
  }
  function fnv(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, "0");
  }
  function fingerprint(el: Element): string {
    const links = Array.from(el.querySelectorAll("a[href]"))
      .filter((a) => !isGenerated(a))
      .map((a) => a.getAttribute("href") ?? "")
      .sort()
      .join("|");
    // Order-insensitive: a verified reorder (by this or an earlier run) moves text
    // without changing it, and must not make later edits fail "source unchanged".
    // Reorders are checked separately by the permutation assertion.
    const words = sourceText(el).split(" ").sort().join(" ");
    return fnv(words + "#" + links);
  }
  function isVisible(el: Element): boolean {
    if (!el.isConnected) return false;
    const he = el as HTMLElement;
    if (typeof he.checkVisibility === "function") {
      if (!he.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function refusable(el: Element): string | null {
    const tag = el.tagName;
    if (tag === "IFRAME" || tag === "FRAME" || tag === "OBJECT" || tag === "EMBED") return "embedded_frame";
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "HEAD" || tag === "META" || tag === "LINK") return "non_content";
    return null;
  }
  function refFor(el: Element): string | null {
    if (refusable(el)) return null;
    const existing = elToRef.get(el);
    if (existing && refs.get(existing) === el) return existing;
    const ref = `e_${generation}_${++refCounter}`;
    refs.set(ref, el);
    elToRef.set(el, ref);
    if (!originalFp.has(el)) originalFp.set(el, fingerprint(el));
    return ref;
  }
  function resolve(ref: unknown): Element {
    if (typeof ref !== "string" || !/^e_[a-z0-9]+_\d+$/.test(ref)) throw new ToolError("invalid_ref", "Malformed element ref");
    const gen = ref.split("_")[1];
    if (gen !== generation) throw new ToolError("stale_ref", `Ref ${ref} belongs to an older document; re-inspect the page`);
    const el = refs.get(ref);
    if (!el) throw new ToolError("unknown_ref", `Unknown ref ${ref}`);
    if (!el.isConnected) throw new ToolError("stale_ref", `Element ${ref} is no longer in the document; re-inspect`);
    return el;
  }
  function resolveGroup(ref: unknown): Group {
    if (typeof ref !== "string" || !/^g_[a-z0-9]+_\d+$/.test(ref)) throw new ToolError("invalid_ref", "Malformed group ref");
    if (ref.split("_")[1] !== generation) throw new ToolError("stale_ref", "Group ref from older document; re-inspect");
    const g = groups.get(ref);
    if (!g) throw new ToolError("unknown_ref", `Unknown group ${ref}`);
    if (!g.parent.isConnected || g.items.some((i) => !i.isConnected || i.parentElement !== g.parent)) {
      throw new ToolError("stale_ref", "Group changed since discovery (page re-rendered?); call find_repeated_groups again");
    }
    return g;
  }
  function roleOf(el: Element): string {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(" ")[0]!;
    const tag = el.tagName.toLowerCase();
    const map: Record<string, string> = {
      a: "link", button: "button", nav: "navigation", main: "main", header: "banner", footer: "contentinfo",
      aside: "complementary", article: "article", section: "region", form: "form", table: "table", ul: "list",
      ol: "list", li: "listitem", img: "img", dialog: "dialog", h1: "heading", h2: "heading", h3: "heading",
      h4: "heading", h5: "heading", h6: "heading",
    };
    return map[tag] || "generic";
  }
  function rect(el: Element) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }
  function shortDesc(el: Element): string {
    const id = el.id ? `#${clean(el.id, 40)}` : "";
    const cls = Array.from(el.classList).slice(0, 3).map((c) => "." + clean(c, 30)).join("");
    return el.tagName.toLowerCase() + id + cls;
  }
  function describe(el: Element, cap = 160) {
    return {
      ref: refFor(el),
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      desc: shortDesc(el),
      text: visibleText(el, cap),
      visible: isVisible(el),
      rect: rect(el),
    };
  }
  function walk(root: Element, cb: (el: Element) => boolean | void): boolean {
    let count = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let n: Node | null = walker.currentNode;
    while (n) {
      const el = n as Element;
      if (++count > MAX_WALK) return true;
      if (!isGenerated(el) && cb(el) === false) return false;
      n = walker.nextNode();
    }
    return false;
  }
  function tokens(el: Element): string[] {
    const raw = [el.id, el.getAttribute("class") || "", el.getAttribute("aria-label") || "", el.getAttribute("data-testid") || ""].join(" ");
    return raw.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  }
  function mainContent(): Element | null {
    const mains = Array.from(document.querySelectorAll("main, [role=main]")).filter(isVisible);
    if (mains.length) {
      mains.sort((a, b) => sourceText(b).length - sourceText(a).length);
      return mains[0]!;
    }
    // <article> is the main content only when it is not one of several sibling cards (product tiles etc.)
    const articles = Array.from(document.querySelectorAll("article")).filter((a) => isVisible(a) && !a.parentElement?.closest("article"));
    if (articles.length) {
      const lens = articles.map((a) => sourceText(a).length);
      const total = lens.reduce((x, y) => x + y, 0);
      const best = lens.indexOf(Math.max(...lens));
      // with several articles (cards), one is "main" only if it holds most of the article text
      if (articles.length === 1 || lens[best]! > 0.6 * total) return articles[best]!;
    }
    // Fallback for pages without landmarks: the element directly containing the most paragraph text.
    const score = new Map<Element, number>();
    document.querySelectorAll("p").forEach((p) => {
      if (!isVisible(p) || isGenerated(p)) return;
      const parent = p.parentElement;
      if (parent && parent !== document.body) score.set(parent, (score.get(parent) || 0) + sourceText(p).length);
    });
    let best: Element | null = null;
    let bestScore = 200; // require a meaningful amount of prose
    for (const [el, sc] of score) if (sc > bestScore) { best = el; bestScore = sc; }
    return best;
  }
  function bodyTextLen(): number {
    return Math.max(1, sourceText(document.body).length);
  }
  function protection(el: Element): { level: "hard" | "soft"; reason: string } | null {
    if (el === document.body || el === document.documentElement) return { level: "hard", reason: "page root" };
    const main = mainContent();
    if (main && (el === main || el.contains(main))) return { level: "hard", reason: "contains main content" };
    if (sourceText(el).length / bodyTextLen() > 0.5) return { level: "hard", reason: "contains most of the page text" };
    if (el.matches("nav, [role=navigation]") || el.querySelector("nav, [role=navigation]")) return { level: "soft", reason: "navigation" };
    const pos = getComputedStyle(el).position;
    const overlay = pos === "fixed" || pos === "sticky" || el.matches("dialog, [role=dialog], [role=alertdialog]");
    // Overlays (cookie/newsletter popups) may contain inputs; hiding them submits nothing, so allow it.
    if (!overlay && (el.matches("form, button, input, select, textarea") || el.querySelector("form, input, select, textarea")))
      return { level: "soft", reason: "form controls" };
    if (el.matches("h1") || el.querySelector("h1")) return { level: "soft", reason: "page heading" };
    return null;
  }

  // ---------- journal ----------
  function newStep(txId: unknown, tool: string): Step {
    if (typeof txId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(txId)) throw new ToolError("invalid_args", "bad txId");
    const s: Step = { id: `s_${generation}_${++stepCounter}`, txId, tool, patches: [], status: "applied" };
    return s;
  }
  function setStyle(step: Step, el: HTMLElement, prop: string, value: string, prio: string) {
    const prev = el.style.getPropertyValue(prop);
    const prevPrio = el.style.getPropertyPriority(prop);
    const hadStyleAttr = el.hasAttribute("style");
    el.style.setProperty(prop, value, prio);
    step.patches.push({ kind: "style", el, prop, prev, prevPrio, next: el.style.getPropertyValue(prop), nextPrio: prio, hadStyleAttr });
  }
  function setAttr(step: Step, el: Element, name: string, value: string | null) {
    if (name === "placeholder") agentPlaceholders.set(el, value); // reduce_motion's placeholder pin must not revert this
    const prev = el.getAttribute(name);
    if (value === null) el.removeAttribute(name);
    else el.setAttribute(name, value);
    step.patches.push({ kind: "attr", el, name, prev, next: value });
  }
  function insert(step: Step, node: Element, ref: Element, where: InsertPosition) {
    ref.insertAdjacentElement(where, node);
    step.patches.push({ kind: "insert", node });
  }
  function setText(step: Step, node: Text, value: string) {
    const prev = node.nodeValue || "";
    if (prev === value) return;
    node.nodeValue = value;
    step.patches.push({ kind: "text", node, prev, next: value });
  }
  function replaceChildren(step: Step, el: Element, nodes: Node[]) {
    const prev = Array.from(el.childNodes);
    for (const n of prev) ownDetached.add(n);
    el.replaceChildren(...nodes);
    step.patches.push({ kind: "children", el, prev, next: Array.from(el.childNodes) });
  }
  function removeNode(step: Step, node: ChildNode) {
    const parent = node.parentNode;
    if (!parent) return;
    const before = node.nextSibling;
    ownDetached.add(node);
    node.remove();
    step.patches.push({ kind: "remove", node, parent, before });
  }
  function detachedByUs(node: Node): boolean {
    let cur: Node | null = node;
    while (cur) {
      if (ownDetached.has(cur)) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  function textNodesUnder(root: Node): Text[] {
    const out: Text[] = [];
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = tw.nextNode())) {
      const p = n.parentElement;
      if (p && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) continue;
      out.push(n as Text);
    }
    return out;
  }
  function buildPattern(find: string, regex: boolean, caseSensitive: boolean): RegExp {
    const flags = "g" + (caseSensitive ? "" : "i");
    if (regex) {
      try {
        return new RegExp(find, flags);
      } catch (e) {
        throw new ToolError("invalid_args", "Bad regex: " + String((e as Error).message).slice(0, 120));
      }
    }
    // literal; any run of whitespace matches any whitespace (page source wraps lines differently than innerText)
    // and straight/curly quotes and dash variants match each other.
    const parts = find
      .trim()
      .split(/\s+/)
      .map((x) =>
        x
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/['‘’]/g, "['‘’]")
          .replace(/["“”]/g, '["“”]')
          .replace(/[-–—]/g, "[-–—]"),
      );
    return new RegExp(parts.join("\\s+"), flags);
  }
  function countMatches(root: Node, re: RegExp): number {
    const full = textNodesUnder(root).map((t) => t.nodeValue || "").join("");
    let c = 0;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(full))) {
      if (m[0].length === 0) re.lastIndex++;
      else c++;
      if (c > 100000) break;
    }
    return c;
  }
  function parseHtml(html: string): Node[] {
    const t = document.createElement("template");
    t.innerHTML = String(html);
    return Array.from(t.content.childNodes);
  }
  function revertPatch(p: Patch): string | null {
    switch (p.kind) {
      case "style": {
        if (!p.el.isConnected) return "element detached";
        const cur = p.el.style.getPropertyValue(p.prop);
        const conflict = cur !== p.next ? `style ${p.prop} changed externally` : null;
        if (p.prev) p.el.style.setProperty(p.prop, p.prev, p.prevPrio);
        else p.el.style.removeProperty(p.prop);
        if (!p.hadStyleAttr && p.el.getAttribute("style") === "") p.el.removeAttribute("style");
        return conflict;
      }
      case "attr": {
        if (!p.el.isConnected) return "element detached";
        if (p.name === "placeholder") agentPlaceholders.set(p.el, p.prev);
        if (p.prev === null) p.el.removeAttribute(p.name);
        else p.el.setAttribute(p.name, p.prev);
        return null;
      }
      case "insert": {
        p.node.remove();
        return null;
      }
      case "text": {
        const conflict = !p.node.isConnected ? "text node detached" : p.node.nodeValue !== p.next ? "text changed externally" : null;
        p.node.nodeValue = p.prev;
        return conflict;
      }
      case "children": {
        if (!p.el.isConnected) return "element detached";
        p.el.replaceChildren(...p.prev);
        return null;
      }
      case "remove": {
        if (p.node.isConnected) return "node already back in the document";
        const ref = p.before && p.before.parentNode === p.parent ? p.before : null;
        p.parent.insertBefore(p.node, ref);
        return p.parent.isConnected ? null : "parent detached";
      }
      case "order": {
        if (!p.parent.isConnected) return "parent detached";
        const cur = Array.from(p.parent.childNodes);
        const same = cur.length === p.next.length && cur.every((n, i) => n === p.next[i]);
        if (!same) {
          // only restore if the set of nodes is unchanged; otherwise refuse to fight the page
          const setCur = new Set<Node>(cur);
          if (cur.length !== p.prev.length || !p.prev.every((n) => setCur.has(n))) return "children changed externally; order not restored";
        }
        for (const n of p.prev) p.parent.appendChild(n);
        return same ? null : "children reordered externally before undo";
      }
      case "custom": {
        try {
          return p.undo();
        } catch (e) {
          return `${p.label}: ${String((e as Error).message).slice(0, 80)}`;
        }
      }
    }
  }
  function undoStep(step: Step): string[] {
    const conflicts: string[] = [];
    for (let i = step.patches.length - 1; i >= 0; i--) {
      const c = revertPatch(step.patches[i]!);
      if (c) conflicts.push(c);
    }
    step.status = "undone";
    return conflicts;
  }
  function commit(step: Step) {
    steps.push(step);
    if (steps.length > 200) steps.shift();
  }
  function withMutation<T>(fn: () => T): T {
    externalMutations += observer.takeRecords().length;
    try {
      return fn();
    } finally {
      observer.takeRecords(); // discard our own mutations
    }
  }

  // ---------- groups ----------
  function sig(el: Element): string {
    const cls = Array.from(el.classList)
      .filter((c) => !/\d{2,}/.test(c) && !/^(active|selected|odd|even|first|last|hidden|show)$/i.test(c))
      .sort()
      .slice(0, 3);
    return el.tagName + "." + cls.join(".");
  }
  function features(el: Element) {
    const t = sourceText(el);
    return {
      price: PRICE_RE.test(t),
      quantity: QTY_RE.test(t),
      link: !!el.querySelector("a[href]") || el.matches("a[href]"),
      heading: !!el.querySelector("h1,h2,h3,h4,h5,h6,[class*=title],[class*=name]"),
      image: !!el.querySelector("img"),
      code: CODE_RE.test(t),
    };
  }
  function findGroups(root: Element, limit: number) {
    const found: { parent: Element; items: Element[]; score: number; sig: string }[] = [];
    walk(root, (el) => {
      if (el.children.length < 3) return;
      const buckets = new Map<string, Element[]>();
      for (const c of Array.from(el.children)) {
        if (isGenerated(c) || refusable(c)) continue;
        if (!isVisible(c) && !c.hasAttribute(HIDDEN_ATTR)) continue;
        const s = sig(c);
        const arr = buckets.get(s) || [];
        arr.push(c);
        buckets.set(s, arr);
      }
      for (const [s, items] of buckets) {
        if (items.length < 3) continue;
        const avgLen = items.reduce((a, i) => a + sourceText(i).length, 0) / items.length;
        if (avgLen < 8) continue;
        const f = items.map(features);
        const cov = (k: keyof ReturnType<typeof features>) => f.filter((x) => x[k]).length / items.length;
        const richness = cov("price") + cov("link") + cov("heading") + cov("quantity") + cov("code") + cov("image") + Math.min(1, avgLen / 80);
        // Content-rich groups beat long thin lists (menus, footnotes); chrome regions are down-weighted.
        const chrome = el.closest("nav, aside, header, footer, [role=navigation], [role=complementary], [role=contentinfo]") ? 0.35 : 1;
        found.push({ parent: el, items, score: Math.sqrt(items.length) * Math.pow(0.5 + richness, 1.5) * chrome, sig: s });
      }
    });
    found.sort((a, b) => b.score - a.score);
    return found.slice(0, limit).map((g) => {
      let gref = "";
      for (const [k, v] of groups) if (v.parent === g.parent && v.items.length === g.items.length && v.items.every((x, i) => x === g.items[i])) gref = k;
      if (!gref) {
        gref = `g_${generation}_${++groupCounter}`;
        groups.set(gref, {
          parent: g.parent,
          items: g.items,
          originalOrder: g.items.slice(),
          links: g.items.map((i) => Array.from(i.querySelectorAll("a[href]")).map((a) => a.getAttribute("href")).join("|")),
        });
      }
      const f = g.items.map(features);
      const cov = (k: keyof ReturnType<typeof features>) => Math.round((f.filter((x) => x[k]).length / g.items.length) * 100) / 100;
      const elementChildren = Array.from(g.parent.children).filter((c) => !isGenerated(c));
      return {
        groupRef: gref,
        parentRef: refFor(g.parent),
        parent: shortDesc(g.parent),
        itemCount: g.items.length,
        itemSignature: g.sig.toLowerCase(),
        contiguous: elementChildren.length === g.items.length,
        coverage: { price: cov("price"), quantity: cov("quantity"), link: cov("link"), heading: cov("heading"), image: cov("image"), code: cov("code") },
        itemRefs: g.items.slice(0, 100).map((i) => refFor(i)),
        samples: g.items.slice(0, 3).map((i) => visibleText(i, 160)),
        score: Math.round(g.score * 10) / 10,
      };
    });
  }

  // ---------- extraction ----------
  function smallestMatching(item: Element, re: RegExp, prefer: RegExp, avoid: RegExp | null): Element[] {
    const out: Element[] = [];
    walk(item, (el) => {
      const t = sourceText(el);
      if (!re.test(t)) return;
      const childHas = Array.from(el.children).some((c) => !isGenerated(c) && re.test(sourceText(c)));
      if (!childHas) out.push(el);
    });
    out.sort((a, b) => {
      const pa = prefer.test(tokens(a).join(" ")) ? 0 : 1;
      const pb = prefer.test(tokens(b).join(" ")) ? 0 : 1;
      return pa - pb;
    });
    return avoid ? out.filter((el) => !avoid.test(tokens(el).join(" "))) : out;
  }
  function struck(el: Element): boolean {
    return !!el.closest("del, s, strike, [class*=was], [class*=old-price], [class*=original], [class*=strike], [class*=compare]");
  }

  // ---------- price extraction ----------
  // A product card usually shows one live price next to look-alikes: a reference price ("Typical: $14.96",
  // struck through), a unit price ("($0.48/ounce)") and conditional amounts ("FREE delivery on $25 of items",
  // "Save $5 with coupon"). Big-retailer markup also splits the live price across elements ("$" "15" "." "27")
  // and keeps the whole value only in visually hidden screen-reader text.
  const PRICE_FULL_RE = new RegExp(`^(?:${PRICE_RE.source})$`);
  const REFERENCE_BEFORE = /\b(?:list|typical|was|reg(?:ular)?|msrp|rrp|retail|orig(?:inal)?|compare(?:\s+at)?)\s*(?:price)?\s*:?\s*$/i;
  // Thresholds, savings and other sellers' offers: "on $25 of items", "Save $5.00 when you buy $20.00 of select
  // items", "More Buying Choices $33.97 (6 new offers)".
  const CONDITIONAL_BEFORE = /\b(?:on|over|above|orders?|spend|save|saving|earn|credit|coupon|minimum|buy|choices|offers?\s+from)\s*$/i;
  const CONDITIONAL_AFTER = /^\s*(?:off\b|of\s+(?:items|eligible|qualifying|select)|or\s+more\b|with\s+(?:coupon|subscribe)|in\s+(?:credit|rewards)|back\b|cash\s?back|\(?\s*\d+\s+(?:new|used)\b)/i;
  const UNIT_AFTER = /^\s*\)?\s*(?:\/|per\b)/i;
  type PriceHit = { el: Element; text: string; before: string; after: string; standalone: boolean };
  function isStruck(el: Element, item: Element): boolean {
    if (struck(el) || el.closest("[data-a-strike=true]")) return true;
    for (let cur: Element | null = el; cur && cur !== item.parentElement; cur = cur.parentElement) {
      if (getComputedStyle(cur).textDecorationLine.includes("line-through")) return true;
    }
    return false;
  }
  function compact(s: string): string {
    return s.replace(/\s+/g, "");
  }
  /**
   * Text of a price split across elements. A visually hidden decimal separator is kept ("$" "15" "." "27"
   * with the "." hidden) because big retailers hide it and show the cents raised; other hidden text is not
   * (hidden digits could change the value). Raised cents with no separator at all ("$15<sup>27</sup>") get one.
   */
  function splitPriceText(el: Element, visible: Text[]): string | null {
    const vis = new Set<Node>(visible);
    let out = "";
    const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    let lastVisible: Text | null = null;
    while ((n = tw.nextNode())) {
      const v = compact(n.nodeValue || "");
      if (!v) continue;
      if (vis.has(n)) {
        out += v;
        lastVisible = n as Text;
      } else if (/^[.,]$/.test(v) && !isGenerated(n.parentElement)) out += v;
    }
    if (!/[.,]\d{1,2}$/.test(out) && lastVisible && /^\d{2}$/.test(compact(lastVisible.nodeValue || ""))) {
      const p = lastVisible.parentElement!;
      const cs = getComputedStyle(p);
      const prev = visible[visible.indexOf(lastVisible) - 1];
      const prevSize = prev?.parentElement ? parseFloat(getComputedStyle(prev.parentElement).fontSize) : NaN;
      const raised = p.tagName === "SUP" || /^(super|top|text-top)$/.test(cs.verticalAlign) || (Number.isFinite(prevSize) && parseFloat(cs.fontSize) < prevSize * 0.8);
      if (raised) out = out.slice(0, -2) + "." + out.slice(-2);
    }
    return out || null;
  }
  /** The nearest block-level ancestor of el inside item (the "line" a price sits on); item itself if none. */
  function closestBlock(el: Element, item: Element): Element {
    for (let cur: Element | null = el; cur && cur !== item; cur = cur.parentElement) {
      const d = getComputedStyle(cur).display;
      if (d === "block" || d === "flex" || d === "grid" || d === "list-item" || d === "table-row") return cur;
    }
    return item;
  }
  function extractPrice(item: Element): { value: string | null; source: string | null; warning?: string; el?: Element } {
    // Visible text nodes of the item, concatenated with offsets so a hit's surrounding text can be read
    // across element boundaries ("$0.48" + "/ounce)" live in different nodes on many sites).
    const nodes: Text[] = [];
    const starts: number[] = [];
    let full = "";
    const tw = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = tw.nextNode())) {
      const p = n.parentElement;
      if (!p || isGenerated(p) || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName)) continue;
      // ignore text hidden by the page (hidden-text injection), unless the whole item is hidden by us
      if (!isVisible(p) && !item.hasAttribute(HIDDEN_ATTR)) continue;
      nodes.push(n as Text);
      starts.push(full.length);
      full += n.nodeValue || "";
    }
    const hits: PriceHit[] = [];
    const ctx = (from: number, to: number, text: string) => {
      const before = full.slice(Math.max(0, from - 30), from);
      // Screen-reader copies repeat the same value right after it ("$0.48$0.48/ounce"): skip the repeat.
      let after = full.slice(to, to + 40);
      const c = compact(after);
      if (c.startsWith(text)) after = c.slice(text.length);
      return { before, after };
    };
    // 1. whole prices inside one text node
    const globalRe = new RegExp(PRICE_RE.source, "g");
    nodes.forEach((t, i) => {
      const v = t.nodeValue || "";
      for (const m of v.matchAll(globalRe)) {
        const text = compact(m[0]);
        const from = starts[i]! + (m.index ?? 0);
        const p = t.parentElement!;
        hits.push({ el: p, text, ...ctx(from, from + m[0].length, text), standalone: PRICE_FULL_RE.test(compact(v)) && p.children.length === 0 });
      }
    });
    // 2. prices split across elements: the smallest element whose visible text is exactly one price
    //    while none of its text nodes holds the whole value
    const split: { el: Element; first: number; last: number; text: string }[] = [];
    walk(item, (el) => {
      const idx: number[] = [];
      nodes.forEach((t, i) => {
        if (el.contains(t)) idx.push(i);
      });
      if (idx.length < 2) return;
      if (idx.some((i) => PRICE_RE.test(nodes[i]!.nodeValue || ""))) return;
      const text = splitPriceText(el, idx.map((i) => nodes[i]!));
      if (!text || text.length > 24 || !PRICE_FULL_RE.test(text)) return;
      split.push({ el, first: idx[0]!, last: idx[idx.length - 1]!, text });
    });
    for (const s of split) {
      if (split.some((o) => o !== s && s.el.contains(o.el))) continue; // keep the smallest
      const last = nodes[s.last]!;
      hits.push({ el: s.el, text: s.text, ...ctx(starts[s.first]!, starts[s.last]! + (last.nodeValue || "").length, s.text), standalone: true });
    }
    const live: PriceHit[] = [];
    const ignored = { reference: 0, conditional: 0 };
    for (const h of hits) {
      if (UNIT_AFTER.test(h.after) || /unit|per-|psu/.test(tokens(h.el).join(" "))) continue; // already a unit price
      if (isStruck(h.el, item) || REFERENCE_BEFORE.test(h.before)) {
        ignored.reference++;
        continue;
      }
      if (CONDITIONAL_BEFORE.test(h.before) || CONDITIONAL_AFTER.test(h.after)) {
        ignored.conditional++;
        continue;
      }
      live.push(h);
    }
    const notes = [ignored.reference ? "struck-through price ignored" : "", ignored.conditional ? "conditional amount ignored (e.g. 'on $25 of items')" : ""].filter(Boolean);
    const note = (extra?: string) => [extra, ...notes].filter(Boolean).join("; ") || undefined;
    const texts = Array.from(new Set(live.map((h) => h.text)));
    if (texts.length === 0) return { value: null, source: null, warning: hits.length ? note("no live price found") : undefined };
    if (texts.length === 1) return { value: texts[0]!, source: shortDesc(live[0]!.el), warning: note(), el: live[0]!.el };
    const standalone = Array.from(new Set(live.filter((h) => h.standalone).map((h) => h.text)));
    if (standalone.length === 1) {
      const h = live.find((x) => x.standalone)!;
      return { value: standalone[0]!, source: shortDesc(h.el), warning: note("multiple prices; used the price shown on its own"), el: h.el };
    }
    const preferred = live.filter((h) => /price|cost|amount/.test(tokens(h.el).join(" ")));
    const ptexts = Array.from(new Set(preferred.map((h) => h.text)));
    if (ptexts.length === 1) return { value: ptexts[0]!, source: shortDesc(preferred[0]!.el), warning: note("multiple prices; used element marked as price"), el: preferred[0]!.el };
    return { value: null, source: null, warning: note(`ambiguous: ${texts.length} different prices (${texts.slice(0, 3).join(", ")})`) };
  }
  // Hint words match by stem and by a few synonyms, so "meeting time" finds "Meets" and "credits" finds "Units".
  const HINT_SYNONYMS: string[][] = [
    ["time", "meet", "schedul", "when", "hour", "day", "session"],
    ["credit", "unit"],
    ["price", "cost"],
    ["rating", "star", "score"],
    ["tag", "label", "categor", "diet", "type"],
    ["location", "room", "place", "where", "venue"],
    ["instructor", "teacher", "professor", "lecturer", "staff"],
  ];
  function hintStem(w: string): string {
    const s = w.replace(/(ings?|ed|es|s)$/, "");
    return s.length >= 3 ? s : w;
  }
  function hintPattern(hint: string): RegExp | null {
    const words = hint.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length >= 2);
    if (!words.length) return null;
    const stems = new Set<string>();
    for (const w of words) {
      const st = hintStem(w);
      stems.add(st);
      for (const g of HINT_SYNONYMS) if (g.some((x) => st.startsWith(x) || x.startsWith(st))) for (const x of g) stems.add(x);
    }
    return new RegExp(`\\b(?:${Array.from(stems).join("|")})[a-z]*`, "i");
  }
  function extractField(item: Element, kind: string, hint: string): { value: string | null; source: string | null; warning?: string } {
    const hintRe = hint ? hintPattern(hint) : null;
    if (kind === "title") {
      const h = item.querySelector("h1,h2,h3,h4,h5,h6") || item.querySelector("[class*=title],[class*=name],[itemprop=name]") || item.querySelector("a[href]") || item.querySelector("strong,b");
      const v = h ? visibleText(h, 200) : null;
      return { value: v || null, source: h ? shortDesc(h) : null };
    }
    if (kind === "link") {
      const a = (item.matches("a[href]") ? item : item.querySelector("h1 a[href],h2 a[href],h3 a[href],h4 a[href],a[href]")) as HTMLAnchorElement | null;
      if (!a) return { value: null, source: null };
      let href: string;
      try {
        href = new URL(a.getAttribute("href") || "", document.baseURI).href;
      } catch {
        return { value: null, source: null, warning: "unparseable link" };
      }
      if (!/^https?:/i.test(href)) return { value: null, source: shortDesc(a), warning: "non-http link omitted" };
      return { value: href, source: shortDesc(a) };
    }
    if (kind === "price") {
      const { el: _el, ...r } = extractPrice(item);
      return r;
    }
    if (kind === "quantity") {
      const prefer = /size|weight|qty|quantity|volume|amount|unit|count|pack/;
      const cands = smallestMatching(item, QTY_RE, prefer, null).filter((e) => !PRICE_RE.test(sourceText(e)) || !/\/|per/i.test(sourceText(e)));
      const shown = cands.filter((e) => isVisible(e) || item.hasAttribute(HIDDEN_ATTR));
      // Prefer text that states an amount (oz, g, ml...) over bare counts such as "1 Count (Pack of 1)".
      const measured = shown.filter((e) => statesAmount(sourceText(e)));
      const pool = measured.length ? measured : shown;
      const preferred = pool.find((e) => prefer.test(tokens(e).join(" "))) || pool[0];
      if (!preferred) return { value: null, source: null };
      return { value: clean(sourceText(preferred), 120), source: shortDesc(preferred) };
    }
    if (kind === "code") {
      const pref = item.querySelector("[class*=code],[class*=number],[class*=course-id]");
      const src = pref || item;
      const m = sourceText(src).match(CODE_RE);
      return { value: m ? m[0] : null, source: m ? shortDesc(src) : null };
    }
    // text / number with semantic hint
    if (hintRe) {
      // 1. element whose class/aria/itemprop matches hint
      let target: Element | null = null;
      walk(item, (el) => {
        if (el === item) return;
        const attrs = tokens(el).join(" ") + " " + (el.getAttribute("itemprop") || "");
        if (hintRe.test(attrs)) {
          target = el;
          return false;
        }
      });
      let value: string | null = null;
      if (target) value = visibleText(target, 200);
      // 2. label: value patterns (dt/dd, th/td, "Label: value")
      if (!value) {
        walk(item, (el) => {
          if (el === item) return;
          const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(" ");
          const txt = clean(sourceText(el), 300);
          if (/^(DT|TH|LABEL|STRONG|B|SPAN|DIV|P|LI)$/.test(el.tagName) && hintRe.test(txt) && txt.length < 200) {
            const m = txt.match(new RegExp(`(?:${hintRe.source})\\s*[:\\-–]\\s*(.+)$`, "i"));
            if (m && m[1]) {
              // stop at separators (·, |, •, ;) or the next "Label:" so "Units: 6 · Schedule: TR" yields "6"
              value = clean(m[1].split(/\s*[·|•;]\s*|\s+(?=[A-Z][A-Za-z]{1,20}(?:\s[A-Za-z]{1,12})?:\s)/)[0], 200);
              return false;
            }
            const sib = el.nextElementSibling;
            if (sib && own.trim().length <= 40 && hintRe.test(clean(el.textContent, 60))) {
              value = visibleText(sib, 200);
              return false;
            }
          }
        });
      }
      // 3. value written before its label: "12 units", "4.5 stars"
      if (!value) {
        const m = visibleText(item, 400).match(new RegExp(`(-?\\d+(?:[.,]\\d+)?)\\s*(?:${hintRe.source})`, "i"));
        if (m) value = kind === "number" ? m[1]!.replace(",", ".") : clean(m[0], 60);
      }
      if (value && kind === "number") {
        const m = value.match(/-?\d+(?:\.\d+)?/);
        return { value: m ? m[0] : null, source: "hint:" + hint };
      }
      return { value: value || null, source: value ? "hint:" + hint : null };
    }
    return { value: visibleText(item, 300) || null, source: "item text" };
  }

  // ---------- styles ----------
  function parseColor(s: string): [number, number, number, number] | null {
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] === undefined ? 1 : p[3]];
  }
  function lum([r, g, b]: number[]): number {
    const f = (c: number) => {
      const x = c / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
  }
  function effectiveBg(el: Element): number[] {
    let cur: Element | null = el;
    while (cur) {
      const c = parseColor(getComputedStyle(cur).backgroundColor);
      if (c && c[3] > 0.5) return c;
      cur = cur.parentElement;
    }
    return [255, 255, 255, 1];
  }
  function contrast(el: Element): number {
    const fg = parseColor(getComputedStyle(el).color) || [0, 0, 0, 1];
    const bg = effectiveBg(el);
    const a = lum(fg),
      b = lum(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }
  // ---------- summary placement ----------
  // A generated summary must sit in normal block flow: never as a flex/grid item next to the title.
  function cssVisible(el: Element): boolean {
    if (!el.isConnected) return false;
    const he = el as HTMLElement;
    return typeof he.checkVisibility !== "function" || he.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  function boxOf(el: Element | null): LayoutBox | null {
    if (!el || !cssVisible(el)) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 16) * 1.2;
    return { w: Math.round(r.width), h: Math.round(r.height), lines: Math.max(1, Math.round(r.height / lh)) };
  }
  function pageH1(): Element | null {
    return Array.from(document.querySelectorAll("h1")).find((h) => !isGenerated(h) && isVisible(h)) ?? null;
  }
  function layoutMetrics(parent: Element, block: Element | null): LayoutMetrics {
    return {
      h1: boxOf(pageH1()),
      main: boxOf(mainContent()),
      parent: boxOf(parent),
      // CSS visibility, not size: a neighbour squeezed to 0px must stay in the list (as 0) to be compared
      siblings: Array.from(parent.children).filter((c) => !isGenerated(c) && cssVisible(c)).slice(0, 30).map((c) => Math.round(c.getBoundingClientRect().width)),
      block: block && isVisible(block) ? boxOf(block) : null,
      scrollW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
    };
  }
  /** Why a block child would not lay out as a full-width block here (null = fine). */
  function rowLayout(el: Element): string | null {
    const cs = getComputedStyle(el);
    const d = cs.display;
    if (/flex/.test(d) && !cs.flexDirection.startsWith("column")) return "a flex row";
    if (/grid/.test(d)) return "a grid";
    if (/^(inline|contents|none|ruby)$/.test(d) || /^(inline-)?table($|-(row|column|header|footer|caption))/.test(d)) return `display:${d}`;
    return null;
  }
  function unsuitableParent(el: Element | null): string | null {
    if (!el || el === document.documentElement || !document.body || !document.body.contains(el)) return "not in the page body";
    if (isGenerated(el)) return "inside generated content";
    if (/^(P|H[1-6]|A|BUTTON|LABEL|UL|OL|DL|TABLE|THEAD|TBODY|TFOOT|TR|SELECT|OPTION|TEXTAREA|PRE|PICTURE|SUMMARY|svg)$/.test(el.tagName)) return `<${el.tagName.toLowerCase()}> cannot hold a block`;
    if (!cssVisible(el)) return "container is hidden";
    const row = rowLayout(el);
    if (row) return `container is ${row}`;
    for (let cur: Element | null = el; cur && cur !== document.body; cur = cur.parentElement) {
      const pos = getComputedStyle(cur).position;
      if (pos === "fixed" || pos === "sticky") return `inside a ${pos} region`;
    }
    return null;
  }
  function firstSubstantialParagraph(root: Element): Element | null {
    const skip = "table, figure, aside, nav, header, footer, blockquote, dialog, form, li, [role=note], [role=navigation], [role=complementary], [role=dialog]";
    let fallback: Element | null = null;
    for (const p of Array.from(root.querySelectorAll("p")).slice(0, 400)) {
      if (isGenerated(p) || !isVisible(p)) continue;
      const blocker = p.parentElement?.closest(skip);
      if (blocker && blocker !== root && root.contains(blocker)) continue;
      const len = sourceText(p).length;
      if (len >= 80) return p;
      if (!fallback && len >= 25) fallback = p;
    }
    return fallback;
  }
  /** First visible child, skipping leading title blocks (so the summary goes below the h1, not above it). */
  function firstContentChild(container: Element, h1: Element | null): Element | null {
    let leading = true;
    for (const c of Array.from(container.children)) {
      if (isGenerated(c) || !isVisible(c)) continue;
      if (leading && ((h1 && c.contains(h1)) || /^(HEADER|HGROUP)$/.test(c.tagName))) continue;
      leading = false;
      return c;
    }
    return null;
  }
  interface Placement { parent: Element; before: Element | null; label: string }
  function summaryPlacements(anchor: Element | null): Placement[] {
    const out: Placement[] = [];
    const add = (parent: Element | null, before: Element | null, label: string) => {
      if (parent && !out.some((c) => c.parent === parent && c.before === before)) out.push({ parent, before, label });
    };
    if (anchor) add(anchor.parentElement, anchor, "before the given anchor");
    const main = mainContent();
    const h1 = pageH1();
    const p = firstSubstantialParagraph(main ?? document.body);
    if (p && p.parentElement) {
      const c = p.parentElement;
      const titleFirst = !!h1 && c.contains(h1) && !!(h1.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING);
      add(c, titleFirst ? p : firstContentChild(c, h1), "start of the article body");
      add(c, p, "before the first paragraph");
      let anc = c.parentElement;
      for (let n = 0; anc && n < 2 && anc !== document.body && !(h1 && anc.contains(h1)); n++, anc = anc.parentElement) {
        add(anc, firstContentChild(anc, h1), `start of ${shortDesc(anc)}`);
        if (anc === main) break;
      }
    }
    if (h1) {
      // below the title row: climb out of flex rows (title + language button), then insert after that row
      let row: Element = h1;
      while (row.parentElement && row.parentElement !== document.body && rowLayout(row.parentElement) === "a flex row") row = row.parentElement;
      add(row.parentElement, row.nextElementSibling, "below the page title");
    }
    if (main) add(main, firstContentChild(main, h1), "start of the main content");
    return out.slice(0, 7);
  }
  function important(el: HTMLElement, decls: Record<string, string>) {
    for (const [k, v] of Object.entries(decls)) el.style.setProperty(k, v, "important");
  }
  function buildSummary(stepId: string, heading: string, items: { kind: string; text: string }[], parent: Element): HTMLElement {
    const dark = lum(effectiveBg(parent)) < 0.2;
    const c = dark
      ? { bg: "#1b2433", fg: "#eef2f7", accent: "#8ab4f8", muted: "#c3cad5" }
      : { bg: "#eef3fb", fg: "#16202e", accent: "#1f4fa8", muted: "#3f4b5b" };
    const box = document.createElement("aside");
    box.setAttribute(GEN_ATTR, "summary");
    box.setAttribute("data-wma-step", stepId);
    box.setAttribute("role", "note");
    box.setAttribute("aria-label", `${heading} (generated by the webpage agent)`);
    important(box, {
      display: "flow-root", "box-sizing": "border-box", width: "auto", "max-width": "100%", "min-width": "0", height: "auto",
      float: "none", clear: "none", position: "static", transform: "none", margin: "8px 0 16px 0", padding: "12px 16px",
      border: "0", "border-left": `4px solid ${c.accent}`, "border-radius": "6px", background: c.bg, color: c.fg,
      "font-family": 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif', "font-size": "15px",
      "font-weight": "400", "font-style": "normal", "line-height": "1.55", "text-align": "start", "letter-spacing": "normal",
      "text-transform": "none", "white-space": "normal", "overflow-wrap": "break-word", visibility: "visible", opacity: "1",
    });
    const text = { color: c.fg, font: "inherit", "font-size": "15px", "line-height": "1.55", "text-align": "start", background: "transparent", border: "0" };
    const h = document.createElement("div");
    h.setAttribute("data-wma-part", "heading");
    h.textContent = heading;
    important(h, { ...text, display: "block", color: c.accent, "font-weight": "700", "font-size": "16px", margin: "0 0 6px 0", padding: "0" });
    box.appendChild(h);
    let list: HTMLElement | null = null;
    for (const it of items) {
      if (it.kind === "li") {
        if (!list) {
          list = document.createElement("ul");
          important(list, { ...text, display: "block", margin: "0 0 8px 0", padding: "0 0 0 1.4em", "list-style": "disc outside" });
          box.appendChild(list);
        }
        const li = document.createElement("li");
        li.setAttribute("data-wma-part", "item");
        li.textContent = it.text;
        important(li, { ...text, display: "list-item", margin: "2px 0", padding: "0", "list-style": "disc outside" });
        list.appendChild(li);
      } else {
        list = null;
        const p = document.createElement("p");
        p.setAttribute("data-wma-part", "item");
        p.textContent = it.text;
        important(p, { ...text, display: "block", margin: "0 0 8px 0", padding: "0" });
        box.appendChild(p);
      }
    }
    const note = document.createElement("div");
    note.setAttribute("data-wma-part", "note");
    note.textContent = "Generated by the webpage agent from this page's content. Not part of the original page.";
    important(note, { ...text, display: "block", color: c.muted, "font-size": "12px", "line-height": "1.4", margin: "4px 0 0 0", padding: "0" });
    box.appendChild(note);
    return box;
  }

  const COMPUTED_ALLOW = ["display", "visibility", "position", "color", "background-color", "font-size", "font-family", "font-weight", "line-height", "max-width", "margin", "padding", "text-align", "opacity", "z-index"];

  // ---------- motion (reduce_motion) ----------
  // Fixed code for photosensitive / vestibular users. Infinite animations are frozen in place, finite ones
  // (fades, slide-ins) are jumped to their end state so content never stays half-faded, videos are paused,
  // animated images are replaced by a still frame on an agent-owned <canvas> (the <img> is hidden, never
  // blanked), SVG SMIL and <marquee> are stopped. Every effect is a journaled patch; undo restores exactly what
  // was running. While the step is applied, content the page adds later is frozen by an agent-owned
  // MutationObserver and document-level event listeners (event-driven, no polling).
  const ANIMATED_IMG_RE = /^data:image\/(?:gif|webp|apng)[;,]|\.(?:gif|webp|apng)(?:[?#]|$)/i;
  const ANIMATED_BG_RE = /url\(["']?(?:data:image\/(?:gif|webp|apng)[;,]|[^"')]*\.(?:gif|webp|apng)(?:[?#][^"')]*)?["']?\))/i;
  const SMIL_SEL = "animate, animateTransform, animateMotion, animateColor, set";
  const MEDIA_SEL = "img, video, svg, marquee";
  const MOTION_ATTR = "data-wma-motion";
  const MOTION_CAP = 1500; // items frozen per step (infinite-scroll pages)
  const SIDES = ["top", "right", "bottom", "left"];
  const FRAME_COPY = [
    "display", "position", "top", "right", "bottom", "left", "z-index", "float", "clear", "vertical-align", "opacity", "transform",
    "transform-origin", "filter", "clip-path", "box-shadow", "cursor", "grid-row-start", "grid-row-end", "grid-column-start",
    "grid-column-end", "flex-grow", "flex-shrink", "flex-basis", "align-self", "justify-self", "order",
    ...SIDES.flatMap((s) => [`margin-${s}`, `padding-${s}`, `border-${s}-width`, `border-${s}-style`, `border-${s}-color`]),
    "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  ];
  interface Frozen { canvas: HTMLCanvasElement; fit: string; pos: string; inset: number[]; dpr: number; srcKey: string; moves: number; release: () => void }
  interface MotionCtx {
    step: Step;
    root: Element;
    scoped: boolean;
    frozen: number;
    overCap: number;
    paused: Animation[];
    stats: { animationsPaused: number; animationsFinished: number; videosPaused: number; autoplayRemoved: number; imagesFrozen: number; svgsPaused: number; marqueesStopped: number };
  }
  const frozenImgs = new WeakMap<HTMLImageElement, Frozen>();
  const canvasImg = new WeakMap<HTMLCanvasElement, HTMLImageElement>();
  const handledVideos = new WeakSet<HTMLVideoElement>();
  const stoppedMarquees = new WeakSet<Element>();

  const animatedSrc = (img: HTMLImageElement) => ANIMATED_IMG_RE.test(img.currentSrc || img.src || "");
  const pxv = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
  function animTarget(an: Animation): Element | null {
    const ef = an.effect as KeyframeEffect | null;
    return ef && "target" in ef ? (ef.target as Element | null) : null;
  }
  function animEnd(an: Animation): number {
    const t = an.effect ? an.effect.getComputedTiming().endTime : undefined;
    return t === undefined || t === null ? Infinity : Number(t);
  }
  function animInScope(ctx: { root: Element; scoped: boolean }, an: Animation): boolean {
    if (!ctx.scoped) return true;
    const t = animTarget(an);
    return !!t && ctx.root.contains(t);
  }
  function animLabel(an: Animation): string {
    const t = animTarget(an);
    const a = an as Animation & { animationName?: string; transitionProperty?: string };
    const what = a.animationName ? `CSS animation "${clean(a.animationName, 40)}"` : a.transitionProperty ? `CSS transition (${clean(a.transitionProperty, 30)})` : "script animation";
    return `${what} on ${t ? shortDesc(t) : "?"}`;
  }
  /** Open shadow roots under root (bounded walk); closed ones are invisible to page scripts too. */
  function shadowRootsUnder(root: Element): ShadowRoot[] {
    const out: ShadowRoot[] = [];
    walk(root, (el) => {
      if (el.shadowRoot && out.length < 200) out.push(el.shadowRoot);
    });
    return out;
  }

  /** Finite animations jump to their end state (no half-faded content); infinite ones freeze in place. */
  function settleAnimation(ctx: MotionCtx, an: Animation) {
    if (Number.isFinite(animEnd(an))) {
      if (an.playState === "finished") return;
      try {
        an.finish();
        ctx.stats.animationsFinished++;
      } catch {
        /* zero playback rate etc.: leave it */
      }
      return;
    }
    if (an.playState === "running") {
      an.pause();
      ctx.paused.push(an);
    }
    if (an.playState === "paused") ctx.stats.animationsPaused++;
  }

  function drawFrame(fr: Frozen, src: CanvasImageSource, nw: number, nh: number): boolean {
    const g = fr.canvas.getContext("2d");
    if (!g || !nw || !nh) return false;
    const [t, r, b, l] = fr.inset.map((v) => v * fr.dpr) as [number, number, number, number];
    const dw = fr.canvas.width - l - r;
    const dh = fr.canvas.height - t - b;
    if (dw <= 0 || dh <= 0) return false;
    let rw = dw;
    let rh = dh;
    if (fr.fit === "contain" || fr.fit === "scale-down" || fr.fit === "cover") {
      const s = fr.fit === "cover" ? Math.max(dw / nw, dh / nh) : Math.min(dw / nw, dh / nh);
      rw = nw * s;
      rh = nh * s;
      if (fr.fit === "scale-down" && nw * fr.dpr < rw) {
        rw = nw * fr.dpr;
        rh = nh * fr.dpr;
      }
    } else if (fr.fit === "none") {
      rw = nw * fr.dpr;
      rh = nh * fr.dpr;
    }
    const [ox, oy] = (fr.pos || "50% 50%").split(/\s+/);
    const off = (v: string | undefined, free: number) => (!v ? free / 2 : v.endsWith("%") ? (free * parseFloat(v)) / 100 : pxv(v) * fr.dpr);
    g.clearRect(0, 0, fr.canvas.width, fr.canvas.height);
    g.save();
    g.beginPath();
    g.rect(l, t, dw, dh);
    g.clip();
    g.drawImage(src, l + off(ox, dw - rw), t + off(oy, dh - rh), rw, rh);
    g.restore();
    return true;
  }

  /** Replace a loaded animated <img> by a still frame on a same-size canvas; the img is hidden, not changed. */
  function freezeImg(ctx: MotionCtx, img: HTMLImageElement) {
    if (frozenImgs.has(img) || !animatedSrc(img) || !img.parentNode) return;
    if (!img.complete || !img.naturalWidth) return; // the capture-phase load listener freezes it when it arrives
    if (img.naturalWidth <= 1 && img.naturalHeight <= 1) return; // spacer pixel
    const cs = getComputedStyle(img);
    const w = img.offsetWidth;
    const h = img.offsetHeight;
    if (cs.display === "none" || !w || !h) return; // not rendered: nothing moves (re-checked on class/style changes)
    if (ctx.frozen >= MOTION_CAP) {
      ctx.overCap++;
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.setAttribute(GEN_ATTR, "motion-frame");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", clean(img.getAttribute("alt"), 300) || "image (animation paused)");
    for (const p of FRAME_COPY) canvas.style.setProperty(p, cs.getPropertyValue(p));
    canvas.style.setProperty("box-sizing", "border-box");
    canvas.style.setProperty("width", `${w}px`);
    canvas.style.setProperty("height", `${h}px`);
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    const inset = SIDES.map((s) => pxv(cs.getPropertyValue(`border-${s}-width`)) + pxv(cs.getPropertyValue(`padding-${s}`)));
    const prev = img.style.getPropertyValue("display");
    const prevPrio = img.style.getPropertyPriority("display");
    const hadStyle = img.hasAttribute("style");
    const fr: Frozen = {
      canvas, fit: cs.objectFit, pos: cs.objectPosition, inset, dpr, moves: 0,
      srcKey: `${img.getAttribute("src")}|${img.getAttribute("srcset")}`,
      release: () => {
        canvas.remove();
        if (frozenImgs.get(img) === fr) frozenImgs.delete(img);
        if (prev) img.style.setProperty("display", prev, prevPrio);
        else img.style.removeProperty("display");
        if (!hadStyle && img.getAttribute("style") === "") img.removeAttribute("style");
      },
    };
    try {
      if (!drawFrame(fr, img, img.naturalWidth, img.naturalHeight)) return;
    } catch {
      return; // broken/undecodable image: leave it as it is
    }
    img.parentNode.insertBefore(canvas, img);
    img.style.setProperty("display", "none", "important");
    frozenImgs.set(img, fr);
    canvasImg.set(canvas, img);
    ctx.frozen++;
    ctx.stats.imagesFrozen++;
    ctx.step.patches.push({
      kind: "custom",
      label: "frozen image",
      undo: () => {
        fr.release();
        return null;
      },
      intact: () => !img.isConnected || (canvas.isConnected && img.style.getPropertyValue("display") === "none"),
    });
  }

  /** Keep a frozen image's still frame where the image is (the page may move, remove or re-source it). */
  function syncFrozen(img: HTMLImageElement, ctx: MotionCtx) {
    const fr = frozenImgs.get(img);
    if (!fr) return;
    if (!img.isConnected) {
      fr.canvas.remove(); // image gone: drop its frame too (no orphaned stills)
      return;
    }
    if (img.previousSibling !== fr.canvas && img.parentNode) {
      if (++fr.moves > 5) {
        fr.release(); // the page keeps removing our frame: stop fighting, show the original image
        return;
      }
      img.parentNode.insertBefore(fr.canvas, img);
    }
    const key = `${img.getAttribute("src")}|${img.getAttribute("srcset")}`;
    if (key !== fr.srcKey) {
      fr.srcKey = key;
      if (!img.srcset && !ANIMATED_IMG_RE.test(img.src)) {
        fr.release(); // now a still image format: show the real image
        return;
      }
      // hidden lazy images may never load; load the new source separately and draw its frame
      const probe = new Image();
      if (img.crossOrigin !== null) probe.crossOrigin = img.crossOrigin;
      probe.referrerPolicy = img.referrerPolicy;
      if (img.srcset) {
        probe.sizes = img.sizes;
        probe.srcset = img.srcset;
      }
      probe.src = img.src;
      probe.addEventListener("load", () => {
        if (frozenImgs.get(img) !== fr || ctx.step.status !== "applied") return;
        try {
          drawFrame(fr, probe, probe.naturalWidth, probe.naturalHeight);
        } catch {
          /* keep the previous frame */
        }
      }, { once: true });
    }
  }

  function pauseVideo(ctx: MotionCtx, v: HTMLVideoElement) {
    if (handledVideos.has(v)) {
      if (!v.paused) v.pause();
      return;
    }
    const hadAutoplay = v.hasAttribute("autoplay");
    const wasPlaying = !v.paused && !v.ended;
    if (!wasPlaying && !hadAutoplay) return; // the capture-phase play listener still stops it if a script starts it
    const prevAutoplay = v.getAttribute("autoplay");
    const wouldAutoplay = hadAutoplay && v.paused && !v.ended && v.readyState < 4;
    if (hadAutoplay) {
      v.removeAttribute("autoplay");
      ctx.stats.autoplayRemoved++;
    }
    if (!v.paused) v.pause();
    if (wasPlaying) ctx.stats.videosPaused++;
    handledVideos.add(v);
    ctx.step.patches.push({
      kind: "custom",
      label: "paused video",
      undo: () => {
        handledVideos.delete(v);
        if (hadAutoplay && !v.hasAttribute("autoplay")) v.setAttribute("autoplay", prevAutoplay ?? "");
        if ((wasPlaying || wouldAutoplay) && v.isConnected && v.paused) v.play()?.catch(() => {});
        return null;
      },
      intact: () => !v.isConnected || v.paused,
    });
  }

  function pauseSvg(ctx: MotionCtx, svg: SVGSVGElement) {
    if (svg.ownerSVGElement || typeof svg.pauseAnimations !== "function" || svg.animationsPaused() || !svg.querySelector(SMIL_SEL)) return;
    svg.pauseAnimations();
    ctx.stats.svgsPaused++;
    ctx.step.patches.push({
      kind: "custom",
      label: "paused SVG animation",
      undo: () => {
        if (svg.animationsPaused()) svg.unpauseAnimations();
        return null;
      },
      intact: () => !svg.isConnected || svg.animationsPaused(),
    });
  }

  function stopMarquee(ctx: MotionCtx, m: Element) {
    const mq = m as Element & { stop?: () => void; start?: () => void };
    if (stoppedMarquees.has(m) || typeof mq.stop !== "function") return;
    mq.stop();
    stoppedMarquees.add(m);
    ctx.stats.marqueesStopped++;
    ctx.step.patches.push({
      kind: "custom",
      label: "stopped marquee",
      undo: () => {
        stoppedMarquees.delete(m);
        mq.start?.();
        return null;
      },
      intact: () => true,
    });
  }

  function handleMedia(ctx: MotionCtx, m: Element) {
    if (isGenerated(m)) return;
    const tag = m.tagName.toLowerCase();
    if (tag === "img") {
      if (frozenImgs.has(m as HTMLImageElement)) syncFrozen(m as HTMLImageElement, ctx);
      else freezeImg(ctx, m as HTMLImageElement);
    } else if (tag === "video") pauseVideo(ctx, m as HTMLVideoElement);
    else if (tag === "svg") pauseSvg(ctx, m as SVGSVGElement);
    else if (tag === "marquee") stopMarquee(ctx, m);
  }
  function scanMedia(ctx: MotionCtx, el: Element | ShadowRoot) {
    if (el instanceof Element && el.matches(MEDIA_SEL)) handleMedia(ctx, el);
    el.querySelectorAll(MEDIA_SEL).forEach((m) => handleMedia(ctx, m));
  }

  /** What reduce_motion cannot stop: other documents (iframes), script-drawn canvases, CSS background GIFs. */
  function motionUnsupported(root: Element) {
    const frames = Array.from(root.querySelectorAll("iframe, frame, object, embed")).filter(isVisible);
    const canvases = Array.from(root.querySelectorAll("canvas")).filter((c) => !isGenerated(c) && isVisible(c));
    const bg: Element[] = [];
    walk(root, (el) => {
      if (bg.length < 200 && ANIMATED_BG_RE.test(getComputedStyle(el).backgroundImage) && isVisible(el)) bg.push(el);
    });
    const host = (f: Element) => {
      const u = f.getAttribute("src") || f.getAttribute("data") || "";
      try {
        return u ? new URL(u, location.href).hostname : "(no src)";
      } catch {
        return "(invalid src)";
      }
    };
    return {
      iframes: { count: frames.length, hosts: Array.from(new Set(frames.map(host))).slice(0, 5) },
      canvases: { count: canvases.length, examples: canvases.slice(0, 3).map(shortDesc) },
      backgroundImages: { count: bg.length, examples: bg.slice(0, 3).map(shortDesc) },
    };
  }

  /** Deterministic motion counts for verification (scope = root). */
  function motionCounts(root: Element) {
    const scope = { root, scoped: root !== document.documentElement };
    const all = [...document.getAnimations(), ...shadowRootsUnder(root).flatMap((s) => s.getAnimations())];
    const running = all.filter((an) => {
      if (an.playState !== "running" || !animInScope(scope, an)) return false;
      const end = animEnd(an);
      return !Number.isFinite(end) || end - Number(an.currentTime ?? 0) > 50; // ignore transitions about to end
    });
    const imgs = Array.from(root.querySelectorAll("img")).filter((i) => !isGenerated(i));
    const videos = Array.from(root.querySelectorAll("video"));
    const svgs = Array.from(root.querySelectorAll("svg")).filter((s) => !(s as SVGSVGElement).ownerSVGElement && s.querySelector(SMIL_SEL)) as SVGSVGElement[];
    const unfrozen = imgs.filter((i) => !frozenImgs.has(i) && animatedSrc(i) && i.complete && i.naturalWidth > 0 && (i.naturalWidth > 1 || i.naturalHeight > 1) && isVisible(i));
    let clip: Json = null;
    if (scope.scoped) {
      const r = root.getBoundingClientRect();
      const x = Math.max(0, r.left), y = Math.max(0, r.top);
      const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
      clip = w > 0 && h > 0 ? { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(w), height: Math.ceil(h) } : null;
    }
    return {
      runningAnimations: running.length,
      runningSamples: running.slice(0, 5).map(animLabel),
      playingVideos: videos.filter((v) => !v.paused && !v.ended).length,
      pausedVideos: videos.filter((v) => v.paused).length,
      unfrozenAnimatedImages: unfrozen.length,
      unfrozenSamples: unfrozen.slice(0, 3).map(shortDesc),
      frozenImages: imgs.filter((i) => frozenImgs.has(i)).length,
      pendingAnimatedImages: imgs.filter((i) => animatedSrc(i) && !i.complete).length,
      unpausedSvgs: svgs.filter((s) => typeof s.animationsPaused === "function" && !s.animationsPaused() && isVisible(s)).length,
      cannotStop: motionUnsupported(root),
      clip,
      viewport: { width: innerWidth, height: innerHeight },
    } as Json;
  }

  function reduceMotion(root: Element, txId: unknown) {
    const scoped = root !== document.documentElement;
    const step = newStep(txId, "reduce_motion");
    const ctx: MotionCtx = {
      step, root, scoped, frozen: 0, overCap: 0, paused: [],
      stats: { animationsPaused: 0, animationsFinished: 0, videosPaused: 0, autoplayRemoved: 0, imagesFrozen: 0, svgsPaused: 0, marqueesStopped: 0 },
    };
    const live = () => step.status === "applied";
    const inScope = (n: Node | null): n is Element => !!n && n.nodeType === 1 && n.isConnected && (!scoped || root.contains(n)) && !isGenerated(n as Element);
    withMutation(() => {
      const shadows = shadowRootsUnder(root);
      // 1. animations running right now (read before our stylesheet pauses the CSS ones)
      const running = [...document.getAnimations(), ...shadows.flatMap((s) => s.getAnimations())].filter((an) => an.playState === "running" && animInScope(ctx, an));
      // 2. agent-owned stylesheet: freezes CSS animations (now and later), makes transitions and smooth scrolling instant
      if (scoped) setAttr(step, root, MOTION_ATTR, step.id);
      const s = scoped ? `[${MOTION_ATTR}="${step.id}"]` : "";
      const targets = scoped ? [s, `${s}::before`, `${s}::after`, `${s} *`, `${s} *::before`, `${s} *::after`].join(", ") : "*, *::before, *::after";
      const st = document.createElement("style");
      st.setAttribute(GEN_ATTR, "motion");
      // animation-delay 0: delayed (staggered) entrance animations must start so the animationstart listener can
      // finish them; otherwise they would stay paused before their first frame (often invisible).
      st.textContent = `${targets} { animation-play-state: paused !important; animation-delay: 0s !important; transition-duration: 1ms !important; transition-delay: 0s !important; scroll-behavior: auto !important; }`;
      (document.head || document.documentElement).appendChild(st);
      step.patches.push({ kind: "insert", node: st });
      // 3. listeners + observer for content that appears or restarts later (removed on undo)
      const onPlay = (e: Event) => {
        const t = e.target as Element | null;
        if (live() && inScope(t) && t.tagName === "VIDEO") (t as HTMLVideoElement).pause();
      };
      const onLoad = (e: Event) => {
        const t = e.target as Element | null;
        if (!live() || !inScope(t) || t.tagName !== "IMG") return;
        const img = t as HTMLImageElement;
        const fr = frozenImgs.get(img);
        withMutation(() => {
          if (fr) {
            try {
              drawFrame(fr, img, img.naturalWidth, img.naturalHeight);
            } catch {
              /* keep the previous frame */
            }
          } else freezeImg(ctx, img);
        });
      };
      const onAnimStart = (e: Event) => {
        const t = e.target as Element | null;
        if (!live() || !inScope(t)) return;
        const name = (e as AnimationEvent).animationName;
        const pseudo = (e as AnimationEvent).pseudoElement || null;
        for (const an of t.getAnimations({ subtree: true })) {
          const ef = an.effect as KeyframeEffect | null;
          if (animTarget(an) === t && (an as CSSAnimation).animationName === name && (ef?.pseudoElement ?? null) === pseudo) settleAnimation(ctx, an);
        }
      };
      const mo = new MutationObserver((records) => {
        if (!live()) return;
        const roots = new Set<Element>();
        const imgs = new Set<HTMLImageElement>();
        const pins: { el: Element; old: string | null }[] = [];
        for (const r of records) {
          if (r.type === "attributes") {
            if (!inScope(r.target)) continue;
            if (r.attributeName === "placeholder") pins.push({ el: r.target as Element, old: r.oldValue });
            else roots.add(r.target as Element);
            continue;
          }
          r.addedNodes.forEach((n) => {
            if (inScope(n)) roots.add(n as Element);
          });
          r.removedNodes.forEach((n) => {
            if (n.nodeType !== 1) return;
            const el = n as Element;
            if (el.tagName === "CANVAS" && canvasImg.has(el as HTMLCanvasElement)) imgs.add(canvasImg.get(el as HTMLCanvasElement)!);
            else if (el.tagName === "IMG") imgs.add(el as HTMLImageElement);
            else el.querySelectorAll("img").forEach((i) => imgs.add(i));
          });
        }
        withMutation(() => {
          for (const img of imgs) syncFrozen(img, ctx);
          for (const el of roots) if (el.isConnected) scanMedia(ctx, el);
          for (const p of pins) pinPlaceholder(p.el, p.old);
        });
        mo.takeRecords(); // our own freezing
      });
      // Rotating / typewriter placeholders (a JS text ticker in search boxes): keep the text shown when the step
      // was applied; undo shows the page's latest value.
      const pinned = new Map<Element, { value: string | null; latest: string | null }>();
      const pinPlaceholder = (el: Element, old: string | null) => {
        let pin = pinned.get(el);
        if (!pin) {
          if (pinned.size >= 50) return;
          pin = { value: old, latest: old };
          pinned.set(el, pin);
          step.patches.push({
            kind: "custom",
            label: "pinned placeholder",
            undo: () => {
              const p = pinned.get(el)!;
              if (p.latest === null) el.removeAttribute("placeholder");
              else el.setAttribute("placeholder", p.latest);
              return null;
            },
            intact: () => true,
          });
        }
        const now = el.getAttribute("placeholder");
        if (agentPlaceholders.has(el) && agentPlaceholders.get(el) === now) pin.value = now; // an agent edit, not page motion
        if (now === pin.value) return;
        pin.latest = now;
        if (pin.value === null) el.removeAttribute("placeholder");
        else el.setAttribute("placeholder", pin.value);
      };
      document.addEventListener("play", onPlay, true);
      document.addEventListener("load", onLoad, true);
      document.addEventListener("animationstart", onAnimStart, true);
      mo.observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["src", "srcset", "class", "style", "hidden", "autoplay", "placeholder"] });
      step.patches.push({
        kind: "custom",
        label: "motion watcher",
        undo: () => {
          mo.disconnect();
          document.removeEventListener("play", onPlay, true);
          document.removeEventListener("load", onLoad, true);
          document.removeEventListener("animationstart", onAnimStart, true);
          return null;
        },
        intact: () => st.isConnected,
      });
      step.patches.push({
        kind: "custom",
        label: "paused animations",
        undo: () => {
          for (const an of ctx.paused) if (an.playState === "paused") an.play();
          return null;
        },
        intact: () => ctx.paused.every((an) => an.playState !== "running"),
      });
      // 4. settle what was running (CSS ones are now paused by the stylesheet; flush style first)
      document.getAnimations();
      for (const an of running) settleAnimation(ctx, an);
      // 5. media in the document and in open shadow roots
      scanMedia(ctx, root);
      for (const sr of shadows) scanMedia(ctx, sr);
    });
    commit(step);
    const imgs = Array.from(root.querySelectorAll("img"));
    return {
      stepId: step.id,
      scope: scoped ? "element" : "page",
      stopped: ctx.stats,
      pendingImages: imgs.filter((i) => !frozenImgs.has(i) && animatedSrc(i) && !i.complete).length,
      overCap: ctx.overCap,
      cannotStop: motionUnsupported(root),
      watching: "content added later is frozen too while this change is applied; undo restores everything",
    } as Json;
  }
  // ---------- clipped-text measurement ----------
  /** Visually hidden helper text (display/visibility hidden, sr-only 1px boxes, clip/clip-path) is not reading text. */
  function helperHidden(from: Element, block: Element, cache: Map<Element, boolean>): boolean {
    for (let c: Element | null = from; c; c = c.parentElement) {
      let h = cache.get(c);
      if (h === undefined) {
        const he = c as HTMLElement;
        const cs = getComputedStyle(c);
        h = (typeof he.checkVisibility === "function" && !he.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) || cs.clipPath !== "none" || (!!cs.clip && cs.clip !== "auto");
        if (!h && cs.overflowX !== "visible") {
          const r = c.getBoundingClientRect();
          h = r.width <= 2 || r.height <= 2;
        }
        cache.set(c, h);
      }
      if (h) return true;
      if (c === block) return false;
    }
    return false;
  }
  /** Horizontal extent (viewport px) of the text a block owns: its text nodes not inside a nested text block. */
  function textExtent(block: Element, cache: Map<Element, boolean>): { l: number; r: number } | null {
    let l = Infinity, r = -Infinity, n = 0, seen = 0;
    const range = document.createRange();
    const tw = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = tw.nextNode()) && ++seen <= 400) {
      const v = node.nodeValue;
      if (!v || !v.trim()) continue;
      const p = node.parentElement;
      if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || isGenerated(p)) continue;
      if (p !== block && p.closest(TEXT_BLOCK_SEL) !== block) continue;
      if (helperHidden(p, block, cache)) continue;
      range.selectNodeContents(node);
      for (const rc of Array.from(range.getClientRects())) {
        if (rc.width < 1 || rc.height < 1) continue;
        l = Math.min(l, rc.left);
        r = Math.max(r, rc.right);
        n++;
      }
    }
    return n ? { l, r } : null;
  }
  /**
   * For up to `cap` visible text blocks under root: is part of the block's text cut off by an ancestor that clips
   * horizontally (overflow-x hidden/clip/auto/scroll) or by the viewport's left/right edge? Blocks whose text is
   * entirely outside (carousel slides, off-canvas menus) count as offscreen, not clipped. Scrollable containers
   * around tables and code are a normal pattern and are ignored for cells inside them.
   */
  function measureClipping(root: Element, known: Set<string>, cap: number) {
    const cw = document.documentElement.clientWidth;
    const sx = window.scrollX;
    const boxes = new Map<Element, { l: number; r: number; scroll: boolean } | null>();
    const hiddenCache = new Map<Element, boolean>();
    const boxOf = (el: Element) => {
      if (boxes.has(el)) return boxes.get(el)!;
      let v: { l: number; r: number; scroll: boolean } | null = null;
      const ox = getComputedStyle(el).overflowX;
      if (ox !== "visible") {
        const rc = el.getBoundingClientRect();
        const he = el as HTMLElement;
        const l = rc.left + (he.clientLeft || 0);
        v = { l, r: l + (he.clientWidth || rc.width), scroll: ox === "auto" || ox === "scroll" };
      }
      boxes.set(el, v);
      return v;
    };
    const candidates = root.matches(TEXT_BLOCK_SEL) ? [root, ...Array.from(root.querySelectorAll(TEXT_BLOCK_SEL))] : Array.from(root.querySelectorAll(TEXT_BLOCK_SEL));
    const clippedRefs: string[] = [];
    const details: Json[] = [];
    let sampled = 0, scanned = 0, offscreen = 0, fresh = 0, truncated = false;
    for (const b of candidates) {
      if (sampled >= cap || ++scanned > 4000) {
        truncated = true;
        break;
      }
      if (isGenerated(b) || !isVisible(b)) continue;
      const ext = textExtent(b, hiddenCache);
      if (!ext) continue;
      sampled++;
      const tol = 2 + Math.max(0, parseFloat(getComputedStyle(b).letterSpacing) || 0);
      let worst: { hidden: number; by: string } | null = null;
      let fully = false;
      const check = (L: number, R: number, by: string) => {
        const hidden = Math.max(0, ext.r - R, L - ext.l);
        if (hidden <= tol) return;
        if (Math.min(ext.r, R) - Math.max(ext.l, L) <= tol) fully = true;
        else if (!worst || hidden > worst.hidden) worst = { hidden, by };
      };
      check(-sx, cw - sx, "viewport edge");
      const inTable = !!b.closest("table, pre");
      for (let a: Element | null = b; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
        const box = boxOf(a);
        if (!box || (box.scroll && inTable)) continue;
        check(box.l, box.r, shortDesc(a));
      }
      if (fully) offscreen++;
      else if (worst) {
        const ref = refFor(b)!;
        clippedRefs.push(ref);
        if (!known.has(ref)) {
          fresh++;
          const w = worst as { hidden: number; by: string };
          if (details.length < 20) details.push({ ref, tag: b.tagName.toLowerCase(), text: visibleText(b, 60), hiddenPx: Math.round(w.hidden), by: w.by });
        }
      }
    }
    const de = document.documentElement;
    return { scopeRef: refFor(root), sampled, truncated, clippedCount: clippedRefs.length, clippedRefs, newCount: fresh, newClipped: details, offscreen, docOverflowX: Math.max(0, de.scrollWidth - de.clientWidth) };
  }
  /** Nearest ancestor (self included, below `stop`) that clips horizontally, or null. */
  function clipContainer(el: Element, stop: Element): Element | null {
    for (let a: Element | null = el; a && a !== stop && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== "visible") return a;
    }
    return null;
  }
  /** Selectors of the readability stylesheet for one step: text blocks in the scope, minus page chrome and excluded blocks. */
  function readSelectors(stepId: string) {
    const scope = `[${SCOPE_ATTR}="${stepId}"]`;
    const keep = `:not(${scope} :is(nav, aside, footer, form, button, [role=navigation], [role=complementary], [role=contentinfo]) *):not([${RX_ATTR}])`;
    const BLOCKS = "p, li, dd, dt, blockquote, figcaption, td, th";
    const PROSE = "p, li, dd, blockquote, figcaption";
    const HEADS = ["h1", "h2", "h3", "h4", "h5", "h6"];
    return { scope, keep, BLOCKS, PROSE, HEADS, styledSel: `${scope} :is(${BLOCKS}, ${HEADS.join(", ")})${keep}` };
  }
  const fontList = (s: string) =>
    String(s)
      .split(",")
      .map((f) => f.trim().replace(/[^A-Za-z0-9 -]/g, ""))
      .filter(Boolean)
      .slice(0, 6)
      .map((f) => (/^(serif|sans-serif|monospace|system-ui|cursive|ui-sans-serif|ui-serif)$/i.test(f) ? f.toLowerCase() : `"${f}"`))
      .join(", ");
  const bounded = (v: unknown, lo: number, hi: number, dflt: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  const median = (xs: number[]) => {
    if (!xs.length) return null;
    const s = xs.slice().sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)]!;
  };

  // ---------- translation (text segments) ----------
  // Subtrees never sent for translation: code, form fields, non-HTML content, and embedded documents.
  const NO_TRANSLATE_TAGS = new Set([
    "script", "style", "noscript", "template", "textarea", "input", "select", "option", "optgroup", "datalist",
    "code", "pre", "kbd", "samp", "var", "svg", "math", "iframe", "frame", "object", "embed", "canvas", "audio", "video",
  ]);
  const HAS_LETTER = /\p{L}/u;
  function clampInt(v: unknown, lo: number, hi: number, def: number): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : def;
  }
  function excludedFromTranslation(el: Element): boolean {
    return (
      NO_TRANSLATE_TAGS.has(el.localName) ||
      (el.getAttribute("translate") || "").trim().toLowerCase() === "no" ||
      el.classList.contains("notranslate") ||
      (el as HTMLElement).isContentEditable === true
    );
  }
  /** display:none / content-visibility:hidden (on el or an ancestor). display:contents has no box but its children render. */
  function noBox(el: Element): boolean {
    const he = el as HTMLElement;
    if (typeof he.checkVisibility !== "function" || he.checkVisibility()) return false;
    return getComputedStyle(el).display !== "contents";
  }
  /** Split normalized text into parts of at most `cap` chars, preferring sentence ends, then spaces. */
  function splitParts(s: string, cap: number): string[] {
    const out: string[] = [];
    let rest = s;
    while (rest.length > cap) {
      const win = rest.slice(0, cap + 1);
      let cut = -1;
      const re = /[.!?;:]\s/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(win))) if (m.index + 1 <= cap) cut = m.index + 1;
      if (cut < cap / 3) cut = win.lastIndexOf(" ");
      if (cut <= 0) cut = cap;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  }
  function anchorsIn(root: Element): { el: Element; href: string | null }[] {
    return Array.from(root.querySelectorAll("a[href]"))
      .filter((a) => !isGenerated(a))
      .slice(0, 5000)
      .map((el) => ({ el, href: el.getAttribute("href") }));
  }

  // ---------- currency / measurement values (convert_units) ----------
  // Text is read per block (inline elements join, so "<span>1 295</span><span>:-</span>" is one value).
  // Each value belongs to the smallest element containing all of its text; that element gets one label.
  const INLINE_TAGS = new Set(["A", "ABBR", "B", "BDI", "BDO", "BIG", "CITE", "CODE", "DATA", "DEL", "DFN", "EM", "FONT", "I", "INS", "KBD", "MARK", "NOBR", "Q", "S", "SAMP", "SMALL", "SPAN", "STRIKE", "STRONG", "SUB", "SUP", "TIME", "TT", "U", "VAR", "WBR"]);
  const NO_LABEL_TAGS = /^(BODY|HTML|TABLE|THEAD|TBODY|TFOOT|TR|COLGROUP|UL|OL|DL|SELECT|OPTGROUP|OPTION|DATALIST|TEXTAREA|INPUT)$/;
  const CONVERSION = "conversion";
  function valueScan(root: Element, limit: number, only: Set<Element> | null) {
    const nctx = numberContext(document.documentElement.getAttribute("lang"));
    const shownCache = new Map<Element, boolean>();
    // visible and not visually hidden (screen-reader-only text is 1px and clipped)
    const shown = (el: Element) => {
      let v = shownCache.get(el);
      if (v === undefined) {
        const r = el.getBoundingClientRect();
        v = isVisible(el) && r.width > 2 && r.height > 2;
        shownCache.set(el, v);
      }
      return v;
    };
    const boundaryCache = new Map<Element, boolean>();
    const isBoundary = (el: Element) => {
      let v = boundaryCache.get(el);
      if (v === undefined) {
        v = /^(BR|BUTTON|INPUT|SELECT|TEXTAREA|IMG|VIDEO|CANVAS|IFRAME)$/.test(el.tagName) || (!INLINE_TAGS.has(el.tagName) && !getComputedStyle(el).display.startsWith("inline"));
        boundaryCache.set(el, v);
      }
      return v;
    };
    const blockOf = (el: Element) => {
      let cur: Element | null = el;
      while (cur && cur !== root && !isBoundary(cur)) cur = cur.parentElement;
      return cur ?? root;
    };
    type Seg = { text: string; pieces: { node: Text; start: number }[] };
    const owners = new Map<Element, string[]>();
    let seg: Seg | null = null;
    let segBlock: Element | null = null;
    let lastParent: Element | null = null;
    let truncated = false;
    const flush = () => {
      if (seg && seg.pieces.length) {
        const s = seg;
        for (const sp of scanValues(s.text, nctx)) {
          const at = (pos: number) => {
            let lo = 0, hi = s.pieces.length - 1;
            while (lo < hi) {
              const mid = (lo + hi + 1) >> 1;
              if (s.pieces[mid]!.start <= pos) lo = mid;
              else hi = mid - 1;
            }
            return lo;
          };
          let i = at(sp.start);
          const pi = s.pieces[i]!;
          if (sp.start >= pi.start + (pi.node.nodeValue || "").length && i < s.pieces.length - 1) i++; // started on a virtual separator
          const a = s.pieces[i]!.node.parentElement;
          const b = s.pieces[at(sp.end - 1)]!.node.parentElement;
          if (!a || !b) continue;
          const anc = new Set<Element>();
          for (let x: Element | null = a; x; x = x.parentElement) anc.add(x);
          let owner: Element | null = b;
          while (owner && !anc.has(owner)) owner = owner.parentElement;
          if (!owner) continue;
          const list = owners.get(owner) ?? [];
          if (list.length < 12) list.push(s.text.slice(sp.start, sp.end));
          owners.set(owner, list);
        }
      }
      seg = null;
      segBlock = null;
      lastParent = null;
    };
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType !== 1) return NodeFilter.FILTER_ACCEPT;
        const el = n as Element;
        if (el.hasAttribute(GEN_ATTR) || el.namespaceURI !== "http://www.w3.org/1999/xhtml" || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SELECT|TEXTAREA|DATALIST)$/.test(el.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let visited = 0;
    let n: Node | null;
    while ((n = tw.nextNode())) {
      if (++visited > 60000) {
        truncated = true;
        break;
      }
      if (n.nodeType === 1) {
        if (isBoundary(n as Element)) flush();
        continue;
      }
      const t = n as Text;
      const p = t.parentElement;
      const v = (t.nodeValue || "").replace(/[\t\n\r\f]/g, " ");
      if (!p || !v || !shown(p)) continue;
      const block = blockOf(p);
      if (seg && block !== segBlock) flush();
      if (!seg) {
        seg = { text: "", pieces: [] };
        segBlock = block;
      } else if (p !== lastParent) {
        // between different elements: keep words and numbers apart ("Pris" + "1 295"), never join digit runs
        const x = seg.text.slice(-1), y = v[0]!;
        if (/\p{N}/u.test(x) && /\p{N}/u.test(y)) seg.text += VALUE_BREAK;
        else if ((/\p{L}/u.test(x) && /[\p{L}\p{N}]/u.test(y)) || (/\p{N}/u.test(x) && /\p{L}/u.test(y))) seg.text += " ";
      }
      seg.pieces.push({ node: t, start: seg.text.length });
      seg.text += v;
      lastParent = p;
      if (seg.text.length > 5000) flush();
    }
    flush();
    // conversion labels already on the page, by the ref they belong to
    const existing = new Map<string, { text: string; stepId: string; placed: boolean }[]>();
    document.querySelectorAll(`[${GEN_ATTR}=${CONVERSION}]`).forEach((s) => {
      const forRef = s.getAttribute("data-wma-for") || "";
      const target = refs.get(forRef);
      const placed = !!target && (s.previousSibling === target || s.parentElement === target);
      existing.set(forRef, [...(existing.get(forRef) ?? []), { text: s.textContent || "", stepId: s.getAttribute("data-wma-step") || "", placed }]);
    });
    const candidates: Json[] = [];
    let total = 0;
    for (const [el, matches] of owners) {
      if (NO_LABEL_TAGS.test(el.tagName) || !shown(el)) continue;
      if (only && !only.has(el)) continue;
      total++;
      if (candidates.length >= limit) {
        truncated = true;
        continue;
      }
      const ref = refFor(el);
      if (!ref) continue;
      // the element's visible text (screen-reader-only and hidden text left out)
      let text = "";
      for (const tn of textNodesUnder(el)) if (tn.parentElement && !isGenerated(tn.parentElement) && shown(tn.parentElement)) text += tn.nodeValue || "";
      const labels = existing.get(ref) ?? [];
      candidates.push({ ref, text: clean(text, 300), matches, fp: fingerprint(el), converted: labels.length > 0, labels });
    }
    return { candidates, total, truncated };
  }

  // ---------- tools ----------
  // ---------- ad / popup blocking ----------
  const AD_SELECTORS = [
    "ins.adsbygoogle", "[id^='google_ads']", "[id^='div-gpt-ad']", "[data-google-query-id]", "[data-ad-slot]", "[data-ad-unit]",
    "[data-ad]", "[data-advertisement]", "[aria-label='Advertisement' i]", "[aria-label='Ad' i]",
    "iframe[src*='doubleclick']", "iframe[src*='googlesyndication']", "iframe[id^='google_ads']", "iframe[src*='amazon-adsystem']",
    "iframe[src*='adnxs']", "iframe[src*='taboola']", "iframe[src*='outbrain']",
    "[id*='taboola' i]", "[class*='taboola' i]", "[id*='outbrain' i]", "[class*='outbrain' i]", ".OUTBRAIN",
    "[class~='ad']", "[class~='ads']", "[class~='advert']", "[class~='advertisement']", "[class~='ad-slot']", "[class~='ad-unit']",
    "[class*='ad-container' i]", "[class*='ad-wrapper' i]", "[class*='adslot' i]", "[class*='ad_slot' i]", "[class*='adunit' i]",
    "[id*='ad-slot' i]", "[id*='ad-container' i]", "[id*='adslot' i]", "[class*='sponsored-content' i]", "[class*='dfp-' i]",
    "[id$='-ad' i]", "[id^='ad-' i]", "[id*='-ad-' i]", "[data-gpt-wrapper]", "[class*='gpt-ad' i]", "[class*='gpt-slot' i]",
    "[class*='ad-banner' i]", "[class*='adbanner' i]",
  ];
  const AD_SIZES: [number, number][] = [[300, 250], [728, 90], [320, 50], [320, 100], [160, 600], [300, 600], [970, 250], [970, 90], [336, 280], [468, 60], [250, 250]];
  const BLOCK_ATTR = "data-wma-blocked";
  let adObserver: MutationObserver | null = null;

  function looksLikeAdFrame(el: Element): boolean {
    if (el.tagName !== "IFRAME") return false;
    const r = el.getBoundingClientRect();
    return AD_SIZES.some(([w, h]) => Math.abs(r.width - w) <= 6 && Math.abs(r.height - h) <= 6);
  }
  function hasCloseControl(el: Element): boolean {
    return !!Array.from(el.querySelectorAll("button, [role=button], a, span, div")).slice(0, 200).find((c) => {
      const label = `${c.getAttribute("aria-label") || ""} ${c.getAttribute("title") || ""} ${tokens(c).join(" ")}`.toLowerCase();
      const text = (c.textContent || "").trim();
      return /close|dismiss|no thanks|not now/.test(label) || /^(×|✕|✖|x|X|close|no thanks)$/i.test(text);
    });
  }
  function isChrome(el: Element): boolean {
    // site header / navigation: never block
    return !!(el.matches("header, nav, [role=banner], [role=navigation]") || el.querySelector("nav, [role=navigation]"));
  }
  /** Why an element should be blocked as a popup/overlay/ad, or null. */
  function popupReason(el: Element): string | null {
    if (el === document.body || el === document.documentElement || isGenerated(el) || el.hasAttribute(BLOCK_ATTR)) return null;
    if (!isVisible(el)) return null;
    const prot = protection(el);
    if (prot && prot.level === "hard") return null;
    if (looksLikeAdFrame(el)) return "ad-sized iframe";
    const cs = getComputedStyle(el);
    const dialog = el.matches("dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]");
    const fixed = cs.position === "fixed";
    if (!fixed && !dialog) return null;
    if (isChrome(el)) return null;
    const r = el.getBoundingClientRect();
    const area = (Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0))) / (innerWidth * innerHeight);
    const tk = tokens(el);
    const named = tk.some((t) => DISTRACTION_TOKENS.has(t));
    if (dialog) return "dialog";
    if (area >= 0.6 && sourceText(el).length < 40) return "backdrop";
    if (area >= 0.15) return "overlay";
    if (named) return "fixed:" + tk.filter((t) => DISTRACTION_TOKENS.has(t)).slice(0, 2).join(",");
    if (hasCloseControl(el) || el.querySelector("iframe")) return "fixed popup";
    return null;
  }
  /** After ads are hidden, the boxes that held them often stay behind as empty grey placeholders.
   *  Walk up from each hidden ad and mark ancestors that now show nothing (no text except an
   *  "Advertisement" label, no visible media). Never touches content, header or navigation. */
  function collapseAdWrappers(mark: (el: Element) => void): number {
    let n = 0;
    const starts = new Set<Element>();
    for (const sel of [...AD_SELECTORS, `[${BLOCK_ATTR}]`]) {
      try {
        document.querySelectorAll(sel).forEach((el) => starts.add(el));
      } catch {
        /* selector unsupported in this browser */
      }
    }
    const LABEL = /^(advertisement|advertisements|ad|ads|sponsored|story continues below( advertisement)?|continue reading below( advertisement)?)$/i;
    for (const start of starts) {
      let p = start.parentElement;
      for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
        if (p === document.body || p === document.documentElement || p.hasAttribute(BLOCK_ATTR) || isGenerated(p)) break;
        if (isChrome(p) || protection(p)?.level === "hard" || p.matches("main, article, [role=main]")) break;
        const text = ((p as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
        if (text && !LABEL.test(text)) break;
        const media = Array.from(p.querySelectorAll("img, video, picture, canvas, svg")).some((m) => {
          const r = m.getBoundingClientRect();
          return r.width > 20 && r.height > 20 && isVisible(m);
        });
        if (media) break;
        const r = p.getBoundingClientRect();
        if (r.height < 1) continue; // already collapsed; keep looking upward
        mark(p);
        n++;
      }
    }
    return n;
  }
  function sweepPopups(onHit: (el: Element, why: string) => void, limit = 200): number {
    let n = 0;
    let visited = 0;
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let node: Node | null = tw.nextNode();
    while (node && n < limit && ++visited <= MAX_WALK) {
      const el = node as Element;
      const why = isGenerated(el) ? null : popupReason(el);
      if (why) {
        onHit(el, why);
        n++;
        // skip this subtree: next sibling, or the nearest ancestor's next sibling
        let next: Node | null = tw.nextSibling();
        while (!next && tw.parentNode()) next = tw.nextSibling();
        node = next;
      } else node = tw.nextNode();
    }
    return n;
  }

  const tools: Record<string, (a: Record<string, any>) => Json> = {
    ping: () => ({ generation, url: location.origin + location.pathname, externalMutations }),

    inspect_page: (a) => {
      const limit = Math.min(Number(a.limit) || 40, 80);
      const landmarks: Json[] = [];
      document.querySelectorAll("header, nav, main, article, aside, footer, dialog, [role=banner], [role=navigation], [role=main], [role=complementary], [role=contentinfo], [role=dialog], [role=alertdialog]").forEach((el) => {
        if (landmarks.length < limit && isVisible(el) && !isGenerated(el)) landmarks.push({ ...describe(el, 120), textLength: sourceText(el).length });
      });
      const headings: Json[] = [];
      document.querySelectorAll("h1, h2, h3, h4").forEach((el) => {
        if (headings.length < limit && isVisible(el) && !isGenerated(el)) headings.push({ ref: refFor(el), level: Number(el.tagName[1]), text: visibleText(el, 140) });
      });
      const distractions: Json[] = [];
      let truncated = walk(document.body, (el) => {
        if (distractions.length >= limit) return false;
        if (!isVisible(el) || el === document.body) return;
        const cs = getComputedStyle(el);
        const reasons: string[] = [];
        if (cs.position === "fixed" || cs.position === "sticky") reasons.push(cs.position);
        const role = el.getAttribute("role");
        if (role === "dialog" || role === "alertdialog" || el.tagName === "DIALOG") reasons.push("dialog");
        const tk = tokens(el).filter((t) => DISTRACTION_TOKENS.has(t));
        if (tk.length) reasons.push("named:" + tk.slice(0, 3).join(","));
        if (el.tagName === "IFRAME") reasons.push("iframe");
        if (reasons.length && !(el.parentElement && distractions.some((d) => refs.get((d as any).ref) && refs.get((d as any).ref)!.contains(el)))) {
          distractions.push({ ...describe(el, 100), reasons, landmark: protection(el)?.reason ?? null });
        }
      });
      let iframes = 0, shadowRoots = 0, nodes = 0, forms = 0;
      truncated = walk(document.documentElement, (el) => {
        nodes++;
        if (el.tagName === "IFRAME") iframes++;
        if (el.shadowRoot) shadowRoots++;
        if (el.tagName === "FORM") forms++;
      }) || truncated;
      const main = mainContent();
      return {
        title: clean(document.title, 200),
        url: location.origin + location.pathname,
        viewport: { w: innerWidth, h: innerHeight, scrollHeight: document.documentElement.scrollHeight },
        mainContent: main ? { ...describe(main, 200), textLength: sourceText(main).length } : null,
        landmarks,
        headings,
        distractionCandidates: distractions,
        repeatedGroups: findGroups(document.body, 5).map((g) => ({ groupRef: g.groupRef, parent: g.parent, itemCount: g.itemCount, coverage: g.coverage, sample: g.samples[0] ?? null })),
        stats: { nodes, iframes, shadowRoots, forms, unsupported: [iframes ? "iframes not inspected" : null, shadowRoots ? "shadow DOM not inspected" : null].filter(Boolean) },
        truncated,
      } as Json;
    },

    find_elements: (a) => {
      const q = String(a.query || "").toLowerCase().trim().slice(0, 120);
      const limit = Math.min(Number(a.limit) || 10, 30);
      const root = a.within ? resolve(a.within) : document.body;
      const wantRole = a.role ? String(a.role).toLowerCase() : null;
      const qTokens = q.split(/[^a-z0-9$€£.]+/).filter((t) => t.length > 1);
      const results: { el: Element; score: number; evidence: string }[] = [];
      const truncated = walk(root, (el) => {
        if (refusable(el) || !isVisible(el)) return;
        if (wantRole && roleOf(el) !== wantRole && el.tagName.toLowerCase() !== wantRole) return;
        const tk = tokens(el);
        const attrHits = qTokens.filter((t) => tk.some((x) => x === t || (t.length > 3 && x.includes(t))));
        const text = sourceText(el).toLowerCase();
        let score = 0;
        let evidence = "";
        if (q && text.includes(q)) {
          const childHas = Array.from(el.children).some((c) => sourceText(c).toLowerCase().includes(q));
          if (!childHas) {
            score += 10 + Math.max(0, 5 - text.length / 200);
            evidence = "text contains query";
          }
        }
        if (attrHits.length) {
          score += 4 * attrHits.length;
          evidence += (evidence ? "; " : "") + "attributes match: " + attrHits.join(",");
        }
        if (!q && wantRole) {
          score = 1;
          evidence = "role match";
        }
        if (score > 0) results.push({ el, score, evidence });
      });
      results.sort((x, y) => y.score - x.score);
      // drop elements nested inside a higher-ranked attribute match to reduce duplicates
      const out: Json[] = [];
      const chosen: Element[] = [];
      for (const r of results) {
        if (out.length >= limit) break;
        if (chosen.some((c) => c.contains(r.el) && c !== r.el)) continue;
        chosen.push(r.el);
        const p = r.el.parentElement;
        out.push({ ...describe(r.el), parent: p ? shortDesc(p) : null, evidence: r.evidence, landmark: protection(r.el)?.reason ?? null });
      }
      return { matches: out, totalMatches: results.length, truncated };
    },

    inspect_element: (a) => {
      const el = resolve(a.ref);
      const cs = getComputedStyle(el);
      const style: Record<string, string> = {};
      for (const p of COMPUTED_ALLOW) style[p] = cs.getPropertyValue(p).slice(0, 80);
      const attrs: Record<string, string> = {};
      for (const n of ["id", "class", "role", "aria-label", "alt", "title", "itemprop", "lang"]) {
        const v = el.getAttribute(n);
        if (v) attrs[n] = clean(v, 120);
      }
      if (el.tagName === "A") {
        const href = (el as HTMLAnchorElement).href;
        if (/^https?:/.test(href)) attrs.href = href.split("#")[0]!.split("?")[0]!;
      }
      const children = Array.from(el.children).filter((c) => !isGenerated(c)).slice(0, 20).map((c) => describe(c, 80));
      const ancestors: string[] = [];
      let p = el.parentElement;
      while (p && ancestors.length < 5) {
        ancestors.push(shortDesc(p));
        p = p.parentElement;
      }
      return { ...describe(el, 400), attributes: attrs, computedStyle: style, children, childCount: el.children.length, ancestors, landmark: protection(el)?.reason ?? null, contrast: Math.round(contrast(el) * 100) / 100 };
    },

    find_repeated_groups: (a) => {
      const root = a.within ? resolve(a.within) : document.body;
      return { groups: findGroups(root, Math.min(Number(a.limit) || 5, 10)) };
    },

    extract_records: (a) => {
      const g = resolveGroup(a.groupRef);
      const fields = (a.fields as { name: string; kind: string; hint?: string }[]).slice(0, 10);
      const warnings: string[] = [];
      const records = g.items.slice(0, 200).map((item, index) => {
        const values: Record<string, string | null> = {};
        const notes: string[] = [];
        for (const f of fields) {
          const r = extractField(item, f.kind, f.hint || "");
          values[f.name] = r.value;
          if (r.warning) notes.push(`${f.name}: ${r.warning}`);
        }
        // Built-in fields on every record: the item's visible text (keyword filters) and its main link (tables).
        values._text = visibleText(item, 300) || null;
        if (!("_link" in values)) values._link = extractField(item, "link", "").value;
        return { ref: refFor(item), index, hidden: !isVisible(item), values, notes } as Json;
      });
      if (g.items.length > 200) warnings.push(`truncated to 200 of ${g.items.length} items`);
      return { groupRef: a.groupRef, records, warnings };
    },

    hide_elements: (a) => {
      const els = (a.refs as string[]).map(resolve);
      const step = newStep(a.txId, "hide_elements");
      withMutation(() => {
        for (const el of els) {
          setAttr(step, el, HIDDEN_ATTR, "1");
          setStyle(step, el as HTMLElement, "display", "none", "important");
        }
      });
      commit(step);
      return { stepId: step.id, hidden: els.length };
    },

    set_styles: (a) => {
      const els = (a.refs as string[]).map(resolve);
      const styles = a.styles as Record<string, string>;
      const step = newStep(a.txId, "set_styles");
      const important = a.important !== false;
      withMutation(() => {
        for (const el of els) for (const [k, v] of Object.entries(styles)) setStyle(step, el as HTMLElement, k, String(v), important ? "important" : "");
      });
      const unapplied = Array.from(new Set(step.patches.filter((p) => p.kind === "style" && !p.next && Object.prototype.hasOwnProperty.call(styles, p.prop) && styles[p.prop] !== "").map((p) => (p as { prop: string }).prop)));
      if (unapplied.length === Object.keys(styles).length) {
        withMutation(() => undoStep(step));
        throw new ToolError("invalid_style", "The browser rejected every value (check CSS syntax): " + unapplied.join(","));
      }
      commit(step);
      return { stepId: step.id, styled: els.length, rejected: unapplied, contrastAfter: els.slice(0, 5).map((el) => Math.round(contrast(el) * 100) / 100) };
    },

    readability: (a) => {
      // One generated stylesheet scoped to the root by a journaled attribute. Rules target text blocks only;
      // layout containers keep their widths, margins and positions. Line length is capped on the paragraphs.
      let root: Element = a.ref ? resolve(a.ref) : mainContent() || document.body;
      if (root === document.documentElement) root = document.body;
      const fam = fontList(String(a.fontFamily || "")) || "sans-serif";
      const requested = bounded(a.fontSize, 12, 40, 18);
      const lh = bounded(a.lineHeight, 1, 3, 1.6);
      const ls = bounded(a.letterSpacing, 0, 0.3, 0);
      const ws = bounded(a.wordSpacing, 0, 0.6, 0);
      const mll = a.maxLineLength == null ? null : Math.round(bounded(a.maxLineLength, 30, 120, 70));
      const colors = Object.prototype.hasOwnProperty.call(READ_COLORS, String(a.colors)) ? READ_COLORS[String(a.colors)]! : null;
      const step = newStep(a.txId, "readability");
      const { scope, keep, BLOCKS, PROSE, HEADS, styledSel } = readSelectors(step.id);
      const sizeOf = (sel: string) =>
        median(
          Array.from(document.querySelectorAll(sel))
            .filter((el) => !isGenerated(el) && isVisible(el))
            .slice(0, 60)
            .map((el) => parseFloat(getComputedStyle(el).fontSize))
            .filter((n) => Number.isFinite(n) && n > 0),
        );
      let bodyPx = requested;
      const headingSizes: Record<string, number> = {};
      let styled = 0;
      withMutation(() => {
        setAttr(step, root, SCOPE_ATTR, step.id);
        // Sizes before the change: preset sizes never shrink text, and headings scale with the body text.
        const curBody = sizeOf(`${scope} p${keep}`) ?? sizeOf(`${scope} :is(${BLOCKS})${keep}`);
        if (a.growOnly === true && curBody && curBody > bodyPx) bodyPx = Math.round(curBody * 2) / 2;
        const scale = curBody ? bodyPx / curBody : 1;
        if (scale > 1.01) {
          for (const h of HEADS) {
            const c = sizeOf(`${scope} ${h}${keep}`);
            if (c) headingSizes[h] = Math.round(Math.min(72, c * scale));
          }
        }
        const rules = [
          `${scope} :is(${BLOCKS})${keep} { font-family: ${fam} !important; font-size: ${bodyPx}px !important; line-height: ${lh} !important; letter-spacing: ${ls}em !important; word-spacing: ${ws}em !important; overflow-wrap: break-word !important; }`,
          `${scope} :is(${PROSE})${keep} { text-align: start !important;${mll ? ` max-width: ${mll}ch !important;` : ""} }`,
          `${scope} :is(${HEADS.join(", ")})${keep} { font-family: ${fam} !important; line-height: 1.3 !important; letter-spacing: ${ls}em !important; word-spacing: ${ws}em !important; overflow-wrap: break-word !important; }`,
          ...Object.entries(headingSizes).map(([h, px]) => `${scope} ${h}${keep} { font-size: ${px}px !important; }`),
          `${scope} :is(${BLOCKS}, ${HEADS.join(", ")})${keep} :is(a, span, em, strong, b, i, u, mark, abbr, cite, q, small, time, sup, sub, font) { font-family: inherit !important; letter-spacing: inherit !important; word-spacing: inherit !important; }`,
        ];
        if (colors) {
          const chrome = "nav, aside, footer, form, [role=navigation], [role=complementary], [role=contentinfo]";
          rules.push(
            // root and the containers holding the text get the same background (color only, no geometry), so
            // the reading area is one even surface instead of stripes behind each paragraph
            `${scope}, ${scope} :is(div, section, article, main, header, figure, ul, ol, dl, table, tbody, thead, tr):not(${chrome}):not(${scope} :is(${chrome}) *):has(p, li, dd, blockquote, figcaption, h1, h2, h3, h4, h5, h6) { background-color: ${colors.bg} !important; }`,
            // the block's own background too, so text in a differently coloured widget keeps its contrast
            `${scope} :is(${BLOCKS}, ${HEADS.join(", ")})${keep} { color: ${colors.text} !important; background-color: ${colors.bg} !important; }`,
            `${scope} :is(${BLOCKS}, ${HEADS.join(", ")})${keep} :is(span, em, strong, b, i, u, abbr, cite, q, small, time, font) { color: inherit !important; }`,
            `${scope} :is(${BLOCKS}, ${HEADS.join(", ")})${keep} a { color: ${colors.link} !important; text-decoration: underline !important; }`,
          );
        }
        styled = document.querySelectorAll(styledSel).length;
        if (!styled) return;
        const st = document.createElement("style");
        st.setAttribute(GEN_ATTR, "readability");
        st.setAttribute("data-wma-step", step.id);
        st.textContent = rules.join("\n");
        (document.head || document.documentElement).appendChild(st);
        step.patches.push({ kind: "insert", node: st });
      });
      if (!styled) {
        withMutation(() => undoStep(step));
        throw new ToolError("nothing_to_style", "No paragraphs, list items, table cells or headings inside that element; pass a larger ref or omit ref for the main content");
      }
      commit(step);
      const pick = (sel: string, minLen: number) => Array.from(document.querySelectorAll(sel)).filter((el) => isVisible(el) && sourceText(el).length >= minLen).slice(0, 4);
      let samples = pick(`${scope} p${keep}`, 40);
      if (!samples.length) samples = pick(`${scope} :is(${BLOCKS})${keep}`, 1);
      return {
        stepId: step.id,
        scopeRef: refFor(root),
        scope: shortDesc(root),
        styledBlocks: styled,
        sampleRefs: samples.map((el) => refFor(el)),
        applied: { fontFamily: fam, fontSize: bodyPx, lineHeight: lh, letterSpacing: ls, wordSpacing: ws, maxLineLength: mll, colors: colors ? String(a.colors) : "keep", textColor: colors ? colors.text : null, headingSizes },
      };
    },

    readability_exclude: (a) => {
      // Repair pass called by the server when bigger text would be cut off: leave those blocks (or the whole
      // narrow widget that clips them) unchanged. The patches join the readability step, so undo stays exact.
      const step = steps.find((s) => s.id === a.stepId);
      if (!step || step.tool !== "readability" || step.status !== "applied") throw new ToolError("unknown_step", "readability step not found");
      const scopePatch = step.patches.find((p) => p.kind === "attr" && p.name === SCOPE_ATTR) as { el: Element } | undefined;
      if (!scopePatch || !scopePatch.el.isConnected) throw new ToolError("stale_ref", "readability scope is gone");
      const root = scopePatch.el;
      const rootLen = Math.max(1, sourceText(root).length);
      const targets = new Set<Element>();
      for (const ref of (a.refs as string[]).slice(0, 300)) {
        let el: Element;
        try {
          el = resolve(ref);
        } catch {
          continue;
        }
        if (!root.contains(el)) continue;
        targets.add(el);
        const box = clipContainer(el, root);
        if (box && sourceText(box).length < 0.5 * rootLen) for (const x of Array.from(box.querySelectorAll(TEXT_BLOCK_SEL)).slice(0, 200)) targets.add(x);
      }
      let excluded = 0;
      withMutation(() => {
        for (const el of targets) {
          if (el.hasAttribute(RX_ATTR)) continue;
          setAttr(step, el, RX_ATTR, "1");
          excluded++;
        }
      });
      return { excluded, refs: Array.from(targets).slice(0, 300).map((el) => refFor(el)), styledBlocks: document.querySelectorAll(readSelectors(step.id).styledSel).length };
    },

    add_labels: (a) => {
      const items = (a.items as { ref: string; text: string }[]).map((x) => ({ el: resolve(x.ref), text: String(x.text).slice(0, 1000) }));
      const step = newStep(a.txId, "add_labels");
      withMutation(() => {
        for (const { el, text } of items) {
          // A new unit-price comparison replaces earlier computed unit-price labels on the same item (e.g. per oz,
          // then "per 100g instead"), journaled so undo brings the old ones back.
          if (a.nearPrice === true) el.querySelectorAll(`[${GEN_ATTR}=label][data-wma-kind=unit-price]`).forEach((old) => removeNode(step, old));
          const span = document.createElement("span");
          span.setAttribute(GEN_ATTR, "label");
          if (a.nearPrice === true) span.setAttribute("data-wma-kind", "unit-price");
          span.setAttribute("data-wma-step", step.id);
          span.textContent = text;
          span.setAttribute("title", "Added by webpage agent (computed, not from the site)");
          span.style.cssText = "display:inline-block;margin:4px 0;padding:2px 6px;border-radius:4px;background:#1f3a8a;color:#fff;font:600 12px/1.4 system-ui,sans-serif;";
          const tag = el.tagName;
          // Computed unit prices go right after the live price (block-level line), not at the end of a tall card.
          const priceEl = a.nearPrice === true && tag !== "TR" ? extractPrice(el).el : undefined;
          const priceLine = priceEl && priceEl !== el && el.contains(priceEl) ? closestBlock(priceEl, el) : null;
          if (priceLine) insert(step, span, priceLine, priceLine === el ? "beforeend" : "afterend");
          else if (tag === "TR") {
            const cell = el.lastElementChild || el;
            insert(step, span, cell, "beforeend");
          } else if (/^(IMG|BR|HR|TABLE|TBODY|THEAD|UL|OL|DL)$/.test(tag)) insert(step, span, el, "afterend");
          else insert(step, span, el, "beforeend");
        }
      });
      commit(step);
      return { stepId: step.id, labeled: items.length };
    },

    reorder_group: (a) => {
      const g = resolveGroup(a.groupRef);
      const ordered = (a.orderedRefs as string[]).map(resolve);
      if (ordered.length !== g.items.length || new Set(ordered).size !== ordered.length || !ordered.every((e) => g.items.includes(e))) {
        throw new ToolError("invalid_permutation", `orderedRefs must be a complete permutation of the ${g.items.length} group items`);
      }
      const step = newStep(a.txId, "reorder_group");
      withMutation(() => {
        const prev = Array.from(g.parent.childNodes);
        const itemSet = new Set<Node>(g.items);
        let k = 0;
        const next = prev.map((n) => (itemSet.has(n) ? ordered[k++]! : n));
        for (const n of next) g.parent.appendChild(n);
        step.patches.push({ kind: "order", parent: g.parent, prev, next });
        g.items = ordered;
      });
      commit(step);
      return { stepId: step.id, reordered: ordered.length };
    },

    render_table: (a) => {
      const anchor = resolve(a.anchorRef);
      const cols = (a.columns as { key: string; label: string }[]).slice(0, 10);
      const rows = (a.rows as Record<string, { text: string; href?: string } | null>[]).slice(0, 300);
      const step = newStep(a.txId, "render_table");
      let tableRef: string | null = null;
      withMutation(() => {
        const wrap = document.createElement("section");
        wrap.setAttribute(GEN_ATTR, "table");
        wrap.setAttribute("data-wma-step", step.id);
        wrap.style.cssText = "margin:16px 0;padding:12px;border:2px solid #1f3a8a;border-radius:8px;background:#fff;color:#111;font:14px/1.45 system-ui,sans-serif;overflow-x:auto;";
        const h = document.createElement("div");
        h.style.cssText = "font-weight:700;margin-bottom:8px;color:#1f3a8a";
        h.textContent = String(a.caption || "Generated table").slice(0, 160);
        wrap.appendChild(h);
        const table = document.createElement("table");
        table.style.cssText = "border-collapse:collapse;width:100%;";
        const thead = document.createElement("thead");
        const hr = document.createElement("tr");
        for (const c of cols) {
          const th = document.createElement("th");
          th.textContent = String(c.label).slice(0, 60);
          th.style.cssText = "text-align:left;border-bottom:2px solid #1f3a8a;padding:4px 8px;background:#eef2ff;color:#111";
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tb = document.createElement("tbody");
        for (const r of rows) {
          const tr = document.createElement("tr");
          for (const c of cols) {
            const td = document.createElement("td");
            td.style.cssText = "border-bottom:1px solid #ddd;padding:4px 8px;vertical-align:top;color:#111";
            const cell = r[c.key];
            if (cell && cell.href) {
              let ok = false;
              try {
                ok = /^https?:$/.test(new URL(cell.href).protocol);
              } catch {
                ok = false;
              }
              if (ok) {
                const link = document.createElement("a");
                link.href = cell.href;
                link.rel = "noopener noreferrer nofollow";
                link.textContent = String(cell.text).slice(0, 200);
                td.appendChild(link);
              } else td.textContent = String(cell.text).slice(0, 200);
            } else td.textContent = cell ? String(cell.text).slice(0, 300) : "unknown";
            tr.appendChild(td);
          }
          tb.appendChild(tr);
        }
        table.appendChild(tb);
        wrap.appendChild(table);
        const note = document.createElement("div");
        note.style.cssText = "margin-top:6px;font-size:12px;color:#444";
        note.textContent = String(a.note || "Built by the webpage agent from content on this page. Original content is unchanged.").slice(0, 300);
        wrap.appendChild(note);
        insert(step, wrap, anchor, a.position === "after" ? "afterend" : "beforebegin");
        tableRef = `e_${generation}_${++refCounter}`;
        refs.set(tableRef, wrap);
        elToRef.set(wrap, tableRef);
      });
      commit(step);
      return { stepId: step.id, tableRef, rows: rows.length };
    },

    find_unit_values: (a) => {
      // Read-only: elements holding a currency amount or measurement, with the matched value texts.
      const root = a.ref ? resolve(a.ref) : document.body;
      let only: Set<Element> | null = null;
      const missing: string[] = [];
      if (Array.isArray(a.refs)) {
        only = new Set();
        for (const r of (a.refs as unknown[]).slice(0, 300)) {
          try {
            only.add(resolve(r));
          } catch {
            missing.push(String(r).slice(0, 40));
          }
        }
      }
      const res = valueScan(root, Math.max(1, Math.min(Number(a.limit) || 300, 300)), only);
      return {
        page: { lang: clean(document.documentElement.getAttribute("lang"), 20) || null, hostname: location.hostname, path: location.pathname.slice(0, 200) },
        ...res,
        missing,
      } as Json;
    },

    insert_conversions: (a) => {
      // One agent-marked span per value element, right after it (inline) or as its last child (block).
      const items = (a.items as { ref: string; text: string; title?: string }[]).slice(0, 300).map((x) => ({ el: resolve(x.ref), ref: String(x.ref), text: String(x.text).slice(0, 400), title: String(x.title ?? "").slice(0, 400) }));
      const step = newStep(a.txId, "convert_units");
      withMutation(() => {
        for (const it of items) {
          const span = document.createElement("span");
          span.setAttribute(GEN_ATTR, CONVERSION);
          span.setAttribute("data-wma-step", step.id);
          span.setAttribute("data-wma-for", it.ref);
          span.textContent = it.text;
          if (it.title) span.setAttribute("title", it.title);
          span.style.cssText = "display:inline-block;margin:0 4px 0 6px;padding:0 5px;border-radius:4px;background:#e8eefc;color:#1f3a8a;font:600 12px/1.6 system-ui,sans-serif;letter-spacing:normal;text-transform:none;text-decoration:none;white-space:normal;max-width:100%;box-sizing:border-box;vertical-align:middle;";
          insert(step, span, it.el, getComputedStyle(it.el).display.startsWith("inline") ? "afterend" : "beforeend");
        }
      });
      commit(step);
      return { stepId: step.id, inserted: items.length };
    },

    filter_group: (a) => {
      const g = resolveGroup(a.groupRef);
      const keep = new Set((a.visibleRefs as string[]).map(resolve));
      for (const k of keep) if (!g.items.includes(k)) throw new ToolError("invalid_args", "visibleRefs must be items of the group");
      const toHide = g.items.filter((i) => !keep.has(i) && isVisible(i));
      const step = newStep(a.txId, "filter_group");
      withMutation(() => {
        for (const el of toHide) {
          setAttr(step, el, HIDDEN_ATTR, "1");
          setStyle(step, el as HTMLElement, "display", "none", "important");
        }
      });
      commit(step);
      return { stepId: step.id, shown: keep.size, hidden: toHide.length, total: g.items.length };
    },

    replace_text: (a) => {
      const root = a.ref ? resolve(a.ref) : document.body;
      const find = String(a.find ?? "");
      if (!find.trim()) throw new ToolError("invalid_args", "find is empty");
      const replacement = String(a.replace ?? "");
      const regex = a.regex === true;
      const re = buildPattern(find, regex, a.caseSensitive !== false);
      const max = Math.max(1, Math.min(Number(a.maxReplacements) || 500, 5000));
      const nodes = textNodesUnder(root);
      const offs: number[] = [];
      let full = "";
      for (const n of nodes) {
        offs.push(full.length);
        full += n.nodeValue || "";
      }
      const hits: { s: number; e: number; rep: string }[] = [];
      let m: RegExpExecArray | null;
      re.lastIndex = 0;
      while ((m = re.exec(full)) && hits.length < max) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const rep = regex ? m[0].replace(new RegExp(re.source, re.flags.replace("g", "")), replacement) : replacement;
        hits.push({ s: m.index, e: m.index + m[0].length, rep });
      }
      if (!hits.length) {
        const ci = a.caseSensitive !== false && countMatches(root, buildPattern(find, regex, false)) > 0;
        throw new ToolError("not_found", `No text matching ${JSON.stringify(find.slice(0, 80))} in ${root === document.body ? "the page" : "that element"}${ci ? " (it matches case-insensitively; retry with caseSensitive:false)" : ""}. Use find_elements/read_text to get the exact wording.`);
      }
      const nodeAt = (pos: number) => {
        let lo = 0, hi = offs.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (offs[mid]! <= pos) lo = mid;
          else hi = mid - 1;
        }
        return lo;
      };
      const step = newStep(a.txId, "replace_text");
      const samples: Json[] = hits.slice(0, 5).map((h) => ({ before: clean(full.slice(Math.max(0, h.s - 40), h.e + 40), 200), replacedWith: h.rep.slice(0, 200) }));
      withMutation(() => {
        for (let k = hits.length - 1; k >= 0; k--) {
          const h = hits[k]!;
          const i = nodeAt(h.s);
          const j = nodeAt(h.e - 1);
          const ni = nodes[i]!;
          const cur = ni.nodeValue || "";
          if (i === j) {
            setText(step, ni, cur.slice(0, h.s - offs[i]!) + h.rep + cur.slice(h.e - offs[i]!));
            continue;
          }
          setText(step, ni, cur.slice(0, h.s - offs[i]!) + h.rep);
          for (let x = i + 1; x < j; x++) setText(step, nodes[x]!, "");
          const nj = nodes[j]!;
          setText(step, nj, (nj.nodeValue || "").slice(h.e - offs[j]!));
        }
      });
      commit(step);
      return { stepId: step.id, replaced: hits.length, truncatedAtMax: hits.length >= max, samples };
    },

    set_text: (a) => {
      const el = resolve(a.ref);
      const step = newStep(a.txId, "set_text");
      withMutation(() => replaceChildren(step, el, [document.createTextNode(String(a.text ?? ""))]));
      commit(step);
      return { stepId: step.id };
    },

    set_html: (a) => {
      const el = resolve(a.ref);
      const step = newStep(a.txId, "set_html");
      const nodes = parseHtml(String(a.html ?? ""));
      withMutation(() => replaceChildren(step, el, nodes));
      commit(step);
      return { stepId: step.id, childRefs: nodes.filter((n) => n.nodeType === 1).slice(0, 30).map((n) => refFor(n as Element)) };
    },

    insert_html: (a) => {
      const anchor = resolve(a.anchorRef);
      const nodes = parseHtml(String(a.html ?? ""));
      if (!nodes.length) throw new ToolError("invalid_args", "html produced no nodes");
      const pos = String(a.position || "after");
      const parent = pos === "before" || pos === "after" ? anchor.parentNode : anchor;
      if (!parent) throw new ToolError("invalid_args", "anchor has no parent");
      const ref = pos === "before" ? anchor : pos === "after" ? anchor.nextSibling : pos === "prepend" ? anchor.firstChild : null;
      const step = newStep(a.txId, "insert_html");
      withMutation(() => {
        for (const n of nodes) {
          parent.insertBefore(n, ref);
          step.patches.push({ kind: "insert", node: n as ChildNode });
        }
      });
      commit(step);
      return { stepId: step.id, insertedRefs: nodes.filter((n) => n.nodeType === 1).slice(0, 30).map((n) => refFor(n as Element)) };
    },

    add_summary: (a) => {
      // Text only: items are rendered with textContent; the model never supplies HTML or CSS here.
      const heading = clean(String(a.heading ?? ""), 60) || "Summary";
      const items = (Array.isArray(a.items) ? (a.items as { kind?: unknown; text?: unknown }[]) : [])
        .slice(0, 30)
        .map((x) => ({ kind: x && x.kind === "li" ? "li" : "p", text: clean(String((x && x.text) ?? ""), 1500) }))
        .filter((x) => x.text);
      if (!items.length) throw new ToolError("invalid_args", "summary text is empty");
      const anchor = a.anchorRef ? resolve(a.anchorRef) : null;
      if (anchor && isGenerated(anchor)) throw new ToolError("invalid_args", "anchorRef is agent-generated content");
      const step = newStep(a.txId, "add_summary");
      const rejected: { placement: string; reason: string }[] = [];
      let chosen: { place: Placement; box: HTMLElement; before: LayoutMetrics; after: LayoutMetrics } | null = null;
      for (const place of summaryPlacements(anchor)) {
        const why = unsuitableParent(place.parent);
        if (why) {
          rejected.push({ placement: place.label, reason: why });
          continue;
        }
        const before = layoutMetrics(place.parent, null);
        const box = buildSummary(step.id, heading, items, place.parent);
        withMutation(() => place.parent.insertBefore(box, place.before && place.before.parentNode === place.parent ? place.before : null));
        const after = layoutMetrics(place.parent, box);
        const problems = layoutProblems(before, after);
        if (problems.length) {
          // layout guard: take it out again and try the next placement
          withMutation(() => box.remove());
          rejected.push({ placement: place.label, reason: problems.join("; ") });
          continue;
        }
        step.patches.push({ kind: "insert", node: box });
        chosen = { place, box, before, after };
        break;
      }
      if (!chosen) {
        const why = rejected.map((r) => `${r.placement}: ${r.reason}`).join(" | ") || "no candidate placement found";
        throw new ToolError("layout_rejected", `No placement kept the page layout intact, so nothing was added (${why}). Pass anchorRef = an element inside the article body (e.g. its first paragraph).`.slice(0, 480));
      }
      commit(step);
      const summaryRef = `e_${generation}_${++refCounter}`;
      refs.set(summaryRef, chosen.box);
      elToRef.set(chosen.box, summaryRef);
      const b = chosen.place.before;
      return {
        stepId: step.id,
        summaryRef,
        placement: { label: chosen.place.label, container: shortDesc(chosen.place.parent), before: b ? shortDesc(b) : null },
        rejected,
        layoutBefore: chosen.before as unknown as Json,
        layoutAfter: chosen.after as unknown as Json,
      };
    },

    remove_elements: (a) => {
      const els = (a.refs as string[]).map(resolve);
      const step = newStep(a.txId, "remove_elements");
      withMutation(() => {
        for (const el of els) if (el.isConnected) removeNode(step, el);
      });
      commit(step);
      return { stepId: step.id, removed: els.length };
    },

    set_attributes: (a) => {
      const el = resolve(a.ref);
      const attrs = a.attributes as Record<string, string | null>;
      const step = newStep(a.txId, "set_attributes");
      withMutation(() => {
        for (const [k, v] of Object.entries(attrs)) {
          try {
            setAttr(step, el, k, v === null ? null : String(v));
          } catch (e) {
            undoStep(step);
            throw new ToolError("invalid_args", `attribute ${k}: ${String((e as Error).message).slice(0, 100)}`);
          }
        }
      });
      commit(step);
      return { stepId: step.id, set: Object.keys(attrs).length };
    },

    block_ads: (a) => {
      const step = newStep(a.txId, "block_ads");
      const blocked: Json[] = [];
      withMutation(() => {
        const st = document.createElement("style");
        st.setAttribute(GEN_ATTR, "adblock");
        st.textContent =
          `${AD_SELECTORS.join(",\n")} { display: none !important; }\n` +
          `[${BLOCK_ATTR}] { display: none !important; }\n` +
          // popups often lock scrolling and blur the page behind them
          `html, body { overflow: auto !important; overflow-y: auto !important; }\n` +
          `body > *:not([${BLOCK_ATTR}]) { filter: none !important; }\n`;
        (document.head || document.documentElement).appendChild(st);
        step.patches.push({ kind: "insert", node: st });
        sweepPopups((el, why) => {
          if (blocked.length < 40) blocked.push({ ...describe(el, 80), why });
          setAttr(step, el, BLOCK_ATTR, "1");
        });
        collapseAdWrappers((el) => setAttr(step, el, BLOCK_ATTR, "1"));
        // keep blocking popups that appear later (timers, scroll triggers). Late hits use the same
        // attribute but are not journaled individually: undoing this step removes the stylesheet,
        // which un-hides them, and the observer stops once the stylesheet is gone.
        if (a.watch !== false) {
          adObserver?.disconnect();
          let pending = false;
          adObserver = new MutationObserver(() => {
            if (!st.isConnected) {
              adObserver?.disconnect();
              adObserver = null;
              return;
            }
            if (pending) return;
            pending = true;
            setTimeout(() => {
              pending = false;
              if (!st.isConnected) return;
              withMutation(() => {
                sweepPopups((el) => el.setAttribute(BLOCK_ATTR, "late"));
                collapseAdWrappers((el) => el.setAttribute(BLOCK_ATTR, "late"));
              });
            }, 250);
          });
          adObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open"] });
        }
      });
      commit(step);
      const adSlots = AD_SELECTORS.reduce((n, sel) => {
        try {
          return n + document.querySelectorAll(sel).length;
        } catch {
          return n;
        }
      }, 0);
      const stillVisible = blocked.filter((b) => {
        const el = refs.get(String((b as any).ref));
        return el ? isVisible(el) : false;
      }).length;
      return { stepId: step.id, popupsBlocked: step.patches.length - 1, adSlotsHidden: adSlots, watching: a.watch !== false, stillVisible, blocked };
    },

    set_page_background: (a) => {
      // Sites often paint full-width opaque wrappers (main, footer) over <body>, so recoloring body alone
      // shows only the edges. Recolor html, body and every visible in-flow layer that spans the page width.
      const color = String(a.color ?? "");
      const step = newStep(a.txId, "set_page_background");
      const layers: Element[] = [document.documentElement, document.body];
      for (const el of Array.from(document.body.querySelectorAll("*"))) {
        if (el.closest("[" + GEN_ATTR + "]")) continue;
        const cs = getComputedStyle(el);
        if (cs.position === "fixed" || cs.position === "absolute" || cs.display === "none" || cs.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.width < innerWidth * 0.9 || r.height < 150) continue;
        const m = cs.backgroundColor.match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const alpha = (m[1] ?? "").split(/[\s,\/]+/).filter(Boolean)[3];
        if (alpha !== undefined && Number(alpha.replace("%", "")) / (alpha.endsWith("%") ? 100 : 1) < 0.5) continue;
        layers.push(el);
      }
      withMutation(() => {
        for (const el of layers) setStyle(step, el as HTMLElement, "background-color", color, "important");
      });
      if (!step.patches.some((p) => p.kind === "style" && (p as { next?: string }).next)) {
        withMutation(() => undoStep(step));
        throw new ToolError("invalid_style", "The browser rejected the color: " + color);
      }
      commit(step);
      const label = (el: Element) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof (el as HTMLElement).className === "string" && (el as HTMLElement).className.trim() ? "." + (el as HTMLElement).className.trim().split(/\s+/)[0] : "");
      return { stepId: step.id, layers: layers.length, recolored: layers.slice(0, 20).map(label) };
    },

    add_css: (a) => {
      const st = document.createElement("style");
      st.setAttribute(GEN_ATTR, "css");
      st.textContent = String(a.css ?? "");
      const step = newStep(a.txId, "add_css");
      withMutation(() => {
        (document.head || document.documentElement).appendChild(st);
        step.patches.push({ kind: "insert", node: st });
      });
      commit(step);
      return { stepId: step.id, rules: st.sheet ? st.sheet.cssRules.length : null };
    },

    reduce_motion: (a) => reduceMotion(a.ref ? resolve(a.ref) : document.documentElement, a.txId),

    read_text: (a) => {
      const el = a.ref ? resolve(a.ref) : document.body;
      const raw = typeof (el as HTMLElement).innerText === "string" ? (el as HTMLElement).innerText : el.textContent || "";
      const text = raw.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
      const offset = Math.max(0, Number(a.offset) || 0);
      const limit = Math.max(100, Math.min(Number(a.limit) || 8000, 30000));
      const part = text.slice(offset, offset + limit);
      return { text: part, offset, total: text.length, nextOffset: offset + part.length < text.length ? offset + part.length : null };
    },

    collect_text_segments: (a) => {
      // Visible text nodes (main frame) in scope, for translate_page. Read-only: remembers the nodes in the
      // closure so apply_text_segments can write by segment id; the page never sees ids or node handles.
      const root = a.ref ? resolve(a.ref) : document.body;
      if (root.closest(`[${GEN_ATTR}]`)) throw new ToolError("invalid_args", "That element is agent-generated content");
      // A page-wide opt-out on <html>/<body> targets automatic browser translation, not an explicit user request;
      // markers on elements inside the page (brand names, code samples) are always respected.
      const marker = root.closest('[translate="no" i], .notranslate');
      if ((marker && marker !== document.body && marker !== document.documentElement) || NO_TRANSLATE_TAGS.has(root.localName) || (root as HTMLElement).isContentEditable)
        throw new ToolError("excluded", "That element is marked as not translatable (translate=no, notranslate, code or a form field)");
      const maxSegments = clampInt(a.maxSegments, 1, 2000, 800);
      const maxChars = clampInt(a.maxChars, 50, 2000, 1000);
      const maxTotal = clampInt(a.maxTotalChars, 500, 300000, 60000);
      const maxNodeChars = maxChars * 8;
      const to = String(a.to ?? "").slice(0, 40);
      const skipped = { excludedSubtrees: 0, hiddenSubtrees: 0, hiddenText: 0, generatedSubtrees: 0, noLetters: 0, tooLongNodes: 0, alreadyTranslated: 0 };
      let iframes = 0, shadowRoots = 0;
      const col: TextCollection = { id: `tc_${generation}_${++collectionCounter}`, root, nodes: [], values: [], parts: [], lead: [], trail: [], anchors: anchorsIn(root) };
      const segments: Json[] = [];
      let segCount = 0, total = 0, notCollected = 0, walkTruncated = false, visited = 0;
      const visibility = new Map<Element, boolean>();
      const textHidden = (p: Element) => {
        let h = visibility.get(p);
        if (h === undefined) visibility.set(p, (h = getComputedStyle(p).visibility !== "visible"));
        return h;
      };
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(n: Node) {
          if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
          const el = n as Element;
          if (el.shadowRoot) shadowRoots++;
          if (el.localName === "iframe" || el.localName === "frame") iframes++;
          let why: keyof typeof skipped | null = null;
          if (el.hasAttribute(GEN_ATTR)) why = "generatedSubtrees";
          else if (excludedFromTranslation(el)) why = "excludedSubtrees";
          else if (noBox(el)) why = "hiddenSubtrees";
          if (!why) return NodeFilter.FILTER_SKIP;
          skipped[why]++;
          return NodeFilter.FILTER_REJECT;
        },
      });
      let n: Node | null;
      while ((n = tw.nextNode())) {
        if (++visited > 100000) {
          walkTruncated = true;
          break;
        }
        const t = n as Text;
        const raw = t.nodeValue || "";
        if (!HAS_LETTER.test(raw)) {
          if (raw.trim()) skipped.noLetters++;
          continue;
        }
        const p = t.parentElement;
        if (p && textHidden(p)) {
          skipped.hiddenText++;
          continue;
        }
        const done = translatedNodes.get(t);
        if (done && done.to === to && done.value === raw) {
          skipped.alreadyTranslated++;
          continue;
        }
        const lead = raw.match(/^\s*/)![0];
        const trail = raw.slice(lead.length).match(/\s*$/)![0];
        const core = raw.slice(lead.length, raw.length - trail.length).replace(/[ \t\n\r\f]+/g, " ");
        if (core.length > maxNodeChars) {
          skipped.tooLongNodes++;
          continue;
        }
        const parts = splitParts(core, maxChars);
        const letterParts = parts.filter((x) => HAS_LETTER.test(x));
        const need = letterParts.reduce((s, x) => s + x.length, 0);
        if (segCount + letterParts.length > maxSegments || total + need > maxTotal) {
          notCollected++;
          continue;
        }
        const idx = col.nodes.length;
        col.nodes.push(t);
        col.values.push(raw);
        col.parts.push(parts);
        col.lead.push(lead);
        col.trail.push(trail);
        parts.forEach((x, i) => {
          // letterless parts of a split node stay as they are; they are listed so the server knows the whole node
          if (HAS_LETTER.test(x)) segments.push({ id: `${idx}.${i}`, text: x });
          else segments.push({ id: `${idx}.${i}`, text: x, fixed: true });
        });
        segCount += letterParts.length;
        total += need;
      }
      latestCollection = col;
      return {
        collectionId: col.id,
        scope: root === document.body ? "page" : shortDesc(root),
        segments,
        nodes: col.nodes.length,
        chars: total,
        skipped,
        truncated: { textNodesNotCollected: notCollected, walkTruncated, limits: { maxSegments, maxChars, maxTotalChars: maxTotal } },
        unsupported: { iframes, shadowRoots },
        links: col.anchors.length,
      } as Json;
    },

    apply_text_segments: (a) => {
      const cid = String(a.collectionId ?? "");
      if (!/^tc_[a-z0-9]+_\d+$/.test(cid)) throw new ToolError("invalid_args", "Malformed collectionId");
      if (cid.split("_")[1] !== generation) throw new ToolError("stale_collection", "Collection belongs to an older document; collect again");
      const col = latestCollection;
      if (!col || col.id !== cid) throw new ToolError("stale_collection", "Collection is no longer current; collect again");
      if (!col.root.isConnected) throw new ToolError("stale_collection", "Translated scope is no longer in the document");
      const byNode = new Map<number, Map<number, string>>();
      for (const it of ((a.items as { id: string; text: string }[]) || []).slice(0, 5000)) {
        const m = /^(\d{1,6})\.(\d{1,3})$/.exec(String(it?.id ?? ""));
        const idx = m ? Number(m[1]) : -1;
        const part = m ? Number(m[2]) : -1;
        if (!m || idx >= col.nodes.length || part >= col.parts[idx]!.length) throw new ToolError("invalid_args", `Unknown segment id ${String(it?.id).slice(0, 20)} for this collection`);
        if (typeof it.text !== "string" || it.text.length > 20000) throw new ToolError("invalid_args", "Segment text must be a string of at most 20000 chars");
        if (!byNode.has(idx)) byNode.set(idx, new Map());
        byNode.get(idx)!.set(part, it.text);
      }
      const lang = typeof a.lang === "string" && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,2}$/.test(a.lang) ? a.lang : null;
      const langEl = col.root === document.body ? document.documentElement : col.root;
      const step = newStep(a.txId, "translate_page");
      const written: number[] = [];
      const changedOnPage: number[] = [];
      withMutation(() => {
        for (const [idx, tr] of byNode) {
          const node = col.nodes[idx]!;
          if (!node.isConnected || node.nodeValue !== col.values[idx]) {
            changedOnPage.push(idx);
            continue;
          }
          const text = col.parts[idx]!.map((p, i) => tr.get(i) ?? p).join(" ");
          setText(step, node, col.lead[idx] + text + col.trail[idx]);
          translatedNodes.set(node, { value: node.nodeValue || "", to: String(a.to ?? "").slice(0, 40) });
          written.push(idx);
        }
        if (lang && written.length && langEl.getAttribute("lang") !== lang) setAttr(step, langEl, "lang", lang);
      });
      // Nodes whose every lettered part came back unchanged (names, brands) count as done for a repeat call.
      const same = new Map<number, Set<number>>();
      for (const id of ((a.same as string[]) || []).slice(0, 5000)) {
        const m = /^(\d{1,6})\.(\d{1,3})$/.exec(String(id));
        if (!m || Number(m[1]) >= col.nodes.length) continue;
        if (!same.has(Number(m[1]))) same.set(Number(m[1]), new Set());
        same.get(Number(m[1]))!.add(Number(m[2]));
      }
      for (const [idx, parts] of same) {
        const node = col.nodes[idx]!;
        const lettered = col.parts[idx]!.map((p, i) => (HAS_LETTER.test(p) ? i : -1)).filter((i) => i >= 0);
        if (!byNode.has(idx) && node.nodeValue === col.values[idx] && lettered.every((i) => parts.has(i))) translatedNodes.set(node, { value: col.values[idx]!, to: String(a.to ?? "").slice(0, 40) });
      }
      commit(step);
      return { stepId: step.id, written, changedOnPage, lang: lang && written.length ? lang : null, langOn: langEl.localName };
    },

    tag_target: (a) => {
      const el = resolve(a.ref);
      const token = `t${generation}${++targetCounter}`;
      withMutation(() => el.setAttribute("data-wma-target", token));
      return { selector: `[data-wma-target="${token}"]`, token, tag: el.tagName.toLowerCase(), text: visibleText(el, 80) };
    },

    clear_target: (a) => {
      const el = document.querySelector(`[data-wma-target="${String(a.token).replace(/[^a-z0-9]/gi, "")}"]`);
      if (el) withMutation(() => el.removeAttribute("data-wma-target"));
      return { cleared: !!el };
    },

    observe: (a) => {
      // Raw observations for server-side verification. No judgement here.
      const out: Json[] = [];
      for (const q of (a.queries as Record<string, any>[]).slice(0, 50)) {
        try {
          if (q.type === "element") {
            const el = resolve(q.ref);
            const cs = getComputedStyle(el);
            const labels = Array.from(el.querySelectorAll(`[${GEN_ATTR}=label]`)).map((s) => s.textContent || "");
            const sib = el.nextElementSibling;
            if (sib && sib.getAttribute(GEN_ATTR) === "label") labels.push(sib.textContent || "");
            const style: Record<string, string> = {};
            for (const p of (q.styles as string[] | undefined) || []) style[p] = cs.getPropertyValue(p);
            out.push({ ok: true, visible: isVisible(el), connected: el.isConnected, fpNow: fingerprint(el), fpOriginal: originalFp.get(el) ?? null, labels, style, contrast: Math.round(contrast(el) * 100) / 100 });
          } else if (q.type === "group") {
            const g = resolveGroup(q.groupRef);
            const domOrder = Array.from(g.parent.children).filter((c) => g.items.includes(c) || g.originalOrder.includes(c));
            out.push({
              ok: true,
              order: domOrder.map((e) => refFor(e)),
              visible: domOrder.map((e) => isVisible(e)),
              fields: q.fields ? domOrder.map((e) => Object.fromEntries((q.fields as any[]).map((f) => [f.name, extractField(e, f.kind, f.hint || "").value]))) : null,
              linksNow: g.originalOrder.map((i) => Array.from(i.querySelectorAll("a[href]")).filter((x) => !isGenerated(x)).map((x) => x.getAttribute("href")).join("|")),
              linksOriginal: g.links,
              fpChanged: g.originalOrder.filter((i) => fingerprint(i) !== originalFp.get(i)).length,
            });
          } else if (q.type === "count") {
            const root = q.ref ? resolve(q.ref) : document.body;
            out.push({ ok: true, count: countMatches(root, buildPattern(String(q.needle || ""), q.regex === true, q.caseSensitive !== false)) });
          } else if (q.type === "attrs") {
            const el = resolve(q.ref);
            out.push({ ok: true, attrs: Object.fromEntries(((q.names as string[]) || []).slice(0, 40).map((n) => [n, el.getAttribute(n)])) });
          } else if (q.type === "text") {
            const el = q.ref ? resolve(q.ref) : document.body;
            out.push({ ok: true, text: clean(sourceText(el), 20000) });
          } else if (q.type === "segments") {
            // current values of a translate_page collection's text nodes and link targets, for verification
            const col = latestCollection;
            if (!col || col.id !== q.collectionId) throw new ToolError("stale_collection", "Collection is no longer current");
            const langEl = col.root === document.body ? document.documentElement : col.root;
            const live = col.anchors.filter((x) => x.el.isConnected);
            out.push({
              ok: true,
              values: col.nodes.map((t) => (t.isConnected ? t.nodeValue ?? "" : null)),
              lang: langEl.getAttribute("lang"),
              links: { checked: live.length, changed: live.filter((x) => x.el.getAttribute("href") !== x.href).length },
            });
          } else if (q.type === "table") {
            const el = resolve(q.ref);
            const rows = Array.from(el.querySelectorAll("tbody tr")).map((tr) => Array.from(tr.children).map((td) => ({ text: td.textContent || "", href: td.querySelector("a")?.getAttribute("href") ?? null })));
            out.push({ ok: true, visible: isVisible(el), rows });
          } else if (q.type === "summary") {
            const el = resolve(q.ref);
            out.push({
              ok: true,
              kind: el.getAttribute(GEN_ATTR),
              visible: isVisible(el),
              heading: el.querySelector("[data-wma-part=heading]")?.textContent ?? null,
              items: Array.from(el.querySelectorAll("[data-wma-part=item]")).map((n) => ({ kind: n.tagName === "LI" ? "li" : "p", text: n.textContent || "" })),
              note: el.querySelector("[data-wma-part=note]")?.textContent ?? null,
            });
          } else if (q.type === "layout") {
            const el = resolve(q.ref);
            out.push({ ok: true, metrics: el.parentElement ? (layoutMetrics(el.parentElement, el) as unknown as Json) : null });
          } else if (q.type === "page") {
            const main = mainContent();
            const navs = Array.from(document.querySelectorAll("nav, [role=navigation]"));
            out.push({ ok: true, mainVisible: main ? isVisible(main) : null, mainFp: main ? fingerprint(main) : null, navVisible: navs.map(isVisible), h1Visible: Array.from(document.querySelectorAll("h1")).map(isVisible), externalMutations, generation });
          } else if (q.type === "motion") {
            out.push({ ok: true, ...(motionCounts(q.ref ? resolve(q.ref) : document.documentElement) as Record<string, Json>) });
          } else if (q.type === "at_point") {
            // what is drawn at a viewport point (used to name regions that still change between screenshots)
            const el = document.elementFromPoint(Number(q.x) || 0, Number(q.y) || 0);
            if (!el) out.push({ ok: false, error: "nothing_there" });
            else {
              const img = el.tagName === "CANVAS" ? canvasImg.get(el as HTMLCanvasElement) : undefined;
              const target = img ?? el;
              const box = target.closest("iframe, canvas, video, img, svg, picture") ?? target;
              out.push({ ok: true, frozenImageFrame: !!img, ref: refFor(box), tag: box.tagName.toLowerCase(), desc: shortDesc(box), text: visibleText(box, 60) });
            }
          } else if (q.type === "text_clipping") {
            const root = q.ref ? resolve(q.ref) : mainContent() || document.body;
            const known = new Set<string>(Array.isArray(q.known) ? (q.known as unknown[]).slice(0, 1000).map(String) : []);
            out.push({ ok: true, ...measureClipping(root, known, Math.max(1, Math.min(Number(q.cap) || 300, 300))) });
          } else out.push({ ok: false, error: "unknown query" });
        } catch (e) {
          out.push({ ok: false, error: (e as ToolError).code || "error", message: String((e as Error).message).slice(0, 200) });
        }
      }
      return out as Json;
    },

    step_status: (a) => {
      // Are this run's changes still present? Detects framework re-renders that replaced our nodes.
      return (a.stepIds as string[]).map((id) => {
        const s = steps.find((x) => x.id === id);
        if (!s) return { stepId: id, intact: false, reason: "unknown step" };
        if (s.status === "undone") return { stepId: id, intact: false, reason: "undone" };
        for (const p of s.patches) {
          if (p.kind === "style" && !p.el.isConnected && detachedByUs(p.el)) continue;
          if (p.kind === "style" && (!p.el.isConnected || p.el.style.getPropertyValue(p.prop) !== p.next)) return { stepId: id, intact: false, reason: "styled element replaced or changed by the page" };
          if (p.kind === "insert" && !p.node.isConnected && !detachedByUs(p.node)) return { stepId: id, intact: false, reason: "inserted node removed by the page" };
          if (p.kind === "attr" && !p.el.isConnected && !detachedByUs(p.el)) return { stepId: id, intact: false, reason: "element replaced by the page" };
          if (p.kind === "text" && !detachedByUs(p.node) && (!p.node.isConnected || p.node.nodeValue !== p.next)) return { stepId: id, intact: false, reason: "edited text replaced by the page" };
          if (p.kind === "children" && !p.el.isConnected && !detachedByUs(p.el)) return { stepId: id, intact: false, reason: "edited element replaced by the page" };
          if (p.kind === "custom") {
            let ok = false;
            try {
              ok = p.intact();
            } catch {
              ok = false;
            }
            if (!ok) return { stepId: id, intact: false, reason: `${p.label} no longer in effect (changed by the page)` };
          }
          if (p.kind === "order") {
            const cur = Array.from(p.parent.childNodes);
            if (!p.parent.isConnected || cur.length !== p.next.length || cur.some((n, i) => n !== p.next[i])) return { stepId: id, intact: false, reason: "list re-rendered by the page" };
          }
        }
        return { stepId: id, intact: true };
      }) as Json;
    },

    undo_steps: (a) => {
      const ids: string[] = a.stepIds;
      const results: Json[] = [];
      withMutation(() => {
        for (const id of ids.slice().reverse()) {
          const s = steps.find((x) => x.id === id);
          if (!s) {
            results.push({ stepId: id, ok: false, conflicts: ["unknown step (page reloaded?)"] });
            continue;
          }
          if (s.status === "undone") {
            results.push({ stepId: id, ok: true, conflicts: ["already undone"] });
            continue;
          }
          const later = steps.filter((x) => x.status === "applied" && steps.indexOf(x) > steps.indexOf(s) && !ids.includes(x.id));
          if (later.length) {
            results.push({ stepId: id, ok: false, conflicts: ["newer changes must be undone first"] });
            continue;
          }
          const conflicts = undoStep(s);
          for (const gr of groups.values()) {
            // re-sync group item order after reorder undo
            if (s.patches.some((p) => p.kind === "order" && p.parent === gr.parent)) gr.items = Array.from(gr.parent.children).filter((c) => gr.originalOrder.includes(c));
          }
          results.push({ stepId: id, ok: conflicts.length === 0, conflicts });
        }
      });
      return results as Json;
    },
  };

  function call(name: string, args: Record<string, any>): Json {
    const fn = Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : undefined;
    if (!fn) return { ok: false, error: { code: "unknown_tool", message: name } };
    try {
      return { ok: true, data: fn(args || {}) };
    } catch (e) {
      const err = e as ToolError;
      return { ok: false, error: { code: err.code || "runtime_error", message: String(err.message).slice(0, 500) } };
    }
  }

  Object.defineProperty(w, key, { value: Object.freeze({ call }), enumerable: false, writable: false, configurable: false });
  return true;
}

export { install };
