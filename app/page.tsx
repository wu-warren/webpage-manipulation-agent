"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type Fixture = { id: string; label: string; task: string; ask: string; url: string };
type Cfg = { mode: string; disabled: boolean; approvedDomains: string[]; fixtures: Fixture[]; model: "parley" | "mock" | "unconfigured"; modelName: string | null; browser: string; sessionTtlSec: number };
type Session = { id: string; url: string; title: string; fixture: boolean; adapter: string; expiresAt: string; canUndo: boolean; importedRecipe: string | null; savedRecipe: string | null; transactions: { id: string; instruction: string; status: string; undone: boolean }[]; notice?: string };
type Ev = { type: string; at: number; [k: string]: any };
type LiveEv = { t: "move" | "down" | "up" | "wheel" | "key"; x?: number; y?: number; button?: "left" | "middle" | "right"; dx?: number; dy?: number; key?: string };
type LiveState = "off" | "connecting" | "live" | "fallback";

// Keys forwarded to the live page besides single printable characters (must match lib/session/live.ts).
const NAMED_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const MOVE_INTERVAL_MS = 100;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const clampDelta = (v: number) => Math.round(Math.min(4000, Math.max(-4000, v)));

const EXAMPLES = [
  "Add unit prices per oz and sort by best value",
  "Remove the ads, popups and sponsored content",
  "Make the article text bigger and easier to read",
  "Turn the course list into a table with code, title, units and schedule",
  "Show only vegetarian recipes",
];

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
  return j as T;
}

