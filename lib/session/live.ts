// Live view: the person sees the isolated page as a stream of viewport frames and can click, scroll and
// type in it. Frames go out as Server-Sent Events from a normal route handler; input comes back as small
// POST batches. This needs no custom server or WebSocket upgrade, and every input request passes the same
// ownership, Origin and lock checks as the rest of the API.
//
// Input rules (enforced here, not in the UI):
// - no input while an agent run holds the session lock (409 busy);
// - no typing into password, payment/sensitive, file or embedded-frame fields;
// - form submissions are stopped in the page (lib/browser/guard.ts FORM_GUARD_SCRIPT) and non-GET
//   navigations are aborted at egress; navigation still goes through the egress guard;
// - after a navigation, syncDocument() (service.ts) records the new page and discards stale edits.
import { z } from "zod";
import type { Page } from "playwright-core";
import { getStore } from "../store";
import { getBrowserAdapter } from "../browser";
import { BrowserGoneError } from "../browser/adapter";
import { redactUrl } from "../security/urls";
import { HttpError, guardEnabled, loadOwned, withLock, reload, save, touchSession } from "./service";

const NAMED_KEYS = ["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"] as const;
const pos = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const button = z.enum(["left", "middle", "right"]).default("left");
const printable = z.string().length(1).refine((c) => c >= " " && c !== "\u007f", "printable character");

/** Pointer coordinates are fractions of the viewport (0..1), so the client needs no viewport size. */
export const LiveEvent = z.discriminatedUnion("t", [
  z.object({ t: z.literal("move"), ...pos }).strict(),
  z.object({ t: z.literal("down"), ...pos, button }).strict(),
  z.object({ t: z.literal("up"), ...pos, button }).strict(),
  z.object({ t: z.literal("wheel"), ...pos, dx: z.number().min(-4000).max(4000), dy: z.number().min(-4000).max(4000) }).strict(),
  z.object({ t: z.literal("key"), key: z.union([z.enum(NAMED_KEYS), printable]) }).strict(),
]);
export type LiveEventT = z.infer<typeof LiveEvent>;
export const LiveInputBody = z.object({ events: z.array(LiveEvent).min(1).max(60) }).strict();

export type BlockedInput = { code: "password" | "sensitive" | "file" | "frame" | "unknown"; message: string };

const BLOCK_MESSAGES: Record<BlockedInput["code"], string> = {
  password: "Typing into password fields is blocked here.",
  sensitive: "Typing into payment or other sensitive fields is blocked here.",
  file: "File inputs are blocked here.",
  frame: "Typing inside embedded frames is blocked here (they often hold login or payment forms).",
  unknown: "The page is changing; try typing again in a moment.",
};

/**
 * Classify the focused element (descending into open shadow roots). Fixed, reviewed callback; runs in the
 * page's main world, so a hostile page can lie about its own fields. The rule protects the person from
 * typing secrets, not the page from itself.
 */
