import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import { z } from "zod";
import { getVercelOidcToken } from "@vercel/functions/oidc";
import type { Config } from "./config.js";
import {
  forwardDocumentationEvent,
  forwardPullRequestReviewEvent,
} from "./documentation.js";
import { updatePullRequestDiagrams } from "./pull-requests.js";
import { analyzeBehavior } from "./behavior-review-model.js";
import { reviewVizPullRequest, VIZ_REPOSITORY, VIZ_REVIEW_LABEL } from "./viz-behavior-review.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { receiveReplay, REPLAY_PATH } from "./browser-replay.js";
import { WebhookError } from "./webhook.js";
import { createReviewFlows } from "./review-flow.js";

const installation = z.object({ id: z.number().int().positive().safe() });
const repository = z.object({
  id: z.number().int().positive().safe(),
  full_name: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/)
    .refine((value) => ![".", ".."].includes(value.split("/")[1] ?? "")),
  default_branch: z.string().min(1).max(1024),
});
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const push = z.object({
  ref: z.string().max(2048),
  after: sha,
  deleted: z.boolean(),
  repository,
  installation: installation.optional(),
});
const lifecycle = z.object({ action: z.string().max(64), installation });
const removal = lifecycle.extend({
  repositories_removed: z
    .array(z.object({ id: z.number().int().positive().safe() }))
    .max(10_000),
});
const pullRequest = z.object({
  action: z.string().max(64),
  number: z.number().int().positive().safe(),
  repository,
  installation,
  label: z.object({ name: z.string().max(100) }).optional(),
  sender: z.object({
    login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/),
    type: z.literal("User"),
  }).optional().catch(undefined),
  pull_request: z.object({ head: z.object({ sha }) }),
});
const FORWARDED_PULL_REQUEST_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
  "edited",
  "closed",
]);
/** A branch name, with the characters git refuses (git check-ref-format) excluded. */
const branch = z.string().regex(/^[^ \x00-\x1f\x7f~^:?*[\\]{1,255}$/);
const forwardedRepository = z
  .object({
    id: z.number().int().positive().safe(),
    name: z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/),
    private: z.boolean(),
    // Tracked lifecycles follow the default branch only.
    default_branch: branch.optional().catch(undefined),
    owner: z.object({
      login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/),
    }),
  })
  .transform((repository) => ({
    id: repository.id,
    name: repository.name,
    private: repository.private,
    ...(repository.default_branch ? { default_branch: repository.default_branch } : {}),
    owner: { login: repository.owner.login },
  }));
/** Only what Stately needs to find the revisions; no titles, bodies or users. */
const forwardedPullRequest = z
  .object({
    action: z.string().max(64),
    changes: z
      .object({ base: z.unknown().optional() })
      .optional()
      .catch(undefined),
    installation,
    repository: forwardedRepository,
    pull_request: z.object({
      number: z.number().int().positive().safe(),
      state: z.string().max(16),
      merged: z.boolean().optional().catch(undefined),
      merge_commit_sha: sha.nullable().optional().catch(undefined),
      base: z.object({ sha, ref: branch.optional().catch(undefined) }),
      head: z.object({ sha }),
    }),
  })
  .transform((event) => ({
    action: event.action,
    ...(event.changes?.base ? { changes: { base: true } } : {}),
    installation: { id: event.installation.id },
    repository: event.repository,
    pull_request: {
      number: event.pull_request.number,
      state: event.pull_request.state,
      ...(event.action === "closed"
        ? event.pull_request.merged && event.pull_request.merge_commit_sha
          ? { merged: true, merge_commit_sha: event.pull_request.merge_commit_sha }
          : { merged: false }
        : {}),
      base: {
        sha: event.pull_request.base.sha,
        ...(event.pull_request.base.ref ? { ref: event.pull_request.base.ref } : {}),
      },
      head: { sha: event.pull_request.head.sha },
    },
  }));

/**
 * An edit to the app's own review comment on a pull request, which is how
 * people tick a lifecycle to track. Only what Stately needs to check the
 * edit: the comment text before and after, and who made it.
 */
