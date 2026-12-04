// Address-bar web search through the Brave Search API (official API: no CAPTCHA, no scraping).
// Results are rendered by us into a page served on a virtual host inside the remote browser, so back/forward,
// clicking results and agent edits all work like on any other page.
// Docs (read 2026-12-04): GET https://api.search.brave.com/res/v1/web/search, header X-Subscription-Token,
// params q, count (max 20), offset (0-9). Google's Custom Search JSON API is closed to new customers.

export const SEARCH_HOST = "search.wma.invalid"; // .invalid never resolves; served by request interception
export const SEARCH_ORIGIN = `https://${SEARCH_HOST}`;
const ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const PER_PAGE = 20;

export function braveConfigured(): boolean {
  return !!process.env.BRAVE_SEARCH_API_KEY;
}

export function searchPageUrl(q: string, page = 0): string {
  return `${SEARCH_ORIGIN}/search?q=${encodeURIComponent(q)}${page ? `&page=${page}` : ""}`;
}

export interface SearchResult { title: string; url: string; description: string }
export interface SearchResponse { results: SearchResult[]; more: boolean }

export class SearchError extends Error {}

export async function braveSearch(q: string, page: number, fetchImpl: typeof fetch = fetch): Promise<SearchResponse> {
  const key = process.env.BRAVE_SEARCH_API_KEY;
  if (!key) throw new SearchError("Search is not configured (BRAVE_SEARCH_API_KEY missing).");
  const url = `${ENDPOINT}?${new URLSearchParams({ q: q.slice(0, 400), count: String(PER_PAGE), offset: String(Math.max(0, Math.min(9, page))), text_decorations: "false" })}`;
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { Accept: "application/json", "X-Subscription-Token": key }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new SearchError(`Search request failed: ${(e as Error).message.slice(0, 120)}`);
  }
  if (res.status === 401 || res.status === 403) throw new SearchError("Search API key was rejected (check BRAVE_SEARCH_API_KEY).");
  if (res.status === 429) throw new SearchError("Search rate limit or monthly credit reached. Try again later.");
  if (!res.ok) throw new SearchError(`Search API error (HTTP ${res.status}).`);
  const j = (await res.json().catch(() => null)) as { web?: { results?: { title?: unknown; url?: unknown; description?: unknown }[] }; query?: { more_results_available?: unknown } } | null;
  const results = (j?.web?.results ?? [])
    .map((r) => ({ title: String(r.title ?? ""), url: String(r.url ?? ""), description: String(r.description ?? "") }))
    .filter((r) => /^https?:\/\//i.test(r.url) && r.title);
  return { results, more: j?.query?.more_results_available === true };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function displayUrl(u: string): string {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/$/, "")).slice(0, 90);
  } catch {
    return u.slice(0, 90);
  }
}

/** Results page HTML. All page-provided strings are escaped; links are http(s) only. */
export function renderResultsPage(q: string, page: number, r: SearchResponse | null, error?: string): string {
  const items = (r?.results ?? [])
    .map(
      (x) => `<li class="r"><a class="u" href="${esc(x.url)}">${esc(displayUrl(x.url))}</a><h3><a href="${esc(x.url)}">${esc(x.title)}</a></h3><p>${esc(x.description)}</p></li>`,
    )
    .join("");
  const nav = [
    page > 0 ? `<a href="${esc(searchPageUrl(q, page - 1))}">← Previous</a>` : "",
    r?.more && page < 9 ? `<a href="${esc(searchPageUrl(q, page + 1))}">Next →</a>` : "",
  ].join(" ");
  const body = error
    ? `<p class="err">${esc(error)}</p>`
    : items
      ? `<ol>${items}</ol><nav class="pg">${nav}</nav>`
      : `<p>No results for <b>${esc(q)}</b>.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(q)} - Search</title>
<style>
body{margin:0;font:14px/1.5 Arial,Helvetica,sans-serif;color:#202124;background:#fff}
header{display:flex;align-items:center;gap:24px;padding:20px 32px 12px;border-bottom:1px solid #ebebeb}
.logo{font-size:22px;font-weight:700;color:#1a73e8;text-decoration:none}
form{flex:1;max-width:640px;display:flex}
input{flex:1;font:16px Arial,sans-serif;padding:10px 18px;border:1px solid #dfe1e5;border-radius:24px 0 0 24px;outline:none}
button{font:14px Arial,sans-serif;padding:0 18px;border:1px solid #dfe1e5;border-left:0;border-radius:0 24px 24px 0;background:#f8f9fa;cursor:pointer}
main{padding:16px 32px 40px 170px;max-width:700px}
ol{list-style:none;margin:0;padding:0}
.r{margin:0 0 26px}
.u{color:#4d5156;font-size:13px;text-decoration:none}
h3{margin:2px 0 4px;font-size:20px;font-weight:400}
h3 a{color:#1a0dab;text-decoration:none}h3 a:hover{text-decoration:underline}
p{margin:0;color:#4d5156}
.pg{display:flex;gap:24px;font-size:15px}.pg a{color:#1a0dab}
.err{color:#d93025}
footer{padding:0 32px 30px 170px;font-size:12px;color:#70757a}
@media (max-width:900px){main,footer{padding-left:32px}}
</style></head><body>
<header><a class="logo" href="${esc(SEARCH_ORIGIN)}/">Search</a><form action="${esc(SEARCH_ORIGIN)}/search" method="get"><input name="q" value="${esc(q)}" aria-label="Search"><button>Search</button></form></header>
<main>${body}</main>
<footer>Results from Brave Search${page ? ` · page ${page + 1}` : ""}</footer>
</body></html>`;
}

/** Serves https://search.wma.invalid/... inside the remote browser. */
export async function searchPageHtml(rawUrl: string, fetchImpl?: typeof fetch): Promise<string> {
  const u = new URL(rawUrl);
  const q = (u.searchParams.get("q") ?? "").trim();
  const page = Math.max(0, Math.min(9, Number(u.searchParams.get("page")) || 0));
  if (!q) return renderResultsPage("", 0, { results: [], more: false }, "Type a search above.");
  try {
    return renderResultsPage(q, page, await braveSearch(q, page, fetchImpl));
  } catch (e) {
    return renderResultsPage(q, page, null, e instanceof SearchError ? e.message : "Search failed.");
  }
}
