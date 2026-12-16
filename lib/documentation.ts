import { createHmac } from "node:crypto";
import { request } from "node:https";

/** Input is projected from an authenticated delivery; no installation credentials. */
export async function forwardDocumentationEvent(
  event: string,
  deliveryId: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await forwardSignedEvent(
    env.STATELY_DOCUMENTATION_WEBHOOK_URL,
    event,
    deliveryId,
    payload,
    env,
  );
}

/**
 * Forwards a projected pull request, review comment or revocation event to
 * Stately's behavior review.
 */
export async function forwardPullRequestReviewEvent(
  deliveryId: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
  event:
    | "pull_request"
    | "issue_comment"
    | "installation"
    | "installation_repositories" = "pull_request",
): Promise<void> {
  await forwardSignedEvent(
    env.STATELY_PR_REVIEW_WEBHOOK_URL,
    event,
    deliveryId,
    payload,
    env,
  );
}

async function forwardSignedEvent(
  url: string | undefined,
  event: string,
  deliveryId: string,
  payload: unknown,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (!url) return;
  const target = new URL(url);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw new Error("Invalid forwarding webhook URL");
  if (!env.WEBHOOK_SECRET) throw new Error("WEBHOOK_SECRET is required");
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 1_000_000)
    throw new Error("Forwarded event too large");
  const signature = `sha256=${createHmac("sha256", env.WEBHOOK_SECRET).update(body).digest("hex")}`;
  await new Promise<void>((resolve, reject) => {
    // Absolute deadline includes DNS, connection establishment and a trickling response.
    const req = request(
      target,
      {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-github-event": event,
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": signature,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300)
            resolve();
          else reject(Object.assign(new Error("Webhook forwarding delivery failed"), {
            status: res.statusCode,
          }));
        });
        res.on("error", () =>
          reject(new Error("Webhook forwarding delivery failed")),
        );
      },
    );
    req.on("error", () =>
      reject(new Error("Webhook forwarding delivery failed")),
    );
    req.end(body);
  });
}
