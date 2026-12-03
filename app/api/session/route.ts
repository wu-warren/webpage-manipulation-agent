import { z } from "zod";
import { owner, requireSameOrigin, readJson, json, errorResponse, ipHash } from "@/lib/http";
import { createSession } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    requireSameOrigin(req);
    const { url } = await readJson(req, z.object({ url: z.string().max(2048) }).strict());
    const o = await owner(true);
    const s = await createSession(o.ownerId, ipHash(req), url);
    return json({ session: s }, 201, o.setCookie);
  } catch (e) {
    return errorResponse(e);
  }
}
