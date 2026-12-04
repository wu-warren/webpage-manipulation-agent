// Dev helper: compare our unit prices with the retailer's own per-unit figures on an Amazon search page.
// The page prints e.g. "$11.25 ($0.37/ounce)"; we compute ours independently from the price and the stated size.
// npx tsx scripts/crosscheck-unit-prices.ts "https://www.amazon.com/s?k=ground+coffee" oz
// targetUnit: oz | "fl oz" | lb | unit. Real network; results vary with Amazon's live listings.
import { LocalAdapter } from "../lib/browser/local";
import { callRuntime } from "../lib/runtime/bridge";
import { calculateUnitPrices, type TargetUnit } from "../lib/tools/units";

const SITE_UNIT: Record<string, RegExp> = { oz: /ounce|\boz/i, "fl oz": /fl\.?\s*oz|fluid/i, lb: /pound|\blb/i, unit: /count|each|unit/i };

async function main() {
  const [url, target = "oz"] = process.argv.slice(2);
  if (!url) throw new Error('usage: crosscheck-unit-prices.ts <amazon search url> [oz|"fl oz"|lb|unit]');
  const a = new LocalAdapter();
  const { handle } = await a.open(url);
  const K = "__wma_" + "d".repeat(24);
  await a.withPage(handle, async (p) => {
    const g: any = await callRuntime(p, K, "find_repeated_groups", {});
    if (!g.ok || !g.data.groups[0]) throw new Error("no product group found");
    const grp = g.data.groups[0];
    const r: any = await callRuntime(p, K, "extract_records", { groupRef: grp.groupRef, fields: [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }] });
    const calc = calculateUnitPrices(r.data.records.map((x: any) => ({ ref: x.ref, price: x.values.price, quantity: x.values.quantity })), target as TargetUnit);
    const site: Record<string, string | null> = await p.evaluate(() =>
      Object.fromEntries(
        Array.from(document.querySelectorAll('[data-component-type="s-search-result"]')).map((el) => {
          const h = (el.querySelector("h2") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "";
          const m = (el as HTMLElement).innerText.replace(/\s+/g, " ").match(/\$([\d.,]+)\/\s*([A-Za-z ]+?)\)/);
          return [h, m ? `${m[1]}/${m[2]}` : null];
        }),
      ),
    );
    let agree = 0, compared = 0;
    for (const x of r.data.records) {
      const c = calc.rows.find((y) => y.ref === x.ref)!;
      const title = String(x.values.title ?? "").replace(/\s+/g, " ").trim();
      const s = site[title] ?? null;
      if (!c.rankable) {
        console.log(`UNRANKABLE  ${title.slice(0, 60)} | ${c.reason}`);
        continue;
      }
      if (!s || !SITE_UNIT[target]!.test(s) || (target === "oz" && /fl/i.test(s))) continue;
      compared++;
      const theirs = Number(s.split("/")[0]!.replace(/,/g, ""));
      if (Math.abs(c.unitPrice! - theirs) <= 0.011) agree++;
      else console.log(`DIFF        ${title.slice(0, 50)} | ours ${c.unitPrice!.toFixed(3)} vs site ${s} | price ${x.values.price} size "${String(x.values.quantity).slice(0, 50)}"`);
    }
    console.log(`ranked ${calc.rankedRefs.length}/${r.data.records.length}; agree with the site's own unit price within 1 cent: ${agree}/${compared}`);
  });
  await a.close(handle);
  process.exit(0);
}
main().catch((e) => {
  console.error("ERROR", (e as Error).message);
  process.exit(1);
});
