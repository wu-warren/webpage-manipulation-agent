import { describe, it, expect, afterEach } from "vitest";
import { braveSearch, renderResultsPage, searchPageHtml, SearchError } from "@/lib/search/brave";
import { normalizeUrlInput, checkUrlSyntax } from "@/lib/security/urls";

const ok = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

afterEach(() => {
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.SEARCH_URL;
});

describe("Brave search", () => {
  it("address bar uses the virtual search page when a key is set", () => {
    process.env.BRAVE_SEARCH_API_KEY = "k";
    expect(normalizeUrlInput("alan turing")).toBe("https://search.wma.invalid/search?q=alan%20turing");
    expect(checkUrlSyntax("https://search.wma.invalid/search?q=x")).toMatchObject({ ok: true, fixture: true });
    process.env.SEARCH_URL = "https://en.wikipedia.org/w/index.php?search=";
    expect(normalizeUrlInput("alan turing")).toBe("https://en.wikipedia.org/w/index.php?search=alan%20turing");
  });

  it("calls the API with the token header and maps results", async () => {
    process.env.BRAVE_SEARCH_API_KEY = "secret-key";
    let seen: { url: string; token: string | null } | null = null;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, token: new Headers(init.headers).get("X-Subscription-Token") };
      return new Response(JSON.stringify({ web: { results: [{ title: "Alan Turing", url: "https://en.wikipedia.org/wiki/Alan_Turing", description: "d" }, { title: "bad", url: "javascript:alert(1)" }] }, query: { more_results_available: true } }));
    }) as unknown as typeof fetch;
    const r = await braveSearch("alan turing", 2, f);
    expect(seen!.token).toBe("secret-key");
    expect(seen!.url).toContain("q=alan+turing");
    expect(seen!.url).toContain("offset=2");
    expect(r.results).toEqual([{ title: "Alan Turing", url: "https://en.wikipedia.org/wiki/Alan_Turing", description: "d" }]);
    expect(r.more).toBe(true);
  });

  it("maps auth and rate-limit errors", async () => {
    process.env.BRAVE_SEARCH_API_KEY = "k";
    await expect(braveSearch("x", 0, ok({}, 401))).rejects.toThrow(/rejected/);
    await expect(braveSearch("x", 0, ok({}, 429))).rejects.toBeInstanceOf(SearchError);
    delete process.env.BRAVE_SEARCH_API_KEY;
    await expect(braveSearch("x", 0, ok({}))).rejects.toThrow(/not configured/);
  });

  it("escapes result text and never leaks the key into the page", async () => {
    process.env.BRAVE_SEARCH_API_KEY = "secret-key";
    const html = await searchPageHtml("https://search.wma.invalid/search?q=%3Cscript%3E", ok({ web: { results: [{ title: "<img src=x onerror=alert(1)>", url: "https://a.example/?a=1&b=\"2\"", description: "<b>x</b>" }] } }));
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain('href="https://a.example/?a=1&amp;b=&quot;2&quot;"');
    expect(html).not.toContain("secret-key");
    expect(renderResultsPage("q", 0, null, "boom")).toContain("boom");
  });
});
