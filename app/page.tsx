"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type Cfg = { mode: string; disabled: boolean; defaultUrl: string; model: "parley" | "mock" | "unconfigured"; modelName: string | null; browser: string; sessionTtlSec: number };
type Session = { id: string; url: string; title: string; fixture: boolean; adapter: string; expiresAt: string; canUndo: boolean; importedRecipe: string | null; savedRecipe: string | null; transactions: { id: string; instruction: string; status: string; undone: boolean }[] };
type Ev = { type: string; at: number; [k: string]: any };
type Turn = { id: string; instruction: string; events: Ev[]; error?: string; note?: string };

const CHIPS = ["Make the text bigger and easier to read", "Dark mode", "Remove the sidebar", "Add a 3-line summary at the top"];

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(j?.error?.message ?? `HTTP ${res.status}`) as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  return j as T;
}

function rid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function hostOf(u: string) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const SPECIAL_KEYS = new Set(["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Delete", "Home", "End", "PageUp", "PageDown"]);

export default function Home() {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [address, setAddress] = useState("");
  const [session, setSession] = useState<Session | null>(null);
  const [shot, setShot] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [menu, setMenu] = useState(false);
  const [useSaved, setUseSaved] = useState(false);
  const shotUrl = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const chatRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const typeBuf = useRef<{ text: string; timer: ReturnType<typeof setTimeout> | null }>({ text: "", timer: null });
  sessionRef.current = session;

  const refreshShot = useCallback(async (id: string) => {
    const res = await fetch(`/api/session/${id}/screenshot`, { cache: "no-store" });
    if (!res.ok) {
      if (res.status === 410 || res.status === 404) setSession(null);
      throw new Error("Could not capture the page");
    }
    const u = URL.createObjectURL(await res.blob());
    if (shotUrl.current) URL.revokeObjectURL(shotUrl.current);
    shotUrl.current = u;
    setShot(u);
  }, []);

  const openUrl = useCallback(
    async (url: string) => {
      setPageError(null);
      setLoading("open");
      try {
        const j = await api<{ session: Session }>("/api/session", { method: "POST", body: JSON.stringify({ url }) });
        setSession(j.session);
        setAddress(j.session.url);
        await refreshShot(j.session.id);
        viewportRef.current?.scrollTo(0, 0);
      } catch (e) {
        setPageError((e as Error).message);
      } finally {
        setLoading(null);
      }
    },
    [refreshShot],
  );

  useEffect(() => {
    api<Cfg>("/api/config")
      .then((c) => {
        setCfg(c);
        setAddress(c.defaultUrl);
        void openUrl(c.defaultUrl);
      })
      .catch((e) => setPageError(String(e.message)));
  }, [openUrl]);

  useEffect(() => {
    chatRef.current?.scrollTo(0, chatRef.current.scrollHeight);
  }, [turns]);

  /** Run a session action; if the browser session expired, reopen the current page. */
  async function sessionAction(fn: (s: Session) => Promise<void>) {
    const s = sessionRef.current;
    if (!s) return openUrl(address || cfg?.defaultUrl || "");
    try {
      await fn(s);
    } catch (e) {
      const st = (e as { status?: number }).status;
      if (st === 404 || st === 410) {
        setSession(null);
        return openUrl(s.url);
      }
      setPageError((e as Error).message);
    }
  }

  async function navigate(body: { action: "goto"; url: string } | { action: "back" | "forward" | "reload" }) {
    setPageError(null);
    if (!sessionRef.current && body.action === "goto") return openUrl(body.url);
    setLoading(body.action);
    await sessionAction(async (s) => {
      const j = await api<{ session: Session }>(`/api/session/${s.id}/navigate`, { method: "POST", body: JSON.stringify(body) });
      setSession(j.session);
      setAddress(j.session.url);
      await refreshShot(s.id);
      viewportRef.current?.scrollTo(0, 0);
    });
    setLoading(null);
  }

  async function sendInput(body: Record<string, unknown>) {
    if (running) return;
    setLoading("input");
    await sessionAction(async (s) => {
      const j = await api<{ session: Session; navigated: boolean }>(`/api/session/${s.id}/input`, { method: "POST", body: JSON.stringify(body) });
      setSession(j.session);
      setAddress(j.session.url);
      await refreshShot(s.id);
      if (j.navigated) viewportRef.current?.scrollTo(0, 0);
    });
    setLoading(null);
  }

  function onPageClick(e: React.MouseEvent<HTMLImageElement>) {
    const img = e.currentTarget;
    const r = img.getBoundingClientRect();
    const scale = img.naturalWidth / r.width;
    void sendInput({ type: "click", x: (e.clientX - r.left) * scale, y: (e.clientY - r.top) * scale });
    viewportRef.current?.focus();
  }

  function onPageKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!session || running || e.metaKey || e.ctrlKey || e.altKey) return;
    const buf = typeBuf.current;
    const flush = () => {
      if (buf.timer) clearTimeout(buf.timer);
      buf.timer = null;
      const text = buf.text;
      buf.text = "";
      return text ? sendInput({ type: "text", text }) : Promise.resolve();
    };
    if (e.key.length === 1) {
      e.preventDefault();
      buf.text += e.key;
      if (buf.timer) clearTimeout(buf.timer);
      buf.timer = setTimeout(() => void flush(), 450);
    } else if (SPECIAL_KEYS.has(e.key) && !["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) {
      e.preventDefault();
      void flush().then(() => sendInput({ type: "key", key: e.key }));
    }
  }

  async function run() {
    const text = instruction.trim();
    if (!text || running) return;
    if (!sessionRef.current) await openUrl(address || cfg?.defaultUrl || "");
    const s = sessionRef.current;
    if (!s) return;
    const turnId = rid();
    setTurns((t) => [...t, { id: turnId, instruction: text, events: [] }]);
    setInstruction("");
    setRunning(true);
    const ac = new AbortController();
    abortRef.current = ac;
    const patch = (fn: (t: Turn) => Turn) => setTurns((all) => all.map((t) => (t.id === turnId ? fn(t) : t)));
    try {
      const res = await fetch(`/api/session/${s.id}/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction: text, requestId: rid(), useSavedRecipe: useSaved }), signal: ac.signal });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line) as Ev;
            patch((t) => ({ ...t, events: [...t.events, ev] }));
          } catch {
            /* partial line */
          }
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") patch((t) => ({ ...t, error: (e as Error).message }));
      else patch((t) => ({ ...t, error: "Stopped." }));
    } finally {
      abortRef.current = null;
      setRunning(false);
      try {
        const j = await api<{ session: Session }>(`/api/session/${s.id}`);
        setSession(j.session);
        setAddress(j.session.url);
      } catch {
        /* expired */
      }
      await refreshShot(s.id).catch(() => {});
    }
  }

  async function undo() {
    setLoading("undo");
    await sessionAction(async (s) => {
      const j = await api<{ ok: boolean; conflicts: string[]; instruction: string; session: Session }>(`/api/session/${s.id}/undo`, { method: "POST" });
      setSession(j.session);
      setTurns((t) => [...t, { id: rid(), instruction: "", events: [], note: `Undid "${j.instruction}"${j.conflicts.length ? ` (conflicts: ${j.conflicts.join("; ")})` : ""}` }]);
      await refreshShot(s.id);
    });
    setLoading(null);
  }

  async function importRecipe(file: File) {
    setMenu(false);
    await sessionAction(async (s) => {
      if (file.size > 32_000) throw new Error("Recipe file too large (32 KB max)");
      const j = await api<{ title: string; session: Session }>(`/api/session/${s.id}/recipe`, { method: "POST", body: JSON.stringify({ markdown: await file.text() }) });
      setSession(j.session);
      setTurns((t) => [...t, { id: rid(), instruction: "", events: [], note: `Imported recipe: ${j.title}` }]);
    });
  }

  const host = hostOf(session?.url ?? address);
  const busy = !!loading;

  return (
    <div className="app">
      <section className="browser">
        <div className="tabs">
          <div className="tab" title={session?.title}>
            <span className="fav">{(session?.title?.[0] ?? host[0] ?? "•").toUpperCase()}</span>
            <span className="tab-title">{session?.title || host || "New tab"}</span>
          </div>
        </div>
        <div className="toolbar">
          <button className="nav" title="Back" aria-label="Back" disabled={!session || busy || running} onClick={() => navigate({ action: "back" })}>
            ←
          </button>
          <button className="nav" title="Forward" aria-label="Forward" disabled={!session || busy || running} onClick={() => navigate({ action: "forward" })}>
            →
          </button>
          <button className="nav" title="Reload (discards edits)" aria-label="Reload" disabled={!session || busy || running} onClick={() => navigate({ action: "reload" })}>
            ↻
          </button>
          <form
            className="omni"
            onSubmit={(e) => {
              e.preventDefault();
              if (address.trim()) void navigate({ action: "goto", url: address.trim() });
            }}
          >
            <span className="lock">{(session?.url ?? address).startsWith("http://") ? "⚠︎" : "🔒"}</span>
            <input value={address} onChange={(e) => setAddress(e.target.value)} onFocus={(e) => e.target.select()} aria-label="Address bar" placeholder="Search or type a URL" spellCheck={false} disabled={running} />
          </form>
        </div>
        <div className="viewport" ref={viewportRef} tabIndex={0} onKeyDown={onPageKey}>
          {(busy || running) && <div className="loading" />}
          {pageError && (
            <div className="page-error">
              {pageError}
              <button className="link" onClick={() => setPageError(null)}>dismiss</button>
            </div>
          )}
          {shot ? (
            // eslint-disable-next-line @next/next/no-img-element -- blob: URL of the remote browser screenshot
            <img src={shot} alt={session?.title ?? "Page"} onClick={onPageClick} className={busy || running ? "dim" : ""} draggable={false} />
          ) : (
            <div className="empty">{loading === "open" ? "Loading…" : "Enter a URL above."}</div>
          )}
        </div>
      </section>

      <aside className="side">
        <div className="side-head">
          <b>Page agent</b>
          <span className="model">{cfg?.model === "mock" ? "MOCK planner" : cfg?.model === "parley" ? `Parley · ${cfg.modelName}` : cfg ? "model not configured" : ""}</span>
        </div>
        <div className="chat" ref={chatRef} aria-live="polite">
          {turns.length === 0 && <div className="hint">Ask for any change to this page: edit text, restyle, add or remove content, click through, or ask a question about it.</div>}
          {turns.map((t) => (
            <TurnView key={t.id} t={t} live={running && t === turns[turns.length - 1]} />
          ))}
        </div>
        <div className="composer">
          <div className="chips">
            {CHIPS.map((c) => (
              <button key={c} className="chip" onClick={() => setInstruction(c)}>
                {c}
              </button>
            ))}
          </div>
          <textarea
            value={instruction}
            placeholder="Ask to change this page…"
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void run();
              }
            }}
            aria-label="Instruction"
          />
          <div className="row">
            {running ? (
              <button className="btn" onClick={() => abortRef.current?.abort()}>Stop</button>
            ) : (
              <button className="btn" onClick={run} disabled={!instruction.trim() || cfg?.model === "unconfigured" || busy}>Run</button>
            )}
            <button className="btn sec" onClick={undo} disabled={!session?.canUndo || busy || running}>Undo</button>
            <div className="menu-wrap">
              <button className="menu-btn" onClick={() => setMenu((m) => !m)} aria-label="More">⋯</button>
              {menu && (
                <div className="menu" onMouseLeave={() => setMenu(false)}>
                  <a href={session ? `/api/session/${session.id}/export` : undefined} onClick={() => setMenu(false)} aria-disabled={!session}>
                    Export OKF bundle
                  </a>
                  <label>
                    Import recipe (.md)
                    <input type="file" accept=".md,text/markdown" hidden disabled={!session} onChange={(e) => e.target.files?.[0] && importRecipe(e.target.files[0])} />
                  </label>
                  <label className="check">
                    <input type="checkbox" checked={useSaved} onChange={(e) => setUseSaved(e.target.checked)} disabled={!session?.savedRecipe} />
                    <span>Reuse last recipe{session?.savedRecipe ? `: ${session.savedRecipe}` : " (none yet)"}</span>
                  </label>
                </div>
              )}
            </div>
          </div>
          {cfg?.model === "unconfigured" && <div className="err">Runtime model not configured (set PARLEY_* in .env).</div>}
        </div>
      </aside>
    </div>
  );
}

function TurnView({ t, live }: { t: Turn; live: boolean }) {
  if (t.note) return <div className="note">↶ {t.note}</div>;
  const final = [...t.events].reverse().find((e) => e.type === "final");
  const tools = t.events.filter((e) => e.type === "tool_result");
  const errEv = t.events.find((e) => e.type === "error");
  const thinking = [...t.events].reverse().find((e) => e.type === "model" && e.text);
  return (
    <>
      <div className="msg-user">{t.instruction}</div>
      <div className="msg-agent">
        {final ? (
          <>
            <span className={`pill ${final.status}`}>{String(final.status).replace("_", " ")}</span>
            {final.isMock && <span className="pill mock">mock</span>}
            <div className="msg-text">{final.message}</div>
            {final.question && <div className="q">{final.question}</div>}
          </>
        ) : live ? (
          <div className="working">
            <span className="dot" /> {tools.length ? `${tools[tools.length - 1]!.name}…` : "Thinking…"}
          </div>
        ) : null}
        {(t.error || (errEv && !final)) && <div className="err">{t.error ?? errEv?.message}</div>}
        {(tools.length > 0 || thinking) && (
          <details open={live}>
            <summary>
              {tools.length} tool call{tools.length === 1 ? "" : "s"}
              {final ? ` · ${(final.durationMs / 1000).toFixed(1)} s` : ""}
            </summary>
            {t.events.map((e, i) => (
              <EventRow key={i} e={e} />
            ))}
          </details>
        )}
      </div>
    </>
  );
}

function EventRow({ e }: { e: Ev }) {
  switch (e.type) {
    case "model":
      return e.text ? <div className="step muted">💬 {e.text}</div> : null;
    case "tool_started":
      return (
        <details className="step args">
          <summary>→ {e.name}</summary>
          <code>{JSON.stringify(e.args)}</code>
        </details>
      );
    case "tool_result":
      return (
        <div className={`step ${e.ok ? "ok" : "bad"}`}>
          {e.ok ? "✓" : "✗"} {e.name} <span className="muted">{e.summary}</span>
        </div>
      );
    case "verification":
      return (
        <div className="step">
          {(e.results as { assertion: string; pass: boolean }[]).map((r, i) => (
            <div key={i} className={r.pass ? "ok" : "bad"}>
              {r.pass ? "✓" : "✗"} {r.assertion}
            </div>
          ))}
        </div>
      );
    default:
      return null;
  }
}
