// Session lifecycle, ownership, locking, idempotency, budgets. All state in the KV store; browser state
// stays in the isolated remote browser. Provider handles/runtime keys never leave the server.
import { randomBytes } from "node:crypto";
import type { Page } from "playwright-core";
import { getConfig, ConfigError } from "../config";
import { getStore } from "../store";
import { getBrowserAdapter } from "../browser";
import { BrowserGoneError } from "../browser/adapter";
import { checkUrlSyntax, hostResolvesPublic, redactUrl, normalizeUrlInput } from "../security/urls";
import { callRuntime } from "../runtime/bridge";
import { runAgent, type RunEvent, type RunSummary } from "../agent/loop";
import { getProvider } from "../agent/providers";
import { newRunState } from "../tools/executor";
import { curatedRecipes, selectRecipes, recipeHint, recipeFromMarkdown, type Recipe } from "../okf/recipes";
import { buildBundle, zipBundle, recipeConcept, type ExportRun } from "../okf/bundle";

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface TxRecord { id: string; runId: string; instruction: string; status: string; stepIds: string[]; createdAt: string; undone: boolean }
export interface SessionRecord {
  id: string;
  ownerId: string;
  handle: string; // provider session id — server only
  runtimeKey: string; // secret in-page runtime property name — server only
  adapter: "local" | "browserbase";
  url: string; // current page URL (owner-only; redacted before export)
  title: string;
  fixture: boolean;
  createdAt: string;
  expiresAt: string;
  transactions: TxRecord[];
  runs: ExportRun[];
  importedRecipe: { path: string; text: string; title: string } | null;
}

export interface PublicSession {
  id: string;
  url: string;
  title: string;
  fixture: boolean;
  adapter: string;
  expiresAt: string;
  transactions: Omit<TxRecord, "stepIds">[];
  canUndo: boolean;
  importedRecipe: string | null;
  savedRecipe: string | null;
  modelMode: "parley" | "mock" | "unconfigured";
  /** Set when the page changed document since the last check (navigation, reload, blocked link). */
  notice?: string;
}

const K = {
  session: (id: string) => `wma:s:${id}`,
  ownerSession: (o: string) => `wma:o:${o}:session`,
  ownerRecipe: (o: string) => `wma:o:${o}:recipe`,
  lock: (id: string) => `wma:lock:${id}`,
  idem: (id: string, r: string) => `wma:idem:${id}:${r}`,
  rlOwner: (o: string, h: number) => `wma:rl:o:${o}:${h}`,
  rlIp: (ip: string, h: number) => `wma:rl:ip:${ip}:${h}`,
  rlGlobal: (d: number) => `wma:rl:g:${d}`,
  rlSessions: (o: string, h: number) => `wma:rl:so:${o}:${h}`,
};

function ttl() {
  return getConfig().limits.sessionTtlSec;
}

function modelMode(): PublicSession["modelMode"] {
  if (!getConfig().public && (process.env.WMA_MOCK_MODEL === "1" || process.env.WMA_MOCK_MODEL === "true")) return "mock";
  return process.env.PARLEY_API_KEY && process.env.PARLEY_BASE_URL && process.env.PARLEY_MODEL && process.env.PARLEY_API_STYLE ? "parley" : "unconfigured";
}

async function toPublic(s: SessionRecord): Promise<PublicSession> {
  const saved = await getStore().get<{ title: string }>(K.ownerRecipe(s.ownerId));
  return {
    id: s.id,
    url: s.url,
    title: s.title,
    fixture: s.fixture,
    adapter: s.adapter,
    expiresAt: s.expiresAt,
    transactions: s.transactions.map(({ stepIds: _s, ...t }) => t),
    canUndo: s.transactions.some((t) => !t.undone && t.stepIds.length > 0),
    importedRecipe: s.importedRecipe?.title ?? null,
    savedRecipe: saved?.title ?? null,
    modelMode: modelMode(),
  };
}