const FOCUS_CHECK = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return null;
  const tag = el.tagName;
  if (tag === "IFRAME" || tag === "FRAME" || tag === "OBJECT" || tag === "EMBED") return "frame";
  if (tag === "INPUT") {
    const t = String(el.type || "").toLowerCase();
    if (t === "password") return "password";
    if (t === "file") return "file";
  }
  const hint = [el.getAttribute("autocomplete"), el.getAttribute("name"), el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder")].join(" ").toLowerCase();
  if (/cc-|card.?(num|number|no)|credit|cvv|cvc|csc|security.?code|expir|iban|routing|account.?(num|number)|ssn|social.?security|one-time-code|passcode|password|\\bpin\\b|\\botp\\b/.test(hint)) return "sensitive";
  return null;
})()`;

async function focusBlock(page: Page): Promise<BlockedInput | null> {
  let code: string | null;
  try {
    code = (await page.evaluate(FOCUS_CHECK)) as string | null;
  } catch {
    code = "unknown";
  }
  if (!code) return null;
  const c = (code in BLOCK_MESSAGES ? code : "unknown") as BlockedInput["code"];
  return { code: c, message: BLOCK_MESSAGES[c] };
}

/** Replay one batch of input on the page. Stops at the first blocked keystroke. */
export async function replayInput(page: Page, events: LiveEventT[]): Promise<{ blocked?: BlockedInput }> {
  const vp = page.viewportSize() ?? { width: 1280, height: 860 };
  const at = (e: { x: number; y: number }) => ({ x: Math.round(e.x * (vp.width - 1)), y: Math.round(e.y * (vp.height - 1)) });
  for (const ev of events) {
    switch (ev.t) {
      case "move": {
        const p = at(ev);
        await page.mouse.move(p.x, p.y);
        break;
      }
      case "down":
      case "up": {
        const p = at(ev);
        await page.mouse.move(p.x, p.y);
        if (ev.t === "down") await page.mouse.down({ button: ev.button });
        else await page.mouse.up({ button: ev.button });
        break;
      }
      case "wheel": {
        const p = at(ev);
        await page.mouse.move(p.x, p.y);
        await page.mouse.wheel(ev.dx, ev.dy);
        break;
      }
      case "key": {
        const blocked = await focusBlock(page);
        if (blocked) return { blocked };
        if (ev.key.length === 1) await page.keyboard.type(ev.key);
        else await page.keyboard.press(ev.key);
        break;
      }
    }
  }
  return {};
}

const INPUT_WINDOW_MS = 10_000;
const INPUT_BATCHES_PER_WINDOW = 300;

export async function liveInput(id: string, ownerId: string, events: LiveEventT[]): Promise<{ ok: true; blocked?: BlockedInput }> {
  guardEnabled();
  let s = await loadOwned(id, ownerId);
  const kv = getStore();
  if ((await kv.incr(`wma:rl:in:${ownerId}:${Math.floor(Date.now() / INPUT_WINDOW_MS)}`, 15)) > INPUT_BATCHES_PER_WINDOW) {
    throw new HttpError(429, "rate_limited", "Too much input in a short time. Slow down a little.");
  }
  try {
    return await withLock(
      id,
      async () => {
        const adapter = await getBrowserAdapter();
        const r = await adapter.withPage(s.handle, (page) => replayInput(page, events));
        s = await reload(s);
        await touchSession(s);
        await save(s);
        return { ok: true as const, ...r };
      },
      15,
    );
  } catch (e) {
    if (e instanceof HttpError && e.code === "busy") throw new HttpError(409, "busy", "The agent is changing the page. Input is paused until it finishes.");
    if (e instanceof BrowserGoneError) throw new HttpError(410, "expired", "Browser session ended");
    throw e;
  }
}

// ---- frame stream ----

const g = globalThis as unknown as { __wmaLive?: Map<string, () => void> };
g.__wmaLive ??= new Map();
const viewers = g.__wmaLive;

const FRAME_INTERVAL_MS = 100; // at most ~10 frames/s reach the client; the latest frame always wins
const HEARTBEAT_MS = 15_000;

/**
 * Open the live frame stream for the session's owner, as SSE events:
 *   ready {width,height} · frame <base64 JPEG> · nav {url} · end {reason}
 * One viewer per session: opening a second stream ends the first.
 */
export async function openLive(id: string, ownerId: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  guardEnabled();
  const s = await loadOwned(id, ownerId);
  const adapter = await getBrowserAdapter();
  if (!adapter.live) throw new HttpError(501, "live_unsupported", "The live view is not available with this browser provider; showing screenshots instead.");
  viewers.get(id)?.();

  const enc = new TextEncoder();
  let closed = false;
  let stop: (() => Promise<void>) | null = null;
  let heartbeat: NodeJS.Timeout | undefined;
  let expiryCheck: NodeJS.Timeout | undefined;
  let flushTimer: NodeJS.Timeout | undefined;
  let end: (reason?: string) => void = () => {};

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          end();
        }
      };
      const send = (event: string, data: string) => write(`event: ${event}\ndata: ${data}\n\n`);
      end = (reason?: string) => {
        if (closed) return;
        if (reason) send("end", JSON.stringify({ reason }));
        closed = true;
        clearInterval(heartbeat);
        clearInterval(expiryCheck);
        clearTimeout(flushTimer);
        if (viewers.get(id) === replaced) viewers.delete(id);
        void stop?.().catch(() => {});
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      const replaced = () => end("replaced");
      viewers.set(id, replaced);
      signal.addEventListener("abort", () => end());

      let pending: string | null = null;
      let lastSent = 0;
      const flush = () => {
        flushTimer = undefined;
        if (pending === null) return;
        send("frame", pending);
        pending = null;
        lastSent = Date.now();
      };
      try {
        stop = await adapter.live!(s.handle, {
          frame: (b64) => {
            pending = b64;
            if (!flushTimer) flushTimer = setTimeout(flush, Math.max(0, FRAME_INTERVAL_MS - (Date.now() - lastSent)));
          },
          navigated: (url) => send("nav", JSON.stringify({ url: redactUrl(url) })),
          closed: () => end("browser_closed"),
        });
      } catch {
        end("unavailable");
        return;
      }
      if (closed) {
        await stop().catch(() => {});
        return;
      }
      send("ready", JSON.stringify({ width: 1280, height: 860 }));
      heartbeat = setInterval(() => write(": ping\n\n"), HEARTBEAT_MS);
      expiryCheck = setInterval(() => {
        loadOwned(id, ownerId).catch(() => end("expired"));
      }, HEARTBEAT_MS);
    },
    cancel() {
      end();
    },
  });
}
