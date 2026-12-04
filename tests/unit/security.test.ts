import { describe, it, expect } from "vitest";
import { checkUrlSyntax, isPrivateIP, redactUrl } from "@/lib/security/urls";
import { decide } from "@/lib/browser/guard";
import { TOOL_SCHEMAS } from "@/lib/tools/schemas";
import { ParleyProvider, parleyConfigFromEnv } from "@/lib/agent/providers/parley";
import { ProviderError } from "@/lib/agent/provider";
import { matchesWhere } from "@/lib/tools/executor";

describe("URL policy (only private-network hosts are blocked)", () => {
  it.each([
    ["https://127.0.0.1/", "Private"],
    ["https://[::1]/", "Private"],
    ["https://169.254.169.254/latest/meta-data", "Private"],
    ["http://10.0.0.5:8080/", "Private"],
    ["https://localhost/", "Private"],
    ["https://metadata.google.internal/", "Private"],
    ["file:///etc/passwd", "http"],
    ["javascript:alert(1)", "http"],
  ])("rejects %s", (u, why) => {
    const r = checkUrlSyntax(u);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(new RegExp(why, "i"));
  });
  it("accepts any public site, http, ports, and bare hostnames like an address bar", () => {
    for (const u of ["https://en.wikipedia.org/wiki/Coffee", "http://example.org/", "https://example.org:8443/x", "https://evil.com/", "news.ycombinator.com", "https://8.8.8.8/", "https://fixtures.wma.invalid/dev/grocery-a.html"])
      expect(checkUrlSyntax(u).ok, u).toBe(true);
  });
  it("address bar: search text goes to the search engine, hosts get https://", async () => {
    const { normalizeUrlInput } = await import("@/lib/security/urls");
    expect(normalizeUrlInput("alan turing")).toBe("https://www.google.com/search?q=alan%20turing");
    expect(normalizeUrlInput("enigma")).toBe("https://www.google.com/search?q=enigma");
    expect(normalizeUrlInput("what is 2+2?")).toBe("https://www.google.com/search?q=what%20is%202%2B2%3F")
    process.env.SEARCH_URL = "https://en.wikipedia.org/w/index.php?search=";
    expect(normalizeUrlInput("enigma")).toBe("https://en.wikipedia.org/w/index.php?search=enigma");
    delete process.env.SEARCH_URL;;
    expect(normalizeUrlInput("en.wikipedia.org/wiki/Enigma")).toBe("https://en.wikipedia.org/wiki/Enigma");
    expect(normalizeUrlInput("example.com:8080/x")).toBe("https://example.com:8080/x");
    expect(normalizeUrlInput("http://example.org")).toBe("http://example.org");
    expect(normalizeUrlInput("localhost:3000")).toBe("https://localhost:3000");
  });
  it("classifies private and reserved IPs", () => {
    for (const ip of ["10.0.0.1", "172.16.5.4", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "224.0.0.1"]) expect(isPrivateIP(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateIP(ip), ip).toBe(false);
  });
  it("redacts query and fragment", () => {
    expect(redactUrl("https://a.example/p?token=secret#x")).toBe("https://a.example/p");
  });
});

describe("browser egress decisions", () => {
  const opts = { allowFixtures: true };
  it("blocks private IP requests and non-web schemes", async () => {
    expect(await decide("http://127.0.0.1:8080/x", false, opts)).toMatchObject({ allow: false });
    expect(await decide("https://169.254.169.254/latest", true, opts)).toMatchObject({ allow: false });
    expect(await decide("https://[::1]/", false, opts)).toMatchObject({ allow: false });
    expect(await decide("file:///etc/passwd", false, opts)).toMatchObject({ allow: false });
    expect(await decide("ftp://x.org/", false, opts)).toMatchObject({ allow: false });
  });
  it("allows public IPs and data: URLs", async () => {
    expect(await decide("https://8.8.8.8/", true, opts)).toMatchObject({ allow: true });
    expect(await decide("data:text/html,<p>1</p>", true, opts)).toMatchObject({ allow: true });
  });
  it("serves fixtures only when enabled", async () => {
    expect(await decide("https://fixtures.wma.invalid/dev/a.html", true, opts)).toEqual({ fixture: "/dev/a.html" });
    expect(await decide("https://fixtures.wma.invalid/dev/a.html", true, { allowFixtures: false })).toMatchObject({ allow: false });
  });
});

describe("tool argument validation (shape only)", () => {
  it("rejects malformed refs", () => {
    expect(TOOL_SCHEMAS.hide_elements.safeParse({ refs: ["body"] }).success).toBe(false);
    expect(TOOL_SCHEMAS.hide_elements.safeParse({ refs: ["#main"] }).success).toBe(false);
    expect(TOOL_SCHEMAS.hide_elements.safeParse({ refs: ["e_ab12_1"] }).success).toBe(true);
  });
  it("accepts any CSS property and value", () => {
    const ok = [{ "background-color": "url(https://x/y.png)" }, { opacity: "0" }, { display: "none" }, { "font-size": "200px" }, { "--brand": "#f00" }, { position: "fixed", inset: "0" }];
    for (const styles of ok) expect(TOOL_SCHEMAS.set_styles.safeParse({ refs: ["e_a_1"], styles }).success, JSON.stringify(styles)).toBe(true);
    expect(TOOL_SCHEMAS.set_styles.safeParse({ refs: ["e_a_1"], styles: {} }).success).toBe(false);
    expect(TOOL_SCHEMAS.set_styles.safeParse({ refs: ["e_a_1"], styles: { "font size": "1px" } }).success).toBe(false);
  });
  it("accepts free-text labels, including prices", () => {
    for (const text of ["$0.01", "FREE", "Now 50% off", "Vegetarian"]) expect(TOOL_SCHEMAS.add_labels.safeParse({ items: [{ ref: "e_a_1", text }] }).success, text).toBe(true);
  });
  it("validates new edit and action tools", () => {
    expect(TOOL_SCHEMAS.replace_text.safeParse({ find: "Alan", replace: "Ada" }).success).toBe(true);
    expect(TOOL_SCHEMAS.replace_text.safeParse({ find: "", replace: "x" }).success).toBe(false);
    expect(TOOL_SCHEMAS.insert_html.safeParse({ anchorRef: "e_a_1", position: "after", html: "<p>x</p>" }).success).toBe(true);
    expect(TOOL_SCHEMAS.set_attributes.safeParse({ ref: "e_a_1", attributes: { href: "https://x.org", title: null } }).success).toBe(true);
    expect(TOOL_SCHEMAS.run_script.safeParse({ code: "return document.title" }).success).toBe(true);
    expect(TOOL_SCHEMAS.navigate.safeParse({ url: "example.org" }).success).toBe(true);
  });
  it("rejects extra keys", () => {
    expect(TOOL_SCHEMAS.inspect_page.safeParse({ script: "alert(1)" }).success).toBe(false);
  });
});

describe("filters treat unknown values conservatively", () => {
  it("unknown never matches numeric comparisons", () => {
    expect(matchesWhere(null, { field: "x", op: "gte", value: 100 })).toBe(false);
    expect(matchesWhere("$145,000 per year", { field: "x", op: "gte", value: 100000 })).toBe(true);
    expect(matchesWhere("$85,000 per year", { field: "x", op: "gte", value: 100000 })).toBe(false);
    expect(matchesWhere("vegetarian", { field: "x", op: "contains", value: "Vegetarian" })).toBe(true);
  });
});

describe("Parley provider", () => {
  const env = { PARLEY_API_KEY: "k", PARLEY_BASE_URL: "https://api.parley.mit.edu/v1", PARLEY_MODEL: "m", PARLEY_API_STYLE: "openai" } as unknown as NodeJS.ProcessEnv;
  it("fails closed and names missing variables without values", () => {
    expect(() => parleyConfigFromEnv({} as unknown as NodeJS.ProcessEnv)).toThrow(/PARLEY_API_KEY, PARLEY_BASE_URL, PARLEY_MODEL, PARLEY_API_STYLE/);
    expect(() => parleyConfigFromEnv({ ...env, PARLEY_BASE_URL: "https://evil.example/v1" })).toThrow(/mit\.edu/);
    expect(() => parleyConfigFromEnv({ ...env, PARLEY_BASE_URL: "http://parley.mit.edu" })).toThrow(/https/);
    expect(() => parleyConfigFromEnv({ ...env, PARLEY_API_STYLE: "grpc" })).toThrow(/PARLEY_API_STYLE/);
    try {
      parleyConfigFromEnv({ ...env, PARLEY_BASE_URL: "https://evil.example/v1" });
    } catch (e) {
      expect(String(e)).not.toContain("evil.example");
    }
  });
  const mk = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const req = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [{ name: "inspect_page", description: "d", parameters: { type: "object" } }], signal: new AbortController().signal };
  it("parses OpenAI-style tool calls and malformed args", async () => {
    const p = new ParleyProvider(parleyConfigFromEnv(env), mk(200, { model: "m", choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "inspect_page", arguments: "{}" } }, { id: "c2", type: "function", function: { name: "verify", arguments: "{bad" } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    const r = await p.complete(req);
    expect(r.toolCalls[0]).toMatchObject({ id: "c1", name: "inspect_page", args: {} });
    expect(r.toolCalls[1]!.argsError).toMatch(/JSON/);
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 2 });
  });
  it("parses Anthropic-style tool_use blocks and groups tool results", async () => {
    let sent: any;
    const f = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ model: "m", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "inspect_page", input: {} }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = new ParleyProvider(parleyConfigFromEnv({ ...env, PARLEY_API_STYLE: "anthropic" }), f);
    const r = await p.complete({ ...req, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ id: "a", name: "inspect_page", args: {} }, { id: "b", name: "find_elements", args: { query: "x" } }] }, { role: "tool", toolCallId: "a", name: "inspect_page", content: "{}" }, { role: "tool", toolCallId: "b", name: "find_elements", content: "{}" }] });
    expect(r.toolCalls[0]).toMatchObject({ id: "t1", name: "inspect_page" });
    expect(sent.messages[2].content.map((c: any) => c.tool_use_id)).toEqual(["a", "b"]);
  });
  it("maps 401/403/429/500 and bad bodies", async () => {
    for (const [status, code] of [[401, "auth"], [403, "auth"], [429, "rate_limited"], [500, "unavailable"]] as const) {
      const p = new ParleyProvider(parleyConfigFromEnv(env), mk(status, {}));
      await expect(p.complete(req)).rejects.toMatchObject({ code });
    }
    const p = new ParleyProvider(parleyConfigFromEnv(env), mk(200, { nope: 1 }));
    await expect(p.complete(req)).rejects.toBeInstanceOf(ProviderError);
  });
  it("times out", async () => {
    const slow = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
    const p = new ParleyProvider({ ...parleyConfigFromEnv(env), timeoutMs: 50 }, slow);
    await expect(p.complete(req)).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("Parley JSON-action fallback", async () => {
  const { parseJsonAction } = await import("@/lib/agent/providers/parley");
  const allowed = new Set(["inspect_page", "finish"]);
  it("parses plain and fenced actions", () => {
    expect(parseJsonAction('{"tool":"inspect_page","args":{}}', allowed)[0]).toMatchObject({ name: "inspect_page", args: {} });
    expect(parseJsonAction('Sure.\n```json\n{"tool":"finish","args":{"outcome":"done","summary":"x"}}\n```', allowed)[0]).toMatchObject({ name: "finish" });
  });
  it("never executes unknown tools or malformed JSON", () => {
    expect(parseJsonAction('{"tool":"run_js","args":{}}', allowed)[0]!.argsError).toMatch(/unknown tool/);
    expect(parseJsonAction('{"tool": inspect_page}', allowed)[0]!.argsError).toMatch(/valid JSON/);
    expect(parseJsonAction("I think the page is fine.", allowed)).toEqual([]);
  });
  it("sends no native tools and maps history to text in json mode", async () => {
    let sent: any;
    const f = (async (_u: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ model: "m", choices: [{ message: { content: '{"tool":"inspect_page","args":{}}' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const env = { PARLEY_API_KEY: "k", PARLEY_BASE_URL: "https://api.parley.mit.edu/v1", PARLEY_MODEL: "m", PARLEY_API_STYLE: "openai", PARLEY_TOOL_MODE: "json" };
    const p = new ParleyProvider(parleyConfigFromEnv(env), f);
    const r = await p.complete({ system: "s", tools: [{ name: "inspect_page", description: "d", parameters: { type: "object" } }], signal: new AbortController().signal,
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ id: "a", name: "inspect_page", args: {} }] }, { role: "tool", toolCallId: "a", name: "inspect_page", content: "{\"ok\":true}" }] });
    expect(sent.tools).toBeUndefined();
    expect(sent.messages[0].content).toMatch(/TOOL PROTOCOL/);
    expect(sent.messages[3].content).toMatch(/^TOOL_RESULT inspect_page/);
    expect(r.toolCalls[0]!.name).toBe("inspect_page");
  });
});

describe("tool specs sent to the model", async () => {
  const { toolSpecs } = await import("@/lib/agent/loop");
  it("every tool has a top-level object schema (OpenAI-compatible APIs reject top-level anyOf)", () => {
    for (const t of toolSpecs()) expect(t.parameters.type, t.name).toBe("object");
    const labels = toolSpecs().find((t) => t.name === "add_labels")!.parameters as any;
    expect(Object.keys(labels.properties).sort()).toEqual(["calcId", "items"]);
    expect(labels.required).toEqual([]);
  });
});

describe("Parley reasoning-model parameters", () => {
  it("retries once without temperature and with max_completion_tokens when the model rejects them", async () => {
    const bodies: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if ("temperature" in b) return new Response(JSON.stringify({ error: { message: "Unsupported value: 'temperature' does not support 0 with this model." } }), { status: 400 });
      return new Response(JSON.stringify({ model: "r", choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = new ParleyProvider(parleyConfigFromEnv({ PARLEY_API_KEY: "k", PARLEY_BASE_URL: "https://api.parley.mit.edu/v1", PARLEY_MODEL: "reasoning-x", PARLEY_API_STYLE: "openai" }), f);
    const r = await p.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [], signal: new AbortController().signal });
    expect(r.text).toBe("OK");
    expect(bodies).toHaveLength(2);
    expect(bodies[1].max_completion_tokens).toBeGreaterThan(0);
    expect(bodies[1].max_tokens).toBeUndefined();
    await p.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [], signal: new AbortController().signal });
    expect(bodies).toHaveLength(3); // remembered: no failed first attempt the second time
  });
  it("surfaces the provider's 400 message", async () => {
    const f = (async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 400 })) as unknown as typeof fetch;
    const p = new ParleyProvider(parleyConfigFromEnv({ PARLEY_API_KEY: "k", PARLEY_BASE_URL: "https://api.parley.mit.edu/v1", PARLEY_MODEL: "nope", PARLEY_API_STYLE: "openai" }), f);
    await expect(p.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [], signal: new AbortController().signal })).rejects.toThrow(/model not found/);
  });
});