function rid() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export default function Home() {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [url, setUrl] = useState("");
  const [session, setSession] = useState<Session | null>(null);
  const [shot, setShot] = useState<string | null>(null);
  const [instruction, setInstruction] = useState(EXAMPLES[0]!);
  const [events, setEvents] = useState<Ev[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [useSaved, setUseSaved] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [liveStatus, setLiveStatus] = useState<{ sid: string; state: Exclude<LiveState, "off" | "connecting"> } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inputNote, setInputNote] = useState<string | null>(null);
  const shotUrl = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const liveImg = useRef<HTMLImageElement | null>(null);
  const surface = useRef<HTMLDivElement | null>(null);
  const liveRef = useRef<LiveState>("off");
  const busyRef = useRef(false);
  const queue = useRef<LiveEv[]>([]);
  const pumping = useRef<Promise<void> | null>(null);
  const lastMove = useRef(0);

  useEffect(() => {
    api<Cfg>("/api/config").then(setCfg).catch((e) => setError(String(e.message)));
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const refreshShot = useCallback(async (id: string) => {
    const res = await fetch(`/api/session/${id}/screenshot`, { cache: "no-store" });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      if (res.status === 410 || res.status === 404) setSession(null);
      throw new Error(j?.error?.message ?? "Screenshot failed");
    }
    const blob = await res.blob();
    const u = URL.createObjectURL(blob);
    if (shotUrl.current) URL.revokeObjectURL(shotUrl.current);
    shotUrl.current = u;
    setShot(u);
  }, []);

  const refreshSession = useCallback(async (id: string) => {
    const j = await api<{ session: Session }>(`/api/session/${id}`);
    setSession(j.session);
    setUrl(j.session.url); // the address bar follows the page, like a browser
    if (j.session.notice) setNotice(j.session.notice);
  }, []);

  useEffect(() => {
    busyRef.current = !!busy;
  }, [busy]);
  useEffect(() => {
    if (!inputNote) return;
    const t = setTimeout(() => setInputNote(null), 4000);
    return () => clearTimeout(t);
  }, [inputNote]);

  // Live view: viewport frames arrive as Server-Sent Events; on failure fall back to screenshots.
  const sid = session?.id ?? null;
  const liveState: LiveState = !sid ? "off" : liveStatus?.sid === sid ? liveStatus.state : "connecting";
  useEffect(() => {
    liveRef.current = liveState;
  }, [liveState]);
  useEffect(() => {
    if (!sid) return;
    const setLiveState = (state: "live" | "fallback") => setLiveStatus({ sid, state });
    const es = new EventSource(`/api/session/${sid}/live`);
    let first = true;
    const fallback = () => {
      es.close();
      setLiveState("fallback");
      refreshShot(sid).catch(() => {});
    };
    es.addEventListener("frame", (e) => {
      if (liveImg.current) liveImg.current.src = "data:image/jpeg;base64," + (e as MessageEvent<string>).data;
      if (first) {
        first = false;
        setLiveState("live");
      }
    });
    es.addEventListener("nav", () => {
      refreshSession(sid).catch(() => {});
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
      } else if (reason === "replaced") {
        es.close();
        setLiveState("fallback");
        setNotice("The live view moved to another tab. Showing screenshots here.");
      } else fallback();
    });
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) fallback();
    };
    return () => es.close();
  }, [sid, refreshSession, refreshShot]);

  // Input: events are queued, coalesced (moves, wheel) and sent in order, one request at a time.
  const pump = useCallback((id: string) => {
    if (pumping.current) return pumping.current;
    pumping.current = (async () => {
      while (queue.current.length) {
        const events = queue.current.splice(0, 60).map((e) => (e.t === "wheel" ? { ...e, dx: clampDelta(e.dx ?? 0), dy: clampDelta(e.dy ?? 0) } : e));
        try {
          const res = await fetch(`/api/session/${id}/input`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ events }) });
          const j = await res.json().catch(() => ({}));
          if (!res.ok) {
            queue.current = [];
            if (res.status === 404 || res.status === 410) setSession(null);
            setInputNote(j?.error?.message ?? `Input failed (HTTP ${res.status})`);
            break;
          }
          if (j.blocked) {
            queue.current = queue.current.filter((e) => e.t !== "key");
            setInputNote(j.blocked.message);
          }
        } catch {
          queue.current = [];
          break;
        }
      }
    })().finally(() => {
      pumping.current = null;
    });
    return pumping.current;
  }, []);

  const enqueue = useCallback((ev: LiveEv) => {
    if (!sid) return;
    if (busyRef.current) {
      setInputNote("Input is paused while the agent works.");
      return;
    }
    const q = queue.current;
    const last = q[q.length - 1];
    if (ev.t === "move" && last?.t === "move") q[q.length - 1] = ev;
    else if (ev.t === "wheel" && last?.t === "wheel") {
      last.dx = (last.dx ?? 0) + (ev.dx ?? 0);
      last.dy = (last.dy ?? 0) + (ev.dy ?? 0);
    } else q.push(ev);
    if (q.length > 200) q.splice(0, q.length - 200);
    void pump(sid);
  }, [sid, pump]);

  const point = (e: { clientX: number; clientY: number }) => {
    const r = liveImg.current!.getBoundingClientRect();
    return { x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) };
  };
  const buttonOf = (b: number): "left" | "middle" | "right" => (b === 1 ? "middle" : b === 2 ? "right" : "left");

  // wheel needs a non-passive listener so the outer page does not scroll instead
  useEffect(() => {
    const el = surface.current;
    if (!el || liveState !== "live") return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = liveImg.current?.getBoundingClientRect();
      if (!r || !r.width) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
      const scale = 1280 / r.width; // the frame is shown scaled down; scroll the page by what the person sees move
      enqueue({ t: "wheel", ...point(e), dx: e.deltaX * unit * scale, dy: e.deltaY * unit * scale });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [liveState, enqueue]);

  async function open(target = url, ask?: string) {
    if (!target.trim()) return;
    setError(null);
    setUrl(target);
    if (ask) setInstruction(ask);
    setBusy("Opening the page…");
    setEvents([]);
    try {
      const j = await api<{ session: Session }>("/api/session", { method: "POST", body: JSON.stringify({ url: target }) });
      setNotice(null);
      setShot(null);
      setSession(j.session);
      setUrl(j.session.url);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function run() {
    if (!session) return;
    setError(null);
    setBusy("Agent working…");
    setEvents([]);
    queue.current = [];
    await pumping.current?.catch(() => {}); // let in-flight input finish so the run can take the session lock
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch(`/api/session/${session.id}/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction, requestId: rid(), useSavedRecipe: useSaved }), signal: ac.signal });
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
            setEvents((p) => [...p, ev]);
          } catch {
            /* ignore partial */
          }
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      abortRef.current = null;
      setBusy(null);
      await refreshSession(session.id).catch(() => {});
      if (liveRef.current !== "live") await refreshShot(session.id).catch((e) => setError(e.message));
    }
  }

  async function undo() {
    if (!session) return;
    setBusy("Undoing…");
    setError(null);
    try {
      const j = await api<{ ok: boolean; conflicts: string[]; instruction: string; session: Session }>(`/api/session/${session.id}/undo`, { method: "POST" });
      setSession(j.session);
      setEvents((p) => [...p, { type: "undo", at: Date.now(), ok: j.ok, message: `Undid "${j.instruction}"${j.conflicts.length ? ` — conflicts: ${j.conflicts.join("; ")}` : ""}` }]);
      if (liveRef.current !== "live") await refreshShot(session.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function close() {
    if (!session) return;
    await fetch(`/api/session/${session.id}`, { method: "DELETE" }).catch(() => {});
    setSession(null);
    setShot(null);
    setEvents([]);
    setNotice(null);
  }

  async function importRecipe(file: File) {
    if (!session) return;
    setError(null);
    try {
      if (file.size > 32_000) throw new Error("Recipe file too large (32 KB max)");
      const markdown = await file.text();
      const j = await api<{ title: string; session: Session }>(`/api/session/${session.id}/recipe`, { method: "POST", body: JSON.stringify({ markdown }) });
      setSession(j.session);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const final = [...events].reverse().find((e) => e.type === "final");
  const remaining = session ? Math.max(0, Math.round((Date.parse(session.expiresAt) - now) / 1000)) : 0;
  const steps = events.filter((e) => e.type === "tool_result" || e.type === "error" || e.type === "undo");
  const anySite = cfg?.approvedDomains.includes("*");

  return (
    <>
      <header className="bar">
        <div className="wordmark" aria-label="Webpage Agent">
          <span className="light">Webpage</span> <span className="bold">Agent</span>
        </div>
        <form
          className="address"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <SearchIcon />
          <input type="text" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={anySite ? "Paste any public https:// address" : `https:// address on ${cfg?.approvedDomains.join(", ") ?? "an approved site"}`} aria-label="Page address" spellCheck={false} />
          <button type="submit" className="open" disabled={!!busy || !url.trim()}>
            Open <Chevron />
          </button>
        </form>
        {cfg && (
          <span className={`model ${cfg.model}`} title="Model the agent uses">
            <span className="dot" aria-hidden="true" />
            {cfg.model === "mock" ? "Mock planner, not an LLM" : cfg.model === "parley" ? cfg.modelName : "Model not set up"}
          </span>
        )}
      </header>

      <main className="app">
        <section className="stage" aria-label="Page">
          {!session ? (
            <div className="hero">
              <h1>
                <span className="light">Ask for the webpage</span>
                <span className="bold">you wish you had.</span>
              </h1>
              <p className="sub">Open a public page and say what to change. Your private copy is edited, checked and undoable; the real site is never touched.</p>
              {busy && <p className="working">{busy}</p>}
              {error && <p className="err">{error}</p>}
              <h2 className="demos-title">
                Try a demo page <Chevron />
              </h2>
              <div className="demos">
                {cfg?.fixtures.map((f) => (
                  <button key={f.id} className="demo" onClick={() => void open(f.url, f.ask)} disabled={!!busy}>
                    <span className="task">{f.task}</span>
                    <span className="title">{f.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              <div className="status-row">
                {liveState === "live" ? <span className="live-dot" aria-label="Live" /> : null}
                <span className="page-title">{session.title || session.url}</span>
                {session.fixture && <span className="tag">Demo page</span>}
                <span className="spacer" />
                {liveState === "fallback" && (
                  <button className="ghost small" onClick={() => refreshShot(session.id).catch((e) => setError(e.message))}>
                    Refresh
                  </button>
                )}
                <span className="time" title="Time left in this session">
                  {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")} left
                </span>
              </div>
              {liveState === "fallback" && notice && (
                <div className="notice">
                  {notice} <button className="linkish" onClick={() => setNotice(null)}>Dismiss</button>
                </div>
              )}
              <div className="frame-wrap">
                {liveState !== "fallback" ? (
                  <div
                    ref={surface}
                    className="frame live"
                    tabIndex={0}
                    aria-label="Live view of the page. Click to interact; keys you type go to the page."
                    onMouseDown={(e) => {
                      e.preventDefault();
                      surface.current?.focus();
                      if (liveState === "live") enqueue({ t: "down", ...point(e), button: buttonOf(e.button) });
                    }}
                    onMouseUp={(e) => liveState === "live" && enqueue({ t: "up", ...point(e), button: buttonOf(e.button) })}
                    onMouseMove={(e) => {
                      const t = Date.now();
                      if (liveState !== "live" || t - lastMove.current < MOVE_INTERVAL_MS) return;
                      lastMove.current = t;
                      enqueue({ t: "move", ...point(e) });
                    }}
                    onKeyDown={(e) => {
                      if (liveState !== "live" || e.metaKey || e.ctrlKey || e.altKey) return;
                      if (e.key.length === 1 || NAMED_KEYS.has(e.key)) {
                        e.preventDefault();
                        enqueue({ t: "key", key: e.key });
                      }
                    }}
                    onContextMenu={(e) => e.preventDefault()}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- frames are data: URLs streamed from the isolated browser */}
                    <img ref={liveImg} alt="Live view of the page in the isolated browser" draggable={false} style={{ display: liveState === "live" ? "block" : "none" }} />
                    {liveState !== "live" && <div className="connecting">Connecting to the page…</div>}
                    {/* overlays, so notices never shift the page under the pointer */}
                    {(notice || inputNote) && (
                      <div className="toasts" onMouseDown={(e) => e.stopPropagation()} onMouseUp={(e) => e.stopPropagation()}>
                        {inputNote && <div className="notice">{inputNote}</div>}
                        {notice && (
                          <div className="notice">
                            {notice} <button className="linkish" onClick={() => setNotice(null)}>Dismiss</button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : shot ? (
                  // eslint-disable-next-line @next/next/no-img-element -- blob: URL of a private screenshot
                  <img className="frame" src={shot} alt="Screenshot of the page in the isolated browser" />
                ) : (
                  <div className="frame connecting">Loading a screenshot…</div>
                )}
              </div>
            </>
          )}
        </section>

        <aside className="ask" aria-label="Agent">
          <label className="q" htmlFor="instruction">What should change?</label>
          <textarea id="instruction" value={instruction} onChange={(e) => setInstruction(e.target.value)} maxLength={4000} placeholder="Add unit prices per oz and sort by best value" />
          <details className="fold">
            <summary>
              Examples <Chevron />
            </summary>
            <div className="chips">
              {EXAMPLES.map((x) => (
                <button key={x} className="chip" onClick={() => setInstruction(x)}>
                  {x}
                </button>
              ))}
            </div>
          </details>
          <div className="actions">
            <button className="primary" onClick={run} disabled={!session || !!busy || cfg?.model === "unconfigured"} title={session ? undefined : "Open a page first"}>
              Run <Chevron />
            </button>
            {busy && abortRef.current && (
              <button className="ghost" onClick={() => abortRef.current?.abort()}>
                Cancel
              </button>
            )}
            <button className="ghost" onClick={undo} disabled={!session || !!busy || !session.canUndo}>
              Undo
            </button>
            <button className="ghost" onClick={close} disabled={!session || !!busy}>
              Close page
            </button>
          </div>
          {!session && !busy && <p className="hint">Open a page to start.</p>}
          {cfg?.model === "unconfigured" && <p className="err">The model is not set up. Add the PARLEY_* settings to .env.</p>}
          {session && busy && <p className="working">{busy}</p>}
          {session && error && <p className="err">{error}</p>}

          {final && (
            <div className="result" aria-live="polite">
              <div className={`verdict ${final.status}`}>
                <span className="dot" aria-hidden="true" />
                {STATUS_WORDS[final.status as string] ?? String(final.status)}
                {final.isMock && <span className="tag">Mock planner</span>}
              </div>
              <p className="msg">{final.message}</p>
              {final.question && <p className="question">{final.question}</p>}
              <div className="meta">
                <span>{final.steps} change{final.steps === 1 ? "" : "s"}</span>
                <span>{final.toolCalls} tool calls</span>
                <span>{(final.durationMs / 1000).toFixed(1)} s</span>
                <span>{String(final.model).replace(/^parley:/, "")}</span>
                {final.rolledBack && <span>rolled back</span>}
              </div>
            </div>
          )}

          {steps.length > 0 && (
            <ol className="steps" aria-live="polite">
              {steps.map((e, i) => (
                <li key={i} className={e.type === "tool_result" ? (e.ok ? "ok" : "bad") : e.type === "error" ? "bad" : "ok"}>
                  <span className="mark" aria-hidden="true">{e.type === "undo" ? "↶" : e.ok === false || e.type === "error" ? "✗" : "✓"}</span>
                  <span>
                    {e.type === "tool_result" ? (
                      <>
                        <span className="step-name">{humanize(e.name)}</span> <span className="step-sum">{e.summary}</span>
                      </>
                    ) : (
                      e.message
                    )}
                  </span>
                </li>
              ))}
            </ol>
          )}

          {events.length > 0 && (
            <details className="fold">
              <summary>
                Verification details <Chevron />
              </summary>
              <div className="trace">
                {events.map((e, i) => (
                  <EventRow key={i} e={e} />
                ))}
              </div>
            </details>
          )}

          <details className="fold">
            <summary>
              Knowledge (OKF) <Chevron />
            </summary>
            <div className="okf">
              <a className={`ghost small${session ? "" : " disabled"}`} href={session ? `/api/session/${session.id}/export` : undefined} aria-disabled={!session}>
                Export OKF bundle
              </a>
              <label className={`ghost small${session ? "" : " disabled"}`}>
                Import recipe (.md)
                <input type="file" accept=".md,text/markdown" hidden disabled={!session} onChange={(e) => e.target.files?.[0] && importRecipe(e.target.files[0])} />
              </label>
              <label className="check">
                <input type="checkbox" checked={useSaved} onChange={(e) => setUseSaved(e.target.checked)} disabled={!session?.savedRecipe} />
                <span>Reuse my last verified recipe{session?.savedRecipe ? `: ${session.savedRecipe}` : " (none yet)"}</span>
              </label>
              {session?.importedRecipe && <p className="hint">Imported recipe: {session.importedRecipe}</p>}
            </div>
          </details>
        </aside>
      </main>
    </>
  );
}

const STATUS_WORDS: Record<string, string> = {
  verified: "Verified",
  partial: "Partly done",
  failed: "Failed",
  refused: "Refused",
  needs_clarification: "Needs your answer",
  no_change: "No change",
};

function humanize(name: unknown) {
  const s = String(name ?? "").replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function Chevron() {
  return (
    <svg className="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg className="search" width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="8.5" cy="8.5" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="m13 13 4.5 4.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function EventRow({ e }: { e: Ev }) {
  switch (e.type) {
    case "started":
      return <div className="ev">Run started with {e.isMock ? "the mock planner" : String(e.model).replace(/^parley:/, "")}</div>;
    case "model":
      return e.text ? <div className="ev">{e.text}</div> : null;
    case "tool_started":
      return (
        <div className="ev">
          Calling <span className="name">{e.name}</span>{" "}
          <details className="args">
            <summary>arguments</summary>
            <code>{JSON.stringify(e.args)}</code>
          </details>
        </div>
      );
    case "tool_result":
      return (
        <div className={`ev ${e.ok ? "ok" : "bad"}`}>
          {e.ok ? "✓" : "✗"} <span className="name">{e.name}</span> {e.summary} <span className="ms">{e.ms} ms</span>
        </div>
      );
    case "verification":
      return (
        <div className="ev">
          Checks after {e.tool}:
          {(e.results as { assertion: string; pass: boolean }[]).map((r, i) => (
            <div key={i} className={`check-row ${r.pass ? "ok" : "bad"}`}>
              {r.pass ? "✓" : "✗"} {r.assertion}
            </div>
          ))}
        </div>
      );
    case "error":
      return <div className="ev bad">Error: {e.message}</div>;
    case "undo":
      return <div className={`ev ${e.ok ? "ok" : "warn"}`}>↶ {e.message}</div>;
    default:
      return null;
  }
}