export function guardEnabled() {
  if (getConfig().disabled) throw new HttpError(503, "disabled", "The service is temporarily disabled by the operator.");
}

async function rateLimit(ownerId: string, ipHash: string, kind: "run" | "session") {
  const L = getConfig().limits;
  const kv = getStore();
  const hour = Math.floor(Date.now() / 3_600_000);
  if (kind === "session") {
    if ((await kv.incr(K.rlSessions(ownerId, hour), 3700)) > L.sessionsPerHour) throw new HttpError(429, "rate_limited", `Too many pages opened this hour (limit ${L.sessionsPerHour}; RATE_LIMIT_SESSIONS_PER_HOUR).`);
    if ((await kv.incr(K.rlIp(ipHash + ":s", hour), 3700)) > L.sessionsPerHour * 3) throw new HttpError(429, "rate_limited", "Too many pages opened from this network this hour.");
    return;
  }
  if ((await kv.incr(K.rlOwner(ownerId, hour), 3700)) > L.runsPerHour) throw new HttpError(429, "rate_limited", `Run limit reached (${L.runsPerHour}/hour).`);
  if ((await kv.incr(K.rlIp(ipHash, hour), 3700)) > L.runsPerHour * 3) throw new HttpError(429, "rate_limited", "Too many runs from this network this hour.");
  if ((await kv.incr(K.rlGlobal(Math.floor(Date.now() / 86_400_000)), 90_000)) > L.globalRunsPerDay) throw new HttpError(429, "budget_exhausted", "Daily demo budget exhausted.");
}

export async function loadOwned(id: string, ownerId: string): Promise<SessionRecord> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new HttpError(404, "not_found", "Session not found");
  const s = await getStore().get<SessionRecord>(K.session(id));
  // same response for missing and foreign sessions: no enumeration
  if (!s || s.ownerId !== ownerId) throw new HttpError(404, "not_found", "Session not found");
  if (Date.parse(s.expiresAt) < Date.now()) {
    await destroy(s);
    throw new HttpError(410, "expired", "Session expired");
  }
  return s;
}

export async function save(s: SessionRecord) {
  const remaining = Math.max(5, Math.ceil((Date.parse(s.expiresAt) - Date.now()) / 1000));
  if (s.transactions.length > 30) s.transactions = s.transactions.slice(-30);
  if (s.runs.length > 10) s.runs = s.runs.slice(-10);
  await getStore().set(K.session(s.id), s, remaining);
}

async function destroy(s: SessionRecord) {
  const kv = getStore();
  await kv.del(K.session(s.id));
  const cur = await kv.get<string>(K.ownerSession(s.ownerId));
  if (cur === s.id) await kv.del(K.ownerSession(s.ownerId));
  try {
    await (await getBrowserAdapter()).close(s.handle);
  } catch {
    /* already gone */
  }
}

