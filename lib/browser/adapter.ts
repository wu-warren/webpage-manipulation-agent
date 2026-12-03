import type { Page } from "playwright-core";

export interface OpenResult { handle: string; finalUrl: string; title: string }

/** Browser provider boundary. `handle` and any provider ids/URLs stay server-side. */
export interface BrowserAdapter {
  readonly kind: "local" | "browserbase";
  open(url: string): Promise<OpenResult>;
  /** Connect to the session's page, run fn, then detach without destroying the remote session. */
  withPage<T>(handle: string, fn: (page: Page) => Promise<T>): Promise<T>;
  close(handle: string): Promise<void>;
}

export class BrowserGoneError extends Error {}