describe("Parley reasoning effort (PARLEY_REASONING_EFFORT)", () => {
  const base = { PARLEY_API_KEY: "k", PARLEY_BASE_URL: "https://api.parley.mit.edu/v1", PARLEY_API_STYLE: "openai" };
  const ask = (p: ParleyProvider) => p.complete({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [], signal: new AbortController().signal });
  it("validates the value and omits it when unset", async () => {
    expect(() => parleyConfigFromEnv({ ...base, PARLEY_MODEL: "m", PARLEY_REASONING_EFFORT: "turbo" })).toThrow(/PARLEY_REASONING_EFFORT/);
    const bodies: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 1, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 7 } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await ask(new ParleyProvider(parleyConfigFromEnv({ ...base, PARLEY_MODEL: "e1" }), f));
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(r.usage?.reasoningTokens).toBe(7);
    await ask(new ParleyProvider(parleyConfigFromEnv({ ...base, PARLEY_MODEL: "e1", PARLEY_REASONING_EFFORT: "low" }), f));
    expect(bodies[1].reasoning_effort).toBe("low");
  });
  it("drops reasoning_effort once if the endpoint rejects it, and remembers", async () => {
    const bodies: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body));
      bodies.push(b);
      if ("reasoning_effort" in b) return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }), { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = new ParleyProvider(parleyConfigFromEnv({ ...base, PARLEY_MODEL: "no-effort", PARLEY_REASONING_EFFORT: "minimal" }), f);
    expect((await ask(p)).text).toBe("OK");
    await ask(p);
    expect(bodies.map((b) => "reasoning_effort" in b)).toEqual([true, false, false]);
  });
});
