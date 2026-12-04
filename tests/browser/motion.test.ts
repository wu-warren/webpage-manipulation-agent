// reduce_motion against a fixture with every kind of motion we handle (and two we cannot: a CSS background
// GIF and an iframe). Asserts the freeze, the "never blank" still frames, content added later, the
// screenshot check, and that undo restores the original DOM and restarts exactly what was running.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "4d".repeat(12);
const URL = `${FIXTURE_ORIGIN}/dev/motion.html`;

/** body HTML with attributes in canonical order (re-adding autoplay on undo appends it last). */
function canonicalBody(page: Page) {
  return page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement;
    clone.querySelector("#search")!.removeAttribute("placeholder"); // the fixture's own ticker keeps changing it
    for (const el of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
      const attrs = Array.from(el.attributes).map((a) => [a.name, a.value] as const).sort(([a], [b]) => a.localeCompare(b));
      for (const [n] of attrs) el.removeAttribute(n);
      for (const [n, v] of attrs) el.setAttribute(n, v);
    }
    return clone.outerHTML;
  });
}

/** Page state relevant to motion, read with a fixed probe (not through the runtime under test). */
function probe(page: Page) {
  return page.evaluate(() => {
    const $ = (id: string) => document.getElementById(id)!;
    const vid = $("vid") as HTMLVideoElement;
    const gif = $("gif") as HTMLImageElement;
    const frame = gif.previousElementSibling as HTMLCanvasElement | null;
    const isFrame = !!frame && frame.tagName === "CANVAS" && frame.getAttribute("data-wma-generated") === "motion-frame";
    let framePixel: number[] | null = null;
    if (isFrame) {
      const d = frame!.getContext("2d")!.getImageData(Math.floor(frame!.width / 2), Math.floor(frame!.height / 2), 1, 1).data;
      framePixel = Array.from(d);
    }
    const play = (el: Element) => el.getAnimations().map((a) => a.playState).join(",");
    return {
      spinner: play($("spinner")),
      waapi: play($("waapi")),
      videoPaused: vid.paused,
      videoAutoplayAttr: vid.hasAttribute("autoplay"),
      svgPaused: ($("smil") as unknown as SVGSVGElement).animationsPaused(),
      gifDisplay: getComputedStyle(gif).display,
      gifStyleAttr: gif.getAttribute("style"),
      frame: isFrame ? { w: frame!.getBoundingClientRect().width, h: frame!.getBoundingClientRect().height, pixel: framePixel } : null,
      gifBox: { w: gif.offsetWidth, h: gif.offsetHeight },
      motionStyles: document.querySelectorAll('style[data-wma-generated="motion"]').length,
    };
  });
}

