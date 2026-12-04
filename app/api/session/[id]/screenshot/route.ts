import { owner, errorResponse } from "@/lib/http";
import { screenshot } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 30;

// Real full-page screenshot of the isolated browser page. Fallback when the live view (…/live) is unavailable.
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const o = await owner(false);
    const img = await screenshot(id, o.ownerId);
    return new Response(Buffer.from(img), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store, private" } });
  } catch (e) {
    return errorResponse(e);
  }
}
