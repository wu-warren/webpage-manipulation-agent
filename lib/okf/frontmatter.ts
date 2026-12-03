// OKF v0.3 concept parsing/serialization. YAML 1.2 core schema, duplicate keys rejected, custom tags rejected,
// size-bounded. Unknown keys are preserved untouched.
import { parseDocument, stringify, isMap } from "yaml";

export const MAX_FILE_BYTES = 32_000;
export const MAX_FRONTMATTER_BYTES = 8_000;

export type Frontmatter = Record<string, unknown>;
export type ParseResult = { ok: true; frontmatter: Frontmatter | null; body: string } | { ok: false; error: string };

export function parseConcept(text: string): ParseResult {
  if (typeof text !== "string") return { ok: false, error: "not text" };
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) return { ok: false, error: `file exceeds ${MAX_FILE_BYTES} bytes` };
  const src = text.replace(/^﻿/, "");
  const lines = src.split(/\r?\n/);
  if (lines[0] !== "---") return { ok: true, frontmatter: null, body: src };
  const end = lines.indexOf("---", 1);
  if (end === -1) return { ok: false, error: "unterminated frontmatter" };
  const fm = lines.slice(1, end).join("\n");
  if (Buffer.byteLength(fm, "utf8") > MAX_FRONTMATTER_BYTES) return { ok: false, error: "frontmatter too large" };
  const doc = parseDocument(fm, { schema: "core", uniqueKeys: true, prettyErrors: false, strict: true });
  if (doc.errors.length) return { ok: false, error: `invalid YAML: ${doc.errors[0]!.message.split("\n")[0]}` };
  if (doc.warnings.length) return { ok: false, error: `YAML warning treated as error: ${doc.warnings[0]!.message.split("\n")[0]}` };
  if (doc.contents !== null && !isMap(doc.contents)) return { ok: false, error: "frontmatter must be a mapping" };
  let value: Frontmatter;
  try {
    value = (doc.toJS({ maxAliasCount: 0 }) ?? {}) as Frontmatter;
  } catch {
    return { ok: false, error: "YAML aliases are not allowed" };
  }
  return { ok: true, frontmatter: value, body: lines.slice(end + 1).join("\n") };
}

export function serializeConcept(frontmatter: Frontmatter, body: string): string {
  const y = stringify(frontmatter, { lineWidth: 0, defaultStringType: "PLAIN", defaultKeyType: "PLAIN" }).trimEnd();
  return `---\n${y}\n---\n\n${body.trim()}\n`;
}

/** A file is a concept iff it is not index.md/log.md and has a non-empty `type`. */
export function isConcept(path: string, fm: Frontmatter | null): boolean {
  const base = path.split("/").pop() ?? "";
  if (base === "index.md" || base === "log.md") return false;
  return !!fm && typeof fm.type === "string" && fm.type.trim().length > 0;
}

/**
 * Resolve a Markdown link target relative to a bundle file. Returns a normalized bundle path, or
 * { external } for URIs, or { escapes } when it would leave the bundle root. Never touches the filesystem.
 */
export function resolveLink(fromPath: string, target: string): { path: string } | { external: string } | { escapes: true } {
  const t = target.split("#")[0]!.split("?")[0]!;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return { external: target };
  let decoded: string;
  try {
    decoded = decodeURIComponent(t);
  } catch {
    return { escapes: true };
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return { escapes: true };
  const baseParts = decoded.startsWith("/") ? [] : fromPath.split("/").slice(0, -1);
  const parts = [...baseParts];
  for (const seg of decoded.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return { escapes: true };
      parts.pop();
    } else {
      if (seg.startsWith(".")) return { escapes: true }; // dot-files are not part of a bundle
      parts.push(seg);
    }
  }
  return { path: parts.join("/") };
}

export function markdownLinks(body: string): string[] {
  return Array.from(body.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)).map((m) => m[1]!);
}
