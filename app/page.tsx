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

type LiveEv = { t: "move" | "down" | "up" | "wheel" | "key"; x?: number; y?: number; button?: "left" | "middle" | "right"; dx?: number; dy?: number; key?: string };
type LiveState = "connecting" | "live" | "fallback";
// Keys forwarded besides single printable characters (must match lib/session/live.ts).
const NAMED_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const MOVE_INTERVAL_MS = 100;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const clampDelta = (v: number) => Math.round(Math.min(4000, Math.max(-4000, v)));
const buttonOf = (b: number): "left" | "middle" | "right" => (b === 1 ? "middle" : b === 2 ? "right" : "left");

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
  const frameRef = useRef<HTMLImageElement | null>(null);
  const queue = useRef<LiveEv[]>([]);
  const pumping = useRef<Promise<void> | null>(null);
  const lastMove = useRef(0);
  const runningRef = useRef(false);
  const [live, setLive] = useState<{ sid: string; state: LiveState } | null>(null);
  sessionRef.current = session;
  runningRef.current = running;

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
        if (liveStateRef.current === "fallback") await refreshShot(j.session.id).catch(() => {});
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
      if (liveStateRef.current === "fallback") await refreshShot(s.id);
    });
    setLoading(null);
  }

  // ---- live view: viewport frames over Server-Sent Events; screenshots if unavailable ----
  const sid = session?.id ?? null;
  const liveState: LiveState = !sid ? "connecting" : live?.sid === sid ? live.state : "connecting";
  const liveStateRef = useRef<LiveState>("connecting");
  liveStateRef.current = liveState;

  const syncSession = useCallback(async (id: string) => {
    try {
      const j = await api<{ session: Session }>(`/api/session/${id}`);
      setSession(j.session);
      setAddress(j.session.url);
    } catch (e) {
      const st = (e as { status?: number }).status;
      if (st === 404 || st === 410) setSession(null);
    }
  }, []);

  useEffect(() => {
    if (!sid) return;
    const es = new EventSource(`/api/session/${sid}/live`);
    let first = true;
    const fallback = () => {
      es.close();
      setLive({ sid, state: "fallback" });
      refreshShot(sid).catch(() => {});
    };
    es.addEventListener("frame", (e) => {
      if (frameRef.current) frameRef.current.src = "data:image/jpeg;base64," + (e as MessageEvent<string>).data;
      if (first) {
        first = false;
        setLive({ sid, state: "live" });
      }
    });
    let navTimer: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("nav", () => {
      void syncSession(sid);
      clearTimeout(navTimer);
      navTimer = setTimeout(() => void syncSession(sid), 1500); // pick up the title once the page has loaded
    });
    es.addEventListener("end", (e) => {
      let reason = "";
      try {
        reason = JSON.parse((e as MessageEvent<string>).data).reason;
      } catch {
        /* ignore */
      }
      if (reason === "expired" || reason === "browser_closed") {
        es.close();
        setSession(null);
      } else fallback();
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) fallback();
    };
    return () => {
      clearTimeout(navTimer);
      es.close();
    };
  }, [sid, refreshShot, syncSession]);

  // Input is queued, coalesced (moves, wheel) and sent in order, one request at a time.
  const pump = useCallback(
    (id: string) => {
      if (pumping.current) return pumping.current;
      pumping.current = (async () => {
        while (queue.current.length) {
          const events = queue.current.splice(0, 60).map((e) => (e.t === "wheel" ? { ...e, dx: clampDelta(e.dx ?? 0), dy: clampDelta(e.dy ?? 0) } : e));
          try {
            const res = await fetch(`/api/session/${id}/input`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ events }) });
            if (!res.ok) {
              const j = await res.json().catch(() => ({}));
              queue.current = [];
              if (res.status === 404 || res.status === 410) setSession(null);
              else setPageError(j?.error?.message ?? `Input failed (HTTP ${res.status})`);
              break;
            }
          } catch {
            queue.current = [];
            break;
          }
        }
        if (liveStateRef.current === "fallback") {
          await new Promise((r) => setTimeout(r, 400));
          await syncSession(id);
          await refreshShot(id).catch(() => {});
        }
      })().finally(() => {
        pumping.current = null;
      });
      return pumping.current;
    },
    [refreshShot, syncSession],
  );

  const enqueue = useCallback(
    (ev: LiveEv) => {
      const id = sessionRef.current?.id;
      if (!id || runningRef.current) return;
      const q = queue.current;
      const last = q[q.length - 1];
      if (ev.t === "move" && last?.t === "move") q[q.length - 1] = ev;
      else if (ev.t === "wheel" && last?.t === "wheel") {
        last.dx = (last.dx ?? 0) + (ev.dx ?? 0);
        last.dy = (last.dy ?? 0) + (ev.dy ?? 0);
      } else q.push(ev);
      if (q.length > 200) q.splice(0, q.length - 200);
      void pump(id);
    },
    [pump],
  );

  const point = (e: { clientX: number; clientY: number }) => {
    const r = frameRef.current!.getBoundingClientRect();
    return { x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) };
  };

  // wheel needs a non-passive listener so the app itself does not scroll
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const r = frameRef.current?.getBoundingClientRect();
      if (!r || !r.width) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
      const scale = 1280 / r.width; // the frame is scaled; scroll the page by what the person sees move
      enqueue({ t: "wheel", ...point(e), dx: e.deltaX * unit * scale, dy: e.deltaY * unit * scale });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [enqueue]);

  function onPageKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!session || running || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key.length === 1 || NAMED_KEYS.has(e.key)) {
      e.preventDefault();
      enqueue({ t: "key", key: e.key });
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
      if (liveStateRef.current === "fallback") await refreshShot(s.id).catch(() => {});
    }
  }

  async function undo() {
    setLoading("undo");
    await sessionAction(async (s) => {
      const j = await api<{ ok: boolean; conflicts: string[]; instruction: string; session: Session }>(`/api/session/${s.id}/undo`, { method: "POST" });
      setSession(j.session);
      setTurns((t) => [...t, { id: rid(), instruction: "", events: [], note: `Undid "${j.instruction}"${j.conflicts.length ? ` (conflicts: ${j.conflicts.join("; ")})` : ""}` }]);
      if (liveStateRef.current === "fallback") await refreshShot(s.id);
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
          {session ? (
            <div
              className="frame-wrap"
              onMouseDown={(e) => {
                if (!frameRef.current || e.target !== frameRef.current) return;
                e.preventDefault();
                viewportRef.current?.focus();
                enqueue({ t: "down", ...point(e), button: buttonOf(e.button) });
              }}
              onMouseUp={(e) => frameRef.current && e.target === frameRef.current && enqueue({ t: "up", ...point(e), button: buttonOf(e.button) })}
              onMouseMove={(e) => {
                const t = Date.now();
                if (liveState !== "live" || !frameRef.current || t - lastMove.current < MOVE_INTERVAL_MS) return;
                lastMove.current = t;
                enqueue({ t: "move", ...point(e) });
              }}
              onContextMenu={(e) => e.preventDefault()}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- live frames (data: URLs) or a screenshot blob */}
              <img
                ref={frameRef}
                src={liveState === "fallback" ? (shot ?? undefined) : undefined}
                alt={session.title || "Page"}
                className={busy || running ? "dim" : ""}
                draggable={false}
                style={{ display: liveState === "live" || (liveState === "fallback" && shot) ? "block" : "none" }}
              />
              {liveState === "connecting" && <div className="empty">Connecting to the page…</div>}
            </div>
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
