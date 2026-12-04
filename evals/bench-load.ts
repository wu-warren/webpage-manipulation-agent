// Page-open benchmark: how long LocalAdapter.open() takes on real public sites, and how long until the
// page has really finished loading. Usage: npx tsx evals/bench-load.ts [--label x] [--repeat 2]
// Prints a table and writes evals/results/<time>-load-<label>.json. Needs network access.
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { LocalAdapter } from "../lib/browser/local";

const SITES = [
  "https://en.wikipedia.org/wiki/Alan_Turing",
  "https://www.bbc.com/news",
  "https://www.cnn.com/",
  "https://www.allrecipes.com/",
  "https://github.com/microsoft/playwright",
  "https://www.theverge.com/",
  "https://news.ycombinator.com/",
  "https://www.nytimes.com/",
];

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};

async function main() {
  const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
  const label = arg("--label") ?? "";
  const repeat = Number(arg("--repeat") ?? 1);
  const adapter = new LocalAdapter({ maxSessions: 4 });
  // warm the browser so the first site does not pay Chromium's launch
  const warm = await adapter.open("https://example.com/").catch(() => null);
  if (warm) await adapter.close(warm.handle);
  const rows: any[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const url of SITES) {
      const t0 = Date.now();
      try {
        const o = await adapter.open(url);
        const openMs = Date.now() - t0;
        // when would the page have fully loaded? (load event, bounded)
        const loadedMs = await adapter.withPage(o.handle, async (p) => {
          await p.waitForLoadState("load", { timeout: 15_000 }).catch(() => {});
          return Date.now() - t0;
        });
        rows.push({ url, openMs, domMs: o.timing?.domMs ?? null, loadedMs });
        await adapter.close(o.handle);
      } catch (e) {
        rows.push({ url, error: String((e as Error).message).slice(0, 120) });
      }
      const x = rows[rows.length - 1];
      console.log(`${x.error ? "ERR " : ""}${url.padEnd(46)} open=${x.openMs ?? "-"}ms dom=${x.domMs ?? "-"}ms load=${x.loadedMs ?? "-"}ms${x.error ? " " + x.error : ""}`);
    }
  }
  const ok = rows.filter((x) => !x.error);
  const summary = { n: ok.length, errors: rows.length - ok.length, medianOpenMs: median(ok.map((x) => x.openMs)), medianDomMs: median(ok.map((x) => x.domMs)), medianLoadedMs: median(ok.map((x) => x.loadedMs)), totalOpenMs: ok.reduce((a, x) => a + x.openMs, 0) };
  console.log(`\nmedian open ${summary.medianOpenMs} ms | median DOM ready ${summary.medianDomMs} ms | median load event ${summary.medianLoadedMs} ms | ${summary.errors} errors`);
  const out = { generatedAt: new Date().toISOString(), label, summary, rows };
  const dir = path.resolve(__dirname, "results");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${out.generatedAt.replace(/[:.]/g, "-")}-load${label ? "-" + label : ""}.json`), JSON.stringify(out, null, 2));
  process.exit(0);
}
main();
