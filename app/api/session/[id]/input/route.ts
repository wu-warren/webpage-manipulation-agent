import { owner, requireSameOrigin, readJson, json, errorResponse } from "@/lib/http";
import { liveInput, LiveInputBody } from "@/lib/session/live";

export const runtime = "nodejs";
export const maxDuration = 30;

// Live-view input: a batch of pointer, wheel and key events replayed on the isolated page.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const body = await readJson(req, LiveInputBody, 20_000);
    const o = await owner(false);
    return json(await liveInput(id, o.ownerId, body.events));
  } catch (e) {
    return errorResponse(e);
  }
}
