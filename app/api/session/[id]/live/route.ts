import { owner, errorResponse } from "@/lib/http";
import { openLive } from "@/lib/session/live";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Server-Sent Events: viewport frames of the isolated page (see lib/session/live.ts). Owner cookie only;
// the cookie is SameSite=Strict, so other sites cannot open this stream with it.
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const o = await owner(false);
    const stream = await openLive(id, o.ownerId, req.signal);
    // no-transform keeps the compression middleware from buffering the stream
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
  } catch (e) {
    return errorResponse(e);
  }
}
