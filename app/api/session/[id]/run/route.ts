import { z } from "zod";
import { owner, requireSameOrigin, readJson, errorResponse, ipHash } from "@/lib/http";
import { prepareRun, executeRun, HttpError } from "@/lib/session/service";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({ instruction: z.string().min(1).max(20000), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), useSavedRecipe: z.boolean().optional() }).strict();

// Streams NDJSON events: started, model, tool_started, tool_result, verification, final, error.
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  let prep;
  let body;
  try {
    requireSameOrigin(req);
    const { id } = await ctx.params;
    body = await readJson(req, Body, 60_000);
    const o = await owner(false);
    prep = await prepareRun(id, o.ownerId, ipHash(req), body.instruction, body.requestId, body.useSavedRecipe === true);
  } catch (e) {
    return errorResponse(e);
  }
  const enc = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener("abort", () => abort.abort());
  const instruction = body.instruction;
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o: unknown) => {
        try {
          controller.enqueue(enc.encode(JSON.stringify(o) + "\n"));
        } catch {
          /* client gone */
        }
      };
      try {
        await executeRun(prep, instruction, send, abort.signal);
      } catch (e) {
        const he = e instanceof HttpError ? e : null;
        send({ type: "error", at: Date.now(), code: he?.code ?? "internal", message: he?.message ?? "Run failed unexpectedly" });
        if (!he) console.error("[wma] run error", (e as Error)?.message?.split("\n")[0]);
      } finally {
        controller.close();
      }
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
