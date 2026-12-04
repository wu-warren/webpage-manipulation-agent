// Page-load waiting policy.
// Opening and navigating return as soon as the DOM is ready (the live view shows the rest as it loads).
// Before the agent inspects a page, settlePage gives a still-loading page a bounded chance to finish.
import type { Page } from "playwright-core";
import { evaluateWithTimeout } from "../runtime/bridge";

export const DOM_READY_TIMEOUT_MS = 20_000;
const LOAD_WAIT_MS = 5_000;
const IDLE_WAIT_MS = 1_500;

/** Returns immediately when the page already fired `load`; otherwise waits ≤5 s for load and ≤1.5 s for network quiet. */
export async function settlePage(page: Page, signal?: AbortSignal): Promise<void> {
  const complete = await evaluateWithTimeout<boolean>(page, `document.readyState === "complete"`, 5_000).catch(() => false);
  if (complete || signal?.aborted) return;
  await page.waitForLoadState("load", { timeout: LOAD_WAIT_MS }).catch(() => {});
  if (signal?.aborted) return;
  await page.waitForLoadState("networkidle", { timeout: IDLE_WAIT_MS }).catch(() => {});
}
