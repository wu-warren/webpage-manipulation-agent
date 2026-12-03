import { owner, requireSameOrigin, json, errorResponse } from "@/lib/http";
import { undoLatest } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const o = await owner(false);
    return json(await undoLatest(id, o.ownerId));
  } catch (e) {
    return errorResponse(e);
  }
}
