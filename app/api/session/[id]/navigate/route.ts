import { z } from "zod";
import { owner, requireSameOrigin, readJson, json, errorResponse } from "@/lib/http";
import { navigateSession } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 60;

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("goto"), url: z.string().min(1).max(4096) }).strict(),
  z.object({ action: z.enum(["back", "forward", "reload"]) }).strict(),
]);

// Browser chrome: address bar, back, forward, reload.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const body = await readJson(req, Body, 8_000);
    const o = await owner(false);
    return json({ session: await navigateSession(id, o.ownerId, body) });
  } catch (e) {
    return errorResponse(e);
  }
}