describe("reduce_motion (runtime)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  const withPage = <T>(fn: (p: Page) => Promise<T>) => adapter.withPage(handle, fn);
  const call = (name: string, args: unknown = {}) => withPage((p) => callRuntime<any>(p, KEY, name, args));

  beforeAll(async () => {
    handle = (await adapter.open(URL)).handle;
    await withPage((p) => p.waitForFunction(() => !(document.getElementById("vid") as HTMLVideoElement).paused, null, { timeout: 5_000 }));
  });
  afterAll(async () => adapter.close(handle));

  it("freezes everything it can, keeps images visible, and undo restores the exact DOM and motion", async () => {
    const htmlBefore = await withPage(canonicalBody);
    const before = await withPage(probe);
    expect(before.spinner).toBe("running");
    expect(before.waapi).toBe("running");
    expect(before.videoPaused).toBe(false); // MediaStream video really plays in headless Chromium
    expect(before.svgPaused).toBe(false);
    const m0 = await call("observe", { queries: [{ type: "motion" }] });
    expect(m0.ok && m0.data[0].runningAnimations).toBeGreaterThanOrEqual(2);
    expect(m0.ok && m0.data[0].playingVideos).toBe(1);
    expect(m0.ok && m0.data[0].unfrozenAnimatedImages).toBe(1);
    expect(m0.ok && m0.data[0].unpausedSvgs).toBe(1);

    // start a finite delayed fade and a 3 s transition right before applying: both must jump to their end state
    await withPage((p) => p.evaluate(() => {
      document.getElementById("fade")!.classList.add("fade-in");
      document.getElementById("slide")!.classList.add("moved");
      return document.getAnimations().length;
    }));

    const r = await call("reduce_motion", { txId: "m1" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.scope).toBe("page");
    expect(r.data.stopped.videosPaused).toBe(1);
    expect(r.data.stopped.autoplayRemoved).toBe(1);
    expect(r.data.stopped.imagesFrozen).toBe(1);
    expect(r.data.stopped.svgsPaused).toBe(1);
    expect(r.data.stopped.marqueesStopped).toBe(1);
    expect(r.data.stopped.animationsPaused).toBeGreaterThanOrEqual(2); // spinner (CSS) + WAAPI
    expect(r.data.stopped.animationsFinished).toBeGreaterThanOrEqual(2); // fade + transition
    expect(r.data.cannotStop.backgroundImages.count).toBe(1);
    expect(r.data.cannotStop.iframes.count).toBe(1);

    const after = await withPage(probe);
    expect(after.spinner).toBe("paused");
    expect(after.waapi).toBe("paused");
    expect(after.videoPaused).toBe(true);
    expect(after.videoAutoplayAttr).toBe(false);
    expect(after.svgPaused).toBe(true);
    expect(after.motionStyles).toBe(1);
    // the GIF is hidden but replaced by a same-size still frame with real pixels (never blanked)
    expect(after.gifDisplay).toBe("none");
    expect(after.frame).not.toBeNull();
    expect(after.frame!.w).toBe(before.gifBox.w);
    expect(after.frame!.h).toBe(before.gifBox.h);
    const [red = 0, , blue = 0, alpha = 0] = after.frame!.pixel!;
    expect(alpha).toBe(255); // opaque
    expect(red > 200 || blue > 200).toBe(true); // a red or blue frame, not blank
    const ends = await withPage((p) => p.evaluate(() => ({
      fade: getComputedStyle(document.getElementById("fade")!).opacity,
      slide: getComputedStyle(document.getElementById("slide")!).transform,
    })));
    expect(ends.fade).toBe("1");
    expect(ends.slide).toBe("matrix(1, 0, 0, 1, 200, 0)");

    const m1 = await call("observe", { queries: [{ type: "motion" }] });
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    expect(m1.data[0]).toMatchObject({ runningAnimations: 0, playingVideos: 0, unfrozenAnimatedImages: 0, unpausedSvgs: 0, frozenImages: 1 });

    // a page script restarting the video is overridden while the step is applied
    await withPage((p) => p.evaluate(() => (document.getElementById("vid") as HTMLVideoElement).play().catch(() => {})));
    await withPage((p) => p.waitForTimeout(200));
    expect((await withPage(probe)).videoPaused).toBe(true);

    const st = await call("step_status", { stepIds: [r.data.stepId] });
    expect(st.ok && st.data[0].intact).toBe(true);

    const u = await call("undo_steps", { stepIds: [r.data.stepId] });
    expect(u.ok && u.data[0]).toMatchObject({ ok: true, conflicts: [] });
    await withPage((p) => p.waitForTimeout(300));
    const undone = await withPage(probe);
    expect(undone.spinner).toBe("running");
    expect(undone.waapi).toBe("running");
    expect(undone.videoPaused).toBe(false); // it was playing, so undo plays it again
    expect(undone.videoAutoplayAttr).toBe(true);
    expect(undone.svgPaused).toBe(false);
    expect(undone.gifDisplay).not.toBe("none");
    expect(undone.frame).toBeNull();
    expect(undone.motionStyles).toBe(0);
    // DOM restored exactly (minus the two classes this test added itself)
    await withPage((p) => p.evaluate(() => {
      document.getElementById("fade")!.classList.remove("fade-in");
      document.getElementById("slide")!.classList.remove("moved");
      for (const id of ["fade", "slide"]) if (document.getElementById(id)!.getAttribute("class") === "") document.getElementById(id)!.removeAttribute("class");
    }));
    expect(await withPage(canonicalBody)).toBe(htmlBefore);
  });

  it("freezes content the page adds later, and stops doing so after undo", async () => {
    const r = await call("reduce_motion", { txId: "m2" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const gifSrc = await withPage((p) => p.evaluate(() => (document.getElementById("gif") as HTMLImageElement).src));
    const added = await withPage(async (p) => {
      await p.evaluate((src) => {
        const box = document.createElement("div");
        box.id = "late";
        box.innerHTML = `<img id="late-gif" alt="late" style="width:48px;height:48px"><p class="fade-in" id="late-fade">Late text</p><video id="late-vid" autoplay muted width="40" height="30"></video>`;
        document.querySelector("main")!.append(box);
        (document.getElementById("late-gif") as HTMLImageElement).src = src;
        const v = document.getElementById("late-vid") as HTMLVideoElement;
        v.play().catch(() => {});
      }, gifSrc);
      await p.waitForTimeout(400);
      return p.evaluate(() => {
        const img = document.getElementById("late-gif") as HTMLImageElement;
        return {
          imgHidden: getComputedStyle(img).display === "none",
          frame: img.previousElementSibling?.getAttribute("data-wma-generated") ?? null,
          fadeOpacity: getComputedStyle(document.getElementById("late-fade")!).opacity,
          vidPaused: (document.getElementById("late-vid") as HTMLVideoElement).paused,
          vidAutoplay: document.getElementById("late-vid")!.hasAttribute("autoplay"),
        };
      });
    });
    expect(added.imgHidden).toBe(true);
    expect(added.frame).toBe("motion-frame");
    expect(added.fadeOpacity).toBe("1"); // delayed entrance animation finished, not frozen invisible
    expect(added.vidPaused).toBe(true);
    expect(added.vidAutoplay).toBe(false);

    const u = await call("undo_steps", { stepIds: [r.data.stepId] });
    expect(u.ok && u.data[0].ok).toBe(true);
    const later = await withPage(async (p) => {
      const lateImg = await p.evaluate(() => {
        const img = document.getElementById("late-gif") as HTMLImageElement;
        return { hidden: getComputedStyle(img).display === "none", frame: !!img.previousElementSibling && img.previousElementSibling.tagName === "CANVAS" };
      });
      await p.evaluate((src) => {
        const img = document.createElement("img");
        img.id = "after-undo";
        img.src = src;
        document.querySelector("main")!.append(img);
      }, gifSrc);
      await p.waitForTimeout(300);
      const fresh = await p.evaluate(() => getComputedStyle(document.getElementById("after-undo")!).display);
      await p.evaluate(() => {
        document.getElementById("late")!.remove();
        document.getElementById("after-undo")!.remove();
      });
      return { lateImg, fresh };
    });
    expect(later.lateImg).toEqual({ hidden: false, frame: false });
    expect(later.fresh).not.toBe("none"); // observer disconnected
  });

  it("pins a rotating placeholder while applied; agent edits and undo still win", async () => {
    const samples = (ms: number) =>
      withPage(async (p) => {
        const seen = new Set<string>();
        for (let t = 0; t < ms; t += 100) {
          seen.add(await p.evaluate(() => document.getElementById("search")!.getAttribute("placeholder") ?? ""));
          await p.waitForTimeout(100);
        }
        return seen;
      });
    expect((await samples(800)).size).toBe(2); // the page rotates it every 250 ms
    const r = await call("reduce_motion", { txId: "m4" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await samples(800)).size).toBe(1);
    // an agent edit after the freeze is kept (not treated as page motion), and its own undo works
    const f = await call("find_elements", { query: "search" });
    const ref = f.ok ? f.data.matches.find((m: { tag: string }) => m.tag === "input")?.ref : undefined;
    const s = await call("set_attributes", { ref, attributes: { placeholder: "Type to search" }, txId: "m4" });
    expect(s.ok).toBe(true);
    expect([...(await samples(600))]).toEqual(["Type to search"]);
    const u1 = await call("undo_steps", { stepIds: [s.ok ? s.data.stepId : ""] });
    expect(u1.ok && u1.data[0].ok).toBe(true);
    expect((await samples(600)).size).toBe(1);
    const u2 = await call("undo_steps", { stepIds: [r.data.stepId] });
    expect(u2.ok && u2.data[0].ok).toBe(true);
    expect((await samples(800)).size).toBe(2); // rotating again after undo
  });

  it("scopes to one element when given a ref", async () => {
    const f = await call("find_elements", { query: "spinner" });
    const ref = f.ok ? f.data.matches.find((m: { desc: string }) => m.desc.startsWith("div#spinner"))?.ref : undefined;
    expect(typeof ref).toBe("string");
    const r = await call("reduce_motion", { ref, txId: "m3" });
    expect(r.ok && r.data.scope).toBe("element");
    const s = await withPage(probe);
    expect(s.spinner).toBe("paused");
    expect(s.waapi).toBe("running"); // outside the scope
    expect(s.videoPaused).toBe(false);
    if (r.ok) await call("undo_steps", { stepIds: [r.data.stepId] });
    expect((await withPage(probe)).spinner).toBe("running");
  });
});

describe("reduce_motion (executor: verification without rollback)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  afterAll(async () => adapter.close(handle));

  it("keeps the changes when something still moves, names it, and a later verify can upgrade the step", async () => {
    handle = (await adapter.open(URL)).handle;
    await adapter.withPage(handle, async (page) => {
      await page.waitForFunction(() => !(document.getElementById("vid") as HTMLVideoElement).paused, null, { timeout: 5_000 });
      const state = newRunState("mtx");
      const ex = new ToolExecutor(page, KEY, state);
      const r = await ex.execute("reduce_motion", {});
      expect(r.ok).toBe(true); // never rolled back
      const d = r.data as any;
      expect(d.verified).toContain("motion_stopped(dom): pass");
      // the CSS background GIF cannot be frozen: the screenshot check sees it and names the element
      expect(d.verified).toContain("viewport_static: FAIL");
      const regions = d.stillMoving.viewport_static.movingRegions as { element: { desc: string; ref: string } | null }[];
      expect(regions.some((x) => x.element?.desc.includes("bg-gif"))).toBe(true);
      expect(state.steps).toHaveLength(1);
      expect(state.steps[0]!.verified).toBe(false);
      expect(await page.evaluate(() => (document.getElementById("vid") as HTMLVideoElement).paused)).toBe(true); // still applied

      const bgRef = regions.find((x) => x.element?.desc.includes("bg-gif"))!.element!.ref;
      const h = await ex.execute("hide_elements", { refs: [bgRef] });
      expect(h.ok).toBe(true);
      const v = await ex.execute("verify", { assertions: [{ type: "motion_stopped" }] });
      expect(v.ok && (v.data as any).allPassed).toBe(true);
      expect(state.steps.find((s) => s.tool === "reduce_motion")!.verified).toBe(true);

      // undo both steps: motion is back
      expect((await ex.execute("undo_last_step", { reason: "t" })).ok).toBe(true);
      expect((await ex.execute("undo_last_step", { reason: "t" })).ok).toBe(true);
      await page.waitForTimeout(300);
      const v2 = await ex.execute("verify", { assertions: [{ type: "motion_stopped" }] });
      expect(v2.ok && (v2.data as any).allPassed).toBe(false);
    });
  });
});