export async function createSession(ownerId: string, ipHash: string, rawUrl: string): Promise<PublicSession> {
  guardEnabled();
  const cfg = getConfig();
  void cfg;
  const chk = checkUrlSyntax(normalizeUrlInput(rawUrl));
  if (!chk.ok) throw new HttpError(400, "url_rejected", chk.reason);
  if (!chk.fixture && !(await hostResolvesPublic(chk.url.hostname))) throw new HttpError(400, "url_rejected", "Host does not resolve to a public address");
  await rateLimit(ownerId, ipHash, "session");
  const kv = getStore();
  // one active session per owner
  const prevId = await kv.get<string>(K.ownerSession(ownerId));
  if (prevId) {
    const prev = await kv.get<SessionRecord>(K.session(prevId));
    if (prev && prev.ownerId === ownerId) {
      if (!(await kv.setNX(K.lock(prev.id), "closing", 30))) throw new HttpError(409, "busy", "Your previous session is still running a request.");
      await destroy(prev);
      await kv.del(K.lock(prev.id));
    }
  }
  const adapter = await getBrowserAdapter();
  let opened;
  try {
    opened = await adapter.open(chk.url.href);
  } catch (e) {
    if ((e as Error).name === "CapacityError" || (e as Error).constructor?.name === "CapacityError") throw new HttpError(503, "capacity", (e as Error).message);
    throw new HttpError(502, "open_failed", (e as Error).message.slice(0, 200));
  }
  // redirects are re-checked: the final document must still be allowed
  const fin = checkUrlSyntax(opened.finalUrl);
  if (!fin.ok) {
    await adapter.close(opened.handle);
    throw new HttpError(400, "redirect_rejected", `Page redirected to a disallowed location: ${fin.reason}`);
  }
  const id = randomBytes(16).toString("hex");
  const s: SessionRecord = {
    id,
    ownerId,
    handle: opened.handle,
    runtimeKey: "__wma_" + randomBytes(16).toString("hex"),
    adapter: adapter.kind,
    url: opened.finalUrl.slice(0, 2048),
    title: opened.title.slice(0, 200),
    fixture: chk.fixture,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttl() * 1000).toISOString(),
    transactions: [],
    runs: [],
    importedRecipe: null,
  };
  await save(s);
  await kv.set(K.ownerSession(ownerId), id, ttl());
  return toPublic(s);
}

/**
 * Reconcile the stored session with the live page. With the live view, the person can follow links,
 * submit search forms or reload. Policy:
 * - the page is on a private-network address (or shows a browser error page): reload the last URL;
 * - a new document replaced the one the agent edited: those edits are gone, so mark them undone;
 * - the URL changed (including same-document history changes): record the new URL and title.
 * Saves and returns a notice for the person when something they should know about happened.
 * Call only while holding the session lock.
 */
