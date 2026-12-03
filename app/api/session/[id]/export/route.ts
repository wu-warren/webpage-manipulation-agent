import { owner, errorResponse } from "@/lib/http";
import { exportBundle } from "@/lib/session/service";

export const runtime = "nodejs";

// Sanitized OKF bundle (ZIP built in memory) for the current owner's session only.
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const o = await owner(false);
    const zip = await exportBundle(id, o.ownerId);
    return new Response(Buffer.from(zip), { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="wma-okf-bundle.zip"', "Cache-Control": "no-store, private" } });
  } catch (e) {
    return errorResponse(e);
  }
}
