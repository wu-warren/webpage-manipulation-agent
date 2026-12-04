import { z } from "zod";
import { owner, requireSameOrigin, readJson, json, errorResponse } from "@/lib/http";
import { inputSession } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), x: z.number().min(0).max(5000), y: z.number().min(0).max(200_000) }).strict(),
  z.object({ type: z.literal("scroll"), dy: z.number().min(-20_000).max(20_000) }).strict(),
  z.object({ type: z.literal("key"), key: z.string().min(1).max(40) }).strict(),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(2000) }).strict(),
]);

// Forwards clicks/keys from the preview to the remote page.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    const body = await readJson(req, Body, 8_000);
    const o = await owner(false);
    return json(await inputSession(id, o.ownerId, body));
  } catch (e) {
    return errorResponse(e);
  }
}