export async function syncDocument(s: SessionRecord, page: Page): Promise<{ changed: boolean; notice?: string }> {
  const cur = page.url();
  const chk = checkUrlSyntax(cur);
  const hadEdits = s.transactions.some((t) => !t.undone && t.stepIds.length > 0);
  if (!chk.ok || cur.startsWith("chrome-error:")) {
    await page.goto(s.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    for (const t of s.transactions) t.undone = true;
    await save(s);
    return { changed: true, notice: `That page could not be opened (private-network address or load error), so the previous page was reloaded.${hadEdits ? " Earlier edits were discarded." : ""}` };
  }
  const shown = cur.slice(0, 2048);
  let runtimePresent = true;
  if (hadEdits) {
    try {
      runtimePresent = (await page.evaluate(`typeof window[${JSON.stringify(s.runtimeKey)}] !== "undefined"`)) === true;
    } catch {
      return { changed: false }; // mid-navigation: decide on the next check
    }
  }
  const docChanged = hadEdits && !runtimePresent;
  const moved = shown !== s.url;
  if (!docChanged && !moved) {
    // the title may arrive after the navigation was first recorded
    const t = (await page.title().catch(() => "")).slice(0, 200);
    if (t && t !== s.title) {
      s.title = t;
      await save(s);
      return { changed: true };
    }
    return { changed: false };
  }
  if (docChanged) for (const t of s.transactions) t.undone = true;
  s.url = shown;
  s.fixture = chk.fixture;
  if (moved) s.title = (await page.title().catch(() => s.title)).slice(0, 200);
  await save(s);
  if (!docChanged) return { changed: true };
  return { changed: true, notice: moved ? `Now on ${shown}. Edits made on the previous page were discarded.` : "The page reloaded. Earlier edits were discarded." };
}

/** Sliding expiry for active sessions, capped at three TTLs after creation. Caller saves. */
export async function touchSession(s: SessionRecord) {
  const t = ttl() * 1000;
  const next = Math.min(Date.parse(s.createdAt) + 3 * t, Date.now() + t);
  if (next > Date.parse(s.expiresAt)) {
    s.expiresAt = new Date(next).toISOString();
    await getStore().set(K.ownerSession(s.ownerId), s.id, Math.ceil((next - Date.now()) / 1000));
  }
}

/** Reload the session record (fresh copy) while holding its lock. */
export async function reload(s: SessionRecord): Promise<SessionRecord> {
  return (await getStore().get<SessionRecord>(K.session(s.id))) ?? s;
}

export async function getPublic(id: string, ownerId: string): Promise<PublicSession> {
  let s = await loadOwned(id, ownerId);
  let notice: string | undefined;
  try {
    notice = await withLock(
      id,
      async () => {
        s = await reload(s);
        const adapter = await getBrowserAdapter();
        return (await adapter.withPage(s.handle, (page) => syncDocument(s, page))).notice;
      },
      30,
      1500,
    );
  } catch (e) {
    if (e instanceof BrowserGoneError) {
      await destroy(s);
      throw new HttpError(410, "expired", "Browser session ended");
    }
    // busy (an agent run holds the lock) or a page error: report the stored state
  }
  const pub = await toPublic(s);
  return notice ? { ...pub, notice } : pub;
}

export async function screenshot(id: string, ownerId: string): Promise<Uint8Array> {
  const s = await loadOwned(id, ownerId);
  const adapter = await getBrowserAdapter();
  try {
    return await adapter.withPage(s.handle, async (page) => {
      // viewport only: matches the live frames, so input coordinates map the same way
      return new Uint8Array(await page.screenshot({ type: "jpeg", quality: 70, animations: "disabled", timeout: 15_000 }));
    });
  } catch (e) {
    if (e instanceof BrowserGoneError) {
      await destroy(s);
      throw new HttpError(410, "expired", "Browser session ended");
    }
    throw new HttpError(502, "screenshot_failed", "Could not capture the page");
  }
}

/** Per-session mutation lock. waitMs > 0 retries briefly instead of failing at once. */
export async function withLock<T>(id: string, fn: () => Promise<T>, holdSec: number, waitMs = 0): Promise<T> {
  const kv = getStore();
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + waitMs;
  let got = await kv.setNX(K.lock(id), token, holdSec);
  while (!got && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    got = await kv.setNX(K.lock(id), token, holdSec);
  }
  if (!got) throw new HttpError(409, "busy", "Another change is in progress for this session. Wait for it to finish.");
  try {
    return await fn();
  } finally {
    if ((await kv.get<string>(K.lock(id))) === token) await kv.del(K.lock(id));
  }
}

export async function prepareRun(id: string, ownerId: string, ipHash: string, instruction: string, requestId: string, useSavedRecipe: boolean) {
  guardEnabled();
  const L = getConfig().limits;
  if (!instruction.trim()) throw new HttpError(400, "invalid", "Instruction is empty");
  if (instruction.length > L.maxInstructionChars) throw new HttpError(400, "invalid", `Instruction exceeds ${L.maxInstructionChars} characters`);
  const s = await loadOwned(id, ownerId);
  const kv = getStore();
  if (!(await kv.setNX(K.idem(id, requestId), "1", 3600))) throw new HttpError(409, "duplicate_request", "This request was already submitted (duplicate requestId).");
  let provider;
  try {
    provider = getProvider();
  } catch (e) {
    throw new HttpError(503, "model_unconfigured", (e as Error).message);
  }
  await rateLimit(ownerId, ipHash, "run");
  const pool: Recipe[] = [...curatedRecipes()];
  if (s.importedRecipe) {
    const r = recipeFromMarkdown(s.importedRecipe.path, s.importedRecipe.text, "imported");
    if (r.ok) pool.push(r.recipe);
  }
  if (useSavedRecipe) {
    const saved = await kv.get<{ path: string; text: string }>(K.ownerRecipe(ownerId));
    if (saved) {
      const r = recipeFromMarkdown(saved.path, saved.text, "exported");
      if (r.ok) pool.push(r.recipe);
    }
  }
  const chosen = selectRecipes(instruction, pool, 2);
  return { s, provider, chosen, L };
}

export async function executeRun(prep: Awaited<ReturnType<typeof prepareRun>>, instruction: string, emit: (e: RunEvent) => void, signal: AbortSignal): Promise<RunSummary> {
  const { s, provider, chosen, L } = prep;
  return withLock(
    s.id,
    async () => {
      const adapter = await getBrowserAdapter();
      const runId = randomBytes(4).toString("hex");
      const txId = `tx_${runId}`;
      const state = newRunState(txId);
      if (chosen.length) emit({ type: "model", at: Date.now(), round: 0, text: `Recipe hints (OKF): ${chosen.map((r) => `${r.title} [${r.origin}]`).join(", ")}`, toolCalls: [] });
      let summary: RunSummary;
      let pageNow: { url: string; title: string } | null = null;
      try {
        summary = await adapter.withPage(s.handle, async (page) => {
          // The person (live view) or page script may have navigated or reloaded since the last check.
          // Reconcile first; edits lost with an old document are reported, not pretended.
          const sync = await syncDocument(await reload(s), page);
          if (sync.notice) emit({ type: "model", at: Date.now(), round: 0, text: sync.notice, toolCalls: [] });
          const out = await runAgent({ page, runtimeKey: s.runtimeKey, txId, instruction, recipeHints: chosen.map(recipeHint), provider, limits: L, emit, signal, state });
          pageNow = { url: page.url(), title: await page.title().catch(() => "") };
          return out;
        });
      } catch (e) {
        if (e instanceof BrowserGoneError) {
          await destroy(s);
          throw new HttpError(410, "expired", "Browser session ended");
        }
        throw e;
      }
      const fresh = (await getStore().get<SessionRecord>(K.session(s.id))) ?? s;
      if (state.navigated) for (const t of fresh.transactions) t.undone = true;
      if (pageNow) applyPage(fresh, pageNow);
      await touchSession(fresh);
      fresh.transactions.push({ id: txId, runId, instruction: instruction.slice(0, 300), status: summary.status, stepIds: summary.steps.map((x) => x.stepId), createdAt: new Date().toISOString(), undone: false });
      const run: ExportRun = {
        runId, at: new Date().toISOString(), instruction: instruction.slice(0, 600), status: summary.status, message: summary.message, model: summary.model, isMock: summary.isMock,
        durationMs: summary.durationMs, toolCalls: summary.toolCalls.length, steps: summary.steps, verifications: summary.verifications.slice(0, 80), profile: state.profile,
        usedSteps: state.usedSteps.slice(0, 20), recipeHintsUsed: chosen.map((r) => `${r.title} [${r.origin}]`),
      };
      fresh.runs.push(run);
      await save(fresh);
      // remember the owner's latest verified recipe (sanitized, ref-free) for reuse on another page
      const rc = recipeConcept(run, redactUrl(fresh.url));
      if (rc) await getStore().set(K.ownerRecipe(s.ownerId), { path: rc.path, text: rc.text, title: `${rc.path.split("/").pop()} (from ${fresh.title.slice(0, 40)})` }, 3600 * 6);
      return summary;
    },
    Math.ceil(L.runTimeoutMs / 1000) + 30,
  );
}

export async function undoLatest(id: string, ownerId: string) {
  let s = await loadOwned(id, ownerId);
  return withLock(
    id,
    async () => {
      s = await reload(s);
      const adapter = await getBrowserAdapter();
      const sync = await adapter.withPage(s.handle, (page) => syncDocument(s, page));
      const tx = [...s.transactions].reverse().find((t) => !t.undone && t.stepIds.length);
      if (!tx) throw new HttpError(400, "nothing_to_undo", sync.notice ? `Nothing to undo. ${sync.notice}` : "Nothing to undo");
      const r = await adapter.withPage(s.handle, (page) => callRuntime<{ stepId: string; ok: boolean; conflicts: string[] }[]>(page, s.runtimeKey, "undo_steps", { stepIds: tx.stepIds }));
      if (!r.ok) throw new HttpError(409, "undo_failed", `Undo failed (${r.error.code}). The page may have reloaded; use Reset.`);
      tx.undone = true;
      await save(s);
      const conflicts = r.data.flatMap((x) => x.conflicts).filter((c) => c !== "already undone");
      return { undone: tx.id, instruction: tx.instruction, ok: r.data.every((x) => x.ok), conflicts, session: await toPublic(s) };
    },
    30,
  );
}

export async function deleteSession(id: string, ownerId: string) {
  const s = await loadOwned(id, ownerId);
  await destroy(s);
}

export async function exportBundle(id: string, ownerId: string): Promise<Uint8Array> {
  const s = await loadOwned(id, ownerId);
  const files = buildBundle({ pageUrl: redactUrl(s.url), pageTitle: s.title, runs: s.runs, exportedAt: new Date().toISOString() });
  return zipBundle(files);
}

export async function importRecipe(id: string, ownerId: string, markdown: string) {
  const s = await loadOwned(id, ownerId);
  if (typeof markdown !== "string" || markdown.length > 32_000) throw new HttpError(400, "invalid", "Recipe must be a Markdown file under 32 KB");
  const r = recipeFromMarkdown("imported/recipe.md", markdown, "imported");
  if (!r.ok) throw new HttpError(400, "invalid_recipe", r.error);
  if (r.recipe.steps.length === 0) throw new HttpError(400, "invalid_recipe", "Recipe has no recognized steps");
  s.importedRecipe = { path: "imported/recipe.md", text: markdown, title: r.recipe.title };
  await save(s);
  return { title: r.recipe.title, steps: r.recipe.steps, session: await toPublic(s) };
}


function applyPage(s: SessionRecord, p: { url: string; title: string }) {
  if (p.url && !p.url.startsWith("chrome-error:")) s.url = p.url.slice(0, 2048);
  s.title = (p.title || s.title).slice(0, 200);
}

async function withSessionPage<T>(s: SessionRecord, fn: (page: Page) => Promise<T>): Promise<T> {
  const adapter = await getBrowserAdapter();
  try {
    return await adapter.withPage(s.handle, fn);
  } catch (e) {
    if (e instanceof BrowserGoneError) {
      await destroy(s);
      throw new HttpError(410, "expired", "Browser session ended");
    }
    throw e;
  }
}

export type NavAction = { action: "goto"; url: string } | { action: "back" | "forward" | "reload" };

/** Browser-chrome navigation for the address bar and back/forward/reload buttons. */
export async function navigateSession(id: string, ownerId: string, nav: NavAction): Promise<PublicSession> {
  const s = await loadOwned(id, ownerId);
  let target: string | null = null;
  if (nav.action === "goto") {
    const chk = checkUrlSyntax(normalizeUrlInput(nav.url));
    if (!chk.ok) throw new HttpError(400, "url_rejected", chk.reason);
    if (!chk.fixture && !(await hostResolvesPublic(chk.url.hostname))) throw new HttpError(400, "url_rejected", "Host does not resolve to a public address");
    target = chk.url.href;
  }
  return withLock(
    id,
    async () => {
      const p = await withSessionPage(s, async (page) => {
        try {
          if (target) await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25_000 });
          else if (nav.action === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 });
          else if (nav.action === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 20_000 });
          else await page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 });
        } catch (e) {
          throw new HttpError(502, "navigation_failed", (e as Error).message.split("\n")[0]!.slice(0, 200));
        }
        { await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {}); await page.waitForLoadState("networkidle", { timeout: 2_500 }).catch(() => {}); }
        return { url: page.url(), title: await page.title().catch(() => "") };
      });
      for (const t of s.transactions) t.undone = true; // the old document and its edits are gone
      applyPage(s, p);
      await touchSession(s);
      await save(s);
      return toPublic(s);
    },
    40,
  );
}

export { ConfigError };
