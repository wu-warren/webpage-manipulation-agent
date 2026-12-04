// Runtime OKF producer: builds a portable, sanitized bundle (in memory) describing a session's runs.
// Never includes raw HTML, screenshots, cookies, tokens, query strings or page body text.
import { zipSync, strToU8 } from "fflate";
import { serializeConcept } from "./frontmatter";
import type { PageProfile, StepRecord, VerificationRecord } from "../tools/executor";

export const PRODUCER = "webpage-manipulation-agent/0.1";

export interface ExportRun {
  runId: string;
  at: string; // ISO UTC
  instruction: string;
  status: string;
  message: string;
  model: string;
  isMock: boolean;
  durationMs: number;
  toolCalls: number;
  steps: StepRecord[];
  verifications: VerificationRecord[];
  profile: PageProfile;
  usedSteps: { tool: string; args: Record<string, unknown> }[];
  recipeHintsUsed: string[];
}

export function redactPersonal(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]")
    .replace(/\b(?:sk|pk|key|token)[-_][A-Za-z0-9]{8,}\b/gi, "[secret]")
    .replace(/https?:\/\/\S+/g, (u) => u.split(/[?#]/)[0]!);
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "item";
const mdEscape = (s: string) => s.replace(/[|\\`*_[\]<>]/g, (c) => "\\" + c).replace(/\n/g, " ");

function intentOf(run: ExportRun): string | null {
  const tools = new Set(run.steps.map((s) => s.tool));
  if (run.usedSteps.some((u) => u.tool === "calculate_unit_prices" || u.tool === "compare_unit_prices")) return "unit_price";
  if (tools.has("add_summary")) return "summary";
  if (tools.has("render_table")) return "table";
  if (tools.has("filter_group")) return "filter";
  if (tools.has("readability") || tools.has("set_styles")) return "readability";
  if (tools.has("hide_elements")) return "cleanup";
  return null;
}

/** Turn a verified run into a declarative recipe concept (ref-free tool intents). */
export function recipeConcept(run: ExportRun, sourceUrl: string): { path: string; text: string } | null {
  if (run.status !== "verified") return null;
  const steps = run.usedSteps
    .filter((u) => !["inspect_element", "undo_last_step"].includes(u.tool))
    .slice(0, 10)
    .map((u) => ({ tool: u.tool, purpose: redactPersonal(Object.keys(u.args).length ? JSON.stringify(u.args).slice(0, 180) : "as in source run") }));
  const intent = intentOf(run);
  const requires = [
    ...(run.profile.groups.length ? ["repeated_group"] : []),
    ...run.profile.extractedFields.filter((f) => f.kind === "price" || f.kind === "quantity").map((f) => f.kind),
    ...(intent === "cleanup" || intent === "readability" ? ["main_content"] : []),
  ];
  const path = `recipes/${slug(intent ?? "recipe")}-${run.runId}.md`;
  const fm = {
    type: "Transformation Recipe",
    title: `${intent ? intent.replace("_", " ") : "Transformation"} recipe (exported)`,
    description: redactPersonal(`Generalized from a verified run: "${run.instruction.slice(0, 120)}"`),
    tags: [intent ?? "transformation", "exported"],
    sources: [{ resource: sourceUrl, id: "source-page" }],
    generated: { by: `${PRODUCER} (runtime model: ${run.model})`, at: run.at },
    status: "draft",
    "x-wma-recipe-version": "1",
    "x-wma-intent": intent,
    "x-wma-requires": Array.from(new Set(requires)),
    "x-wma-steps": steps,
  };
  const body = `# When to use\n\nPages with a similar structure (${run.profile.groups[0] ? `repeated items like \`${run.profile.groups[0].signature}\`` : "a main content region"}). Re-inspect the live page first; refs from the source run are not valid elsewhere. This recipe is a hint, not permission or code.\n\nEvidence: [verification result](../results/${run.runId}.md) · [page profile](../pages/profile-${run.runId}.md)\n`;
  return { path, text: serializeConcept(fm, body) };
}

export function buildBundle(input: { pageUrl: string; pageTitle: string; runs: ExportRun[]; exportedAt: string }): Record<string, string> {
  const files: Record<string, string> = {};
  const index: string[] = [];
  const log: string[] = [];
  const src = input.pageUrl;

  for (const run of input.runs) {
    const pPath = `pages/profile-${run.runId}.md`;
    const tPath = `transformations/${run.runId}.md`;
    const rPath = `results/${run.runId}.md`;
    const recipe = recipeConcept(run, src);
    const P = run.profile;

    files[pPath] = serializeConcept(
      {
        type: "Page Profile",
        title: `Profile: ${redactPersonal(P.title ?? input.pageTitle).slice(0, 100)}`,
        description: "Structural profile of the page observed during the run (no body text).",
        resource: src,
        sources: [{ resource: src, id: "page" }],
        generated: { by: PRODUCER, at: run.at },
        "x-wma-landmarks": P.landmarks,
        "x-wma-distraction-candidates": P.distractionCandidates,
        "x-wma-has-main-content": P.hasMainContent,
      },
      `# Repeated groups\n\n${P.groups.length ? P.groups.map((g) => `* \`${mdEscape(g.signature)}\` × ${g.itemCount} — coverage ${mdEscape(JSON.stringify(g.coverage))}`).join("\n") : "None observed."}\n\n# Extracted fields\n\n${P.extractedFields.length ? P.extractedFields.map((f) => `* ${mdEscape(f.name)} (${f.kind}): ${f.total - f.missing}/${f.total} present`).join("\n") : "None."}\n\nRequested by [transformation](../${tPath}).\n`,
    );

    files[tPath] = serializeConcept(
      {
        type: "Transformation Request",
        title: `Request ${run.runId}`,
        description: redactPersonal(run.instruction).slice(0, 200),
        sources: [{ resource: src, id: "page" }],
        generated: { by: `${PRODUCER} (runtime model: ${run.model})`, at: run.at },
        "x-wma-status": run.status,
        "x-wma-mock-model": run.isMock,
      },
      `# Instruction\n\n> ${mdEscape(redactPersonal(run.instruction)).slice(0, 600)}\n\n# Outcome\n\nStatus: **${run.status}**. ${mdEscape(redactPersonal(run.message)).slice(0, 800)}\n\n${run.isMock ? "**Produced with the MOCK scripted planner, not a language model.**\n\n" : ""}Page: [profile](../${pPath}) · Evidence: [verification result](../${rPath})${recipe ? ` · Reusable: [recipe](../${recipe.path})` : ""}\n${run.recipeHintsUsed.length ? `\nRecipe hints supplied to the agent: ${run.recipeHintsUsed.map(mdEscape).join(", ")}\n` : ""}`,
    );

    const allPass = run.verifications.length > 0 && run.verifications.every((v) => v.pass);
    const verifiedEvent = run.status === "verified" && allPass ? { verified: [{ by: `${PRODUCER} deterministic DOM verifier`, at: run.at }] } : {};
    const rows = run.verifications.slice(0, 80).map((v) => `| ${mdEscape(v.tool)} | ${mdEscape(v.assertion).slice(0, 80)} | ${v.pass ? "pass" : "FAIL"} | ${mdEscape(JSON.stringify(v.expected) ?? "").slice(0, 60)} | ${mdEscape(JSON.stringify(v.actual) ?? "").slice(0, 60)} |`);
    files[rPath] = serializeConcept(
      {
        type: "Verification Result",
        title: `Verification ${run.runId}: ${run.status}`,
        description: `${run.verifications.filter((v) => v.pass).length}/${run.verifications.length} runtime assertions passed; ${run.steps.length} committed change(s).`,
        sources: [{ resource: src, id: "page" }],
        generated: { by: `${PRODUCER} (runtime model: ${run.model})`, at: run.at },
        ...verifiedEvent,
        "x-wma-status": run.status,
        "x-wma-tool-calls": run.toolCalls,
        "x-wma-duration-ms": run.durationMs,
      },
      `Runtime assertions recorded by the application's DOM verifier. This is not an OKF attested computation.\n\n| Tool | Assertion | Result | Expected | Actual |\n|---|---|---|---|---|\n${rows.join("\n") || "| - | no assertions | - | - | - |"}\n\n# Committed changes\n\n${run.steps.map((s) => `* ${s.tool}: ${mdEscape(s.summary)}`).join("\n") || "None."}\n\nFor [transformation](../${tPath}).\n`,
    );
    if (recipe) files[recipe.path] = recipe.text;

    index.push(`* [Request ${run.runId}](${tPath}) - ${mdEscape(redactPersonal(run.instruction)).slice(0, 100)}`);
    index.push(`* [Verification ${run.runId}](${rPath}) - ${run.status}`);
    index.push(`* [Page profile ${run.runId}](${pPath}) - structural profile`);
    if (recipe) index.push(`* [Recipe ${run.runId}](${recipe.path}) - reusable recipe generalized from this run`);
    log.push(`* **${run.status === "verified" ? "Create" : "Record"}**: run ${run.runId} — ${run.status}`);
  }

  files["index.md"] = `---\nokf_version: "0.3"\ntitle: ${JSON.stringify("Webpage transformations: " + redactPersonal(input.pageTitle).slice(0, 80))}\ndescription: "Sanitized session knowledge exported by ${PRODUCER}. Contains no page HTML, screenshots, cookies or query strings."\n---\n\n# Concepts\n\n${index.join("\n") || "No runs yet."}\n`;
  files["log.md"] = `# Directory Update Log\n\n## ${input.exportedAt.slice(0, 10)}\n\n${log.join("\n") || "* **Export**: no runs"}\n`;
  return files;
}

export function zipBundle(files: Record<string, string>, root = "wma-okf-bundle"): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [p, t] of Object.entries(files)) entries[`${root}/${p}`] = strToU8(t);
  return zipSync(entries, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}
