// Dev helper: exercise read-only tools (and one reversible edit + undo) on real approved pages.
// npx tsx scripts/probe-real.ts https://en.wikipedia.org/wiki/Coffee
import { LocalAdapter } from "../lib/browser/local";
import { callRuntime } from "../lib/runtime/bridge";

async function main() {
  const url = process.argv[2]!;
  const a = new LocalAdapter([new URL(url).hostname]);
  const t0 = Date.now();
  const { handle, title } = await a.open(url);
  console.log("opened", title, Date.now() - t0, "ms");
  const K = "__wma_" + "bb".repeat(12);
  await a.withPage(handle, async (p) => {
    const time = async (name: string, args: unknown) => {
      const s = Date.now();
      const r: any = await callRuntime(p, K, name, args);
      console.log(`${name}: ok=${r.ok} ${Date.now() - s}ms ${JSON.stringify(r).length}B ${r.ok ? "" : JSON.stringify(r.error)}`);
      return r;
    };
    const i = await time("inspect_page", {});
    if (i.ok) {
      console.log("  main:", i.data.mainContent?.desc, i.data.mainContent?.textLength, "| distractions:", i.data.distractionCandidates.map((d: any) => d.desc + "[" + d.reasons + "]").slice(0, 8).join(" "), "| truncated", i.data.truncated, i.data.stats);
    }
    const g = await time("find_repeated_groups", {});
    if (g.ok) for (const x of g.data.groups.slice(0, 3)) console.log("  group", x.itemCount, x.itemSignature, JSON.stringify(x.coverage), "|", x.samples[0]?.slice(0, 80));
    if (g.ok && g.data.groups[0]) {
      const r = await time("extract_records", { groupRef: g.data.groups[0].groupRef, fields: [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "link", kind: "link" }] });
      if (r.ok) console.log("  rec0", JSON.stringify(r.data.records[0]?.values));
    }
    const m = i.ok && i.data.mainContent?.ref;
    if (m) {
      const s = await time("set_styles", { refs: [m], styles: { "font-size": "18px", "line-height": "1.6" }, txId: "probe" });
      if (s.ok) await time("undo_steps", { stepIds: [s.data.stepId] });
    }
  });
  await a.close(handle);
  process.exit(0);
}
main();
