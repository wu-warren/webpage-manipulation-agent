import { owner, requireSameOrigin, json, errorResponse } from "@/lib/http";
import { getPublic, deleteSession } from "@/lib/session/service";

export const runtime = "nodejs";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const o = await owner(false);
    return json({ session: await getPublic(id, o.ownerId) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const o = await owner(false);
    await deleteSession(id, o.ownerId);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
