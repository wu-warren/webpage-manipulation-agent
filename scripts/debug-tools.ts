// Dev helper: call runtime tools directly on a fixture. npx tsx scripts/debug-tools.ts heldout/shop-oz.html
import { LocalAdapter } from "../lib/browser/local";
import { callRuntime } from "../lib/runtime/bridge";
import { FIXTURE_ORIGIN } from "../lib/security/urls";
async function main() {
  const a = new LocalAdapter([]);
  const { handle } = await a.open(`${FIXTURE_ORIGIN}/${process.argv[2]}`);
  const K = "__wma_" + "aa".repeat(12);
  await a.withPage(handle, async (p) => {
    const g: any = await callRuntime(p, K, "find_repeated_groups", {});
    console.log(JSON.stringify(g.data.groups.map((x: any) => [x.groupRef, x.itemCount, x.itemSignature, x.coverage])));
    const r: any = await callRuntime(p, K, "extract_records", { groupRef: g.data.groups[0].groupRef, fields: [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }] });
    console.log(JSON.stringify(r.data.records.map((x: any) => [x.values, x.notes])));
    const i: any = await callRuntime(p, K, "inspect_page", {});
    console.log("main:", JSON.stringify(i.data.mainContent)?.slice(0, 200));
  });
  await a.close(handle);
  process.exit(0);
}
main();