const forwardedCommentEdit = z
  .object({
    action: z.literal("edited"),
    installation,
    repository: forwardedRepository,
    issue: z.object({
      number: z.number().int().positive().safe(),
      pull_request: z.object({}).passthrough(),
    }),
    comment: z.object({
      body: z.string().max(70_000),
      performed_via_github_app: z.object({ id: z.number().int().positive().safe() }),
    }),
    changes: z.object({ body: z.object({ from: z.string().max(70_000) }) }),
    sender: z.object({
      // Enterprise managed users have underscores in their logins.
      login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}(\[bot\])?$/),
      type: z.string().max(32),
    }),
  })
  .transform((event) => ({
    action: event.action,
    installation: { id: event.installation.id },
    repository: event.repository,
    issue: { number: event.issue.number, pull_request: {} },
    comment: {
      body: event.comment.body,
      performed_via_github_app: { id: event.comment.performed_via_github_app.id },
    },
    changes: { body: { from: event.changes.body.from } },
    sender: { login: event.sender.login, type: event.sender.type },
  }));

// No SDK error serialization: request errors can contain authorization and private source.
const quietLog = { debug() {}, info() {}, warn() {}, error() {} };
const githubFetch: typeof fetch = (input, init) => {
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input
        : input.url,
  );
  if (url.origin !== "https://api.github.com")
    throw new Error("Unexpected GitHub API destination");
  return fetch(input, {
    ...init,
    signal: init?.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(8000)])
      : AbortSignal.timeout(8000),
    redirect: "error",
  });
};

/** Waits before each retry of a revocation; GitHub never redelivers on its own. */
const REVOCATION_RETRY_DELAYS_MS = [250, 1_000];

