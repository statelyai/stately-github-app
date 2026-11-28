import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { z } from "zod";
import type { ReviewEntry } from "./behavior-review-model.js";

const tokenPattern = /^[A-Za-z0-9_-]{38,2800}$/;
const origin = "https://editor.stately.ai";
const path = "/api/webhook?review-flow=";
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const step = z.string().min(1).max(85);
const packet = z.object({
  version: z.literal(1),
  pull: z.number().int().positive().max(2147483647),
  base: sha,
  head: sha,
  summary: z.string().min(1).max(180),
  before: z.array(step).max(5),
  after: z.array(step).min(2).max(5),
  source: z.object({ path: z.string().startsWith("packages/editor/src/").max(350), line: z.number().int().positive() }),
});

export function createReviewFlows(secret: string) {
  const key = createHmac("sha256", secret).update("stately-viz-review-flow:v1").digest();
  return {
    links(pull: number, base: string, head: string, entry: ReviewEntry) {
      const flow = packet.safeParse({
        version: 1, pull, base, head, summary: entry.summary,
        before: entry.before, after: entry.after,
        source: { path: entry.evidence.path, line: entry.evidence.line },
      });
      if (!flow.success) return undefined;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = deflateRawSync(JSON.stringify(flow.data));
      const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
      const token = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
      if (!tokenPattern.test(token)) return undefined;
      return {
        page: origin + "/github/statelyai/viz/pull/" + pull + "?" +
          new URLSearchParams({ base, head, flow: token }).toString(),
        image: origin + "/api/github/review-flow.svg?flow=" + token,
      };
    },
    serve(request: IncomingMessage, response: ServerResponse) {
      if (!request.url?.startsWith(path)) return false;
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("X-Robots-Tag", "noindex, nofollow");
      const token = request.url.slice(path.length);
      if (request.method !== "GET" || !tokenPattern.test(token)) {
        response.statusCode = 404;
        response.end();
        return true;
      }
      try {
        const data = Buffer.from(token, "base64url");
        if (data.toString("base64url") !== token) throw new Error("Invalid token");
        const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
        decipher.setAuthTag(data.subarray(12, 28));
        const body = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
        const flow = packet.parse(JSON.parse(inflateRawSync(body, { maxOutputLength: 8192 }).toString("utf8")));
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(JSON.stringify(flow));
      } catch {
        response.statusCode = 404;
        response.end();
      }
      return true;
    },
  };
}

export type ReviewFlowLinks = ReturnType<typeof createReviewFlows>["links"];
