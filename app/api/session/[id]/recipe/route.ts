import { z } from "zod";
import { owner, requireSameOrigin, readJson, json, errorResponse } from "@/lib/http";
import { importRecipe } from "@/lib/session/service";

export const runtime = "nodejs";

// Import a single OKF recipe concept (.md). ZIP import is intentionally not implemented.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const { markdown } = await readJson(req, z.object({ markdown: z.string().max(32_000) }).strict(), 40_000);
    const o = await owner(false);
    return json(await importRecipe(id, o.ownerId, markdown));
  } catch (e) {
    return errorResponse(e);
  }
}