async function withRetries(send: () => Promise<void>): Promise<void> {
  for (const delay of REVOCATION_RETRY_DELAYS_MS) {
    try {
      return await send();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return send();
}

/**
 * Revocations go to both Stately services: documentation forgets the
 * installation's docs, and behavior review deletes private-repository diagram
 * images. Each target is retried on its own, because GitHub does not redeliver
 * a failed webhook by itself, and one failing target does not stop the other.
 */
async function forwardRevocation(
  event: "installation" | "installation_repositories",
  deliveryId: string,
  payload: unknown,
  config: Config,
): Promise<void> {
  const results = await Promise.allSettled([
    withRetries(() =>
      forwardDocumentationEvent(event, deliveryId, payload, config),
    ),
    withRetries(() =>
      forwardPullRequestReviewEvent(deliveryId, payload, config, event),
    ),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

export function createApp(
  config: Config,
  fetchImpl: typeof fetch = githubFetch,
  options: {
    waitUntil?: (work: Promise<void>) => void;
    analyze?: typeof analyzeBehavior;
  } = {},
) {
  const flows = config.STATELY_VIZ_FLOW_LINKS === "1" && config.STATELY_VIZ_REVIEW_REPOSITORY_ID
    ? createReviewFlows(config.WEBHOOK_SECRET)
    : undefined;
  const activeReviews = new Map<number, { count: number; tail: Promise<void> }>();
  function parse<T>(schema: z.ZodType<T>, value: unknown) {
    const result = schema.safeParse(value);
    if (!result.success) throw new WebhookError(400, "Invalid event payload");
    return result.data;
  }
  function enqueueReview(pull: number, run: () => Promise<void>) {
    let queue = activeReviews.get(pull);
    if ((!queue && activeReviews.size >= 4) || queue?.count === 2)
      throw new WebhookError(503, "Behavior review capacity exceeded");
    if (!queue) {
      queue = { count: 0, tail: Promise.resolve() };
      activeReviews.set(pull, queue);
    }
    const scheduled = queue;
    scheduled.count++;
    const work = scheduled.tail.catch(() => undefined).then(run).finally(() => {
      if (--scheduled.count === 0) activeReviews.delete(pull);
    });
    scheduled.tail = work;
    return work;
  }
  function appClient(signal: AbortSignal) {
    const request = {
      fetch: ((input, init) => fetchImpl(input, { ...init, signal })) satisfies typeof fetch,
    };
    const authOptions = { appId: config.APP_ID, privateKey: config.PRIVATE_KEY };
    const appOctokit = new Octokit({ authStrategy: createAppAuth, auth: authOptions, request, log: quietLog });
    return { appOctokit, request, authOptions };
  }
  async function runPullRequest(
    event: { installation: { id: number }; repository: { id: number } },
    signal: AbortSignal,
    run: (github: { octokit: Octokit; botLogin: string; signal: AbortSignal }) => Promise<void>,
  ) {
    const { appOctokit, request, authOptions } = appClient(signal);
    const auth = createAppAuth({ ...authOptions, request: appOctokit.request, log: quietLog });
    const { token } = await auth({
      type: "installation",
      installationId: event.installation.id,
      repositoryIds: [event.repository.id],
      permissions: { contents: "read", pull_requests: "write" },
    });
    const octokit = new Octokit({ auth: token, request, log: quietLog });
    const { data: app } = await appOctokit.rest.apps.getAuthenticated();
    if (!app?.slug) throw new Error("Could not identify GitHub App");
    await run({ octokit, botLogin: app.slug + "[bot]", signal });
  }
  const getModelKey = (model: string) => model.startsWith("openai/")
    ? config.AI_GATEWAY_API_KEY || getVercelOidcToken()
    : config.OPENAI_API_KEY ?? "";
  return {
    secret: config.WEBHOOK_SECRET,
    handleReviewFlowRequest: (request: IncomingMessage, response: ServerResponse) =>
      flows?.serve(request, response) ?? false,
    async handleReplayRequest(request: IncomingMessage, response: ServerResponse) {
      if (request.url !== REPLAY_PATH) return false;
      const model = config.STATELY_VIZ_REVIEW_MODEL;
      const id = config.STATELY_VIZ_REVIEW_REPOSITORY_ID;
      if (config.STATELY_VIZ_BROWSER_REPLAY !== "1" || !id || !model) {
        response.statusCode = 404;
        response.end();
        return true;
      }
      await receiveReplay(request, response, id, (replay, username) => {
        const signal = AbortSignal.timeout(45_000);
        return enqueueReview(replay.pullNumber, async () => {
          const { appOctokit } = appClient(signal);
          const { data } = await appOctokit.rest.apps.getRepoInstallation({ owner: "statelyai", repo: "viz" });
          await runPullRequest({ installation: { id: data.id }, repository: { id: Number(id) } }, signal, github =>
            reviewVizPullRequest({
              ...github,
              repositoryId: Number(id),
              pullNumber: replay.pullNumber,
              headSha: replay.headSha,
              username,
              replay,
              flowLinks: flows?.links,
              analyze: options.analyze ?? analyzeBehavior,
              model,
              getModelKey: () => getModelKey(model),
            }),
          );
        });
      });
      return true;
    },
    async handleEvent(name: string, id: string, payload: unknown) {
      switch (name) {
        case "push": {
          if (!config.STATELY_DOCUMENTATION_WEBHOOK_URL) return;
          const event = parse(push, payload);
          if (
            event.deleted ||
            event.ref !== `refs/heads/${event.repository.default_branch}` ||
            !event.installation
          )
            return;
          await forwardDocumentationEvent(name, id, event, config);
          return;
        }
        case "installation": {
          const event = parse(lifecycle, payload);
          if (event.action === "deleted" || event.action === "suspend")
            await forwardRevocation(name, id, event, config);
          return;
        }
        case "installation_repositories": {
          const event = parse(lifecycle, payload);
          if (event.action === "removed")
            await forwardRevocation(name, id, parse(removal, payload), config);
          return;
        }
        case "pull_request": {
          const event = parse(pullRequest, payload);
          const isVizPilot = config.STATELY_VIZ_REVIEW_REPOSITORY_ID === String(event.repository.id) &&
            event.repository.full_name.toLowerCase() === VIZ_REPOSITORY;
          const trigger = event.action === "labeled" && event.label?.name === VIZ_REVIEW_LABEL
            ? event.sender : undefined;
          if (isVizPilot) {
            const model = config.STATELY_VIZ_REVIEW_MODEL;
            if (!trigger || !model || config.STATELY_VIZ_BROWSER_REPLAY === "1") return;
            const signal = AbortSignal.timeout(45_000);
            const work = enqueueReview(event.number, () =>
              runPullRequest(event, signal, async (github) => {
                await reviewVizPullRequest({
                  ...github,
                  repositoryId: event.repository.id,
                  pullNumber: event.number,
                  headSha: event.pull_request.head.sha,
                  username: trigger.login,
                  flowLinks: flows?.links,
                  analyze: options.analyze ?? analyzeBehavior,
                  model,
                  getModelKey: () => getModelKey(model),
                });
              }),
            );
            if (options.waitUntil) {
              options.waitUntil(work.catch(() => {
                console.error(JSON.stringify({ event: "behavior_review_failed", deliveryId: id }));
              }));
            } else {
              await work;
            }
            return;
          }
          if (config.STATELY_PR_REVIEW_WEBHOOK_URL) {
            // Stately posts the behavior review; skip the inline diagrams.
            if (!FORWARDED_PULL_REQUEST_ACTIONS.has(event.action)) return;
            const review = parse(forwardedPullRequest, payload);
            // Title and body edits change nothing Stately compares.
            if (review.action === "edited" && !review.changes) return;
            if (review.action === "closed") {
              // A merge makes the pull request's tracked lifecycles the
              // stored ones; closing unmerged forgets what it started
              // tracking. Nothing is read from GitHub, so no token.
              await forwardPullRequestReviewEvent(id, review, config);
              return;
            }
            if (review.pull_request.state !== "open") return;
            // The private key stays here: Stately gets a token for this one
            // repository with only the access the review needs.
            const { appOctokit, authOptions } = appClient(AbortSignal.timeout(8000));
            const auth = createAppAuth({ ...authOptions, request: appOctokit.request, log: quietLog });
            let stage = "installation_token";
            try {
              const { token, expiresAt } = await auth({
                type: "installation",
                installationId: review.installation.id,
                repositoryIds: [event.repository.id],
                permissions: { contents: "read", pull_requests: "write" },
              });
              stage = "viz_delivery";
              await forwardPullRequestReviewEvent(
                id,
                { ...review, installation_token: { token, expires_at: expiresAt } },
                config,
              );
            } catch (error) {
              const status = error instanceof Error && "status" in error &&
                typeof error.status === "number" ? error.status : undefined;
              console.error(JSON.stringify({
                event: "pr_review_forward_failed",
                deliveryId: id,
                stage,
                status,
              }));
              throw new WebhookError(502, "PR review forwarding failed");
            }
            return;
          }
          if (!["opened", "reopened", "synchronize"].includes(event.action))
            return;
          await runPullRequest(event, AbortSignal.timeout(8000), async (github) => {
            const [owner, repo] = event.repository.full_name.split("/");
            if (!owner || !repo)
              throw new WebhookError(400, "Invalid repository");
            await updatePullRequestDiagrams({
              ...github,
              owner,
              repo,
              repositoryId: event.repository.id,
              pullNumber: event.number,
              headSha: event.pull_request.head.sha,
            });
          });
          return;
        }
        case "issue_comment": {
          if (!config.STATELY_PR_REVIEW_WEBHOOK_URL) return;
          const parsed = forwardedCommentEdit.safeParse(payload);
          if (!parsed.success) return;
          const edit = parsed.data;
          // Only people editing this app's review comment can track lifecycles.
          if (String(edit.comment.performed_via_github_app.id) !== config.APP_ID) return;
          if (edit.sender.type === "Bot") return;
          const { appOctokit, authOptions } = appClient(AbortSignal.timeout(8000));
          const auth = createAppAuth({ ...authOptions, request: appOctokit.request, log: quietLog });
          // Enough to check the editor's access to this one repository.
          const { token, expiresAt } = await auth({
            type: "installation",
            installationId: edit.installation.id,
            repositoryIds: [edit.repository.id],
            permissions: { metadata: "read" },
          });
          await forwardPullRequestReviewEvent(
            id,
            { ...edit, installation_token: { token, expires_at: expiresAt } },
            config,
            "issue_comment",
          );
          return;
        }
        // Unsubscribed/unknown actions are authenticated and acknowledged without work.
        default:
          return;
      }
    },
  };
}
