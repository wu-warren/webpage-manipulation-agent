import type { Page } from "playwright-core";

/** Milliseconds from the start of open(): context ready, DOM ready, returned to caller. */
export interface OpenTiming { contextMs: number; domMs: number; totalMs: number }
export interface OpenResult { handle: string; finalUrl: string; title: string; timing?: OpenTiming }

/** Callbacks for a live view of the session's page. */
export interface LiveListener {
  /** A JPEG frame of the viewport, base64-encoded. */
  frame(jpegBase64: string): void;
  /** The main frame navigated (new document or same-document URL change). */
  navigated(url: string): void;
  /** The page or browser went away. */
  closed(): void;
}

/** Browser provider boundary. `handle` and any provider ids/URLs stay server-side. */
export interface BrowserAdapter {
  readonly kind: "local" | "browserbase";
  open(url: string): Promise<OpenResult>;
  /** Connect to the session's page, run fn, then detach without destroying the remote session. */
  withPage<T>(handle: string, fn: (page: Page) => Promise<T>): Promise<T>;
  close(handle: string): Promise<void>;
  /**
   * Optional: stream viewport frames (CDP screencast) until the returned stop function is called.
   * Adapters that cannot hold a page connection open between requests leave this undefined, and the UI
   * falls back to screenshots.
   */
  live?(handle: string, listener: LiveListener): Promise<() => Promise<void>>;
}

export class BrowserGoneError extends Error {}
