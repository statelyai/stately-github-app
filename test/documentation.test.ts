import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import nock from "nock";
import { createApp } from "../lib/app.js";
import { forwardDocumentationEvent } from "../lib/documentation.js";
import { createWebhookHandler } from "../lib/webhook.js";
import { readConfig } from "../lib/config.js";
import {
  config,
  privateKey,
  secret,
  push,
  serve,
  send,
  signedHeaders,
} from "./helpers.js";

afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

test("large signed default-branch pushes forward only compact facts with a new signature", async () => {
  const body = JSON.stringify(push);
  const scope = nock("https://stately.test", {
    reqheaders: {
      "x-github-event": "push",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  })
    .post("/documentation", push)
    .reply(202, { accepted: true });
  const app = createApp(
    config("https://stately.test/documentation"),
    async () => {
      throw new Error("No GitHub source reads for forwarding");
    },
  );
  const host = await serve(createWebhookHandler(app));
  try {
    const raw = JSON.stringify(
      {
        ...push,
        commits: [{ message: "x".repeat(1_100_000) }],
        token: "must-not-forward",
        repository: { ...push.repository, private: true },
      },
      null,
      2,
    );
    assert.equal((await send(host.url, raw)).status, 200);
    assert.ok(scope.isDone());
  } finally {
    await host.close();
  }
});

test("ignores feature branches, deletions, missing installations and disabled forwarding", async () => {
  nock.disableNetConnect();
  const app = createApp(config("https://stately.test/documentation"));
  await app.handleEvent("push", randomUUID(), {
    ...push,
    ref: "refs/heads/feature/test",
  });
  await app.handleEvent("push", randomUUID(), { ...push, deleted: true });
  await app.handleEvent("push", randomUUID(), {
    ...push,
    installation: undefined,
  });
  await createApp(config()).handleEvent("push", randomUUID(), push);
});

test("forwards revocations with no account, source or credential fields", async () => {
  const app = createApp(config("https://stately.test/documentation"));
  for (const action of ["deleted", "suspend"]) {
    const scope = nock("https://stately.test")
      .post("/documentation", { action, installation: { id: 7 } })
      .reply(202);
    await app.handleEvent("installation", randomUUID(), {
      action,
      installation: { id: 7, access_tokens_url: "private" },
      sender: { secret },
    });
    assert.ok(scope.isDone());
  }
  const scope = nock("https://stately.test")
    .post("/documentation", {
      action: "removed",
      installation: { id: 7 },
      repositories_removed: [{ id: 22 }],
    })
    .reply(202);
  await app.handleEvent("installation_repositories", randomUUID(), {
    action: "removed",
    installation: { id: 7 },
    repositories_removed: [{ id: 22, full_name: "private" }],
    extra: secret,
  });
  assert.ok(scope.isDone());
});

test("forwards revocations to behavior review so private diagrams are deleted", async () => {
  const app = createApp(
    readConfig({
      APP_ID: "123",
      PRIVATE_KEY: privateKey,
      WEBHOOK_SECRET: secret,
      STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
    }),
  );
  for (const action of ["deleted", "suspend"]) {
    const scope = nock("https://stately.test", {
      reqheaders: { "x-github-event": "installation" },
    })
      .post("/review", { action, installation: { id: 7 } })
      .reply(200);
    await app.handleEvent("installation", randomUUID(), {
      action,
      installation: { id: 7, access_tokens_url: "private" },
      sender: { secret },
    });
    assert.ok(scope.isDone());
  }
  const scope = nock("https://stately.test", {
    reqheaders: { "x-github-event": "installation_repositories" },
  })
    .post("/review", {
      action: "removed",
      installation: { id: 7 },
      repositories_removed: [{ id: 22 }],
    })
    .reply(200);
  await app.handleEvent("installation_repositories", randomUUID(), {
    action: "removed",
    installation: { id: 7 },
    repositories_removed: [{ id: 22, full_name: "private" }],
  });
  assert.ok(scope.isDone());
});

test("retries a revocation that behavior review briefly refuses", async () => {
  const app = createApp(
    readConfig({
      APP_ID: "123",
      PRIVATE_KEY: privateKey,
      WEBHOOK_SECRET: secret,
      STATELY_DOCUMENTATION_WEBHOOK_URL: "https://stately.test/documentation",
      STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
    }),
  );
  const docs = nock("https://stately.test").post("/documentation").reply(202);
  const review = nock("https://stately.test")
    .post("/review")
    .reply(503)
    .post("/review")
    .reply(200);
  await app.handleEvent("installation", randomUUID(), {
    action: "deleted",
    installation: { id: 7 },
  });
  assert.ok(docs.isDone());
  assert.ok(review.isDone());
});

test("still forwards a revocation to documentation when behavior review stays down", async () => {
  const app = createApp(
    readConfig({
      APP_ID: "123",
      PRIVATE_KEY: privateKey,
      WEBHOOK_SECRET: secret,
      STATELY_DOCUMENTATION_WEBHOOK_URL: "https://stately.test/documentation",
      STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
    }),
  );
  const docs = nock("https://stately.test").post("/documentation").reply(202);
  const review = nock("https://stately.test").post("/review").times(3).reply(503);
  await assert.rejects(
    app.handleEvent("installation", randomUUID(), {
      action: "deleted",
      installation: { id: 7 },
    }),
  );
  assert.ok(docs.isDone());
  assert.ok(review.isDone());
});

test("rejects wrong event shapes before work and rejects redirect/unsafe forward targets", async () => {
  const app = createApp(config("https://stately.test/documentation"));
  const host = await serve(createWebhookHandler(app));
  try {
    assert.equal(
      (await send(host.url, "{}", signedHeaders("{}", "push"))).status,
      400,
    );
  } finally {
    await host.close();
  }
  for (const target of [
    "http://stately.test",
    "https://user:pass@stately.test",
    "https://stately.test?secret=x",
    "https://stately.test/#fragment",
  ]) {
    await assert.rejects(
      forwardDocumentationEvent(
        "push",
        randomUUID(),
        {},
        { STATELY_DOCUMENTATION_WEBHOOK_URL: target, WEBHOOK_SECRET: secret },
      ),
    );
  }
  const scope = nock("https://stately.test")
    .post("/documentation")
    .reply(302, "", { location: "https://other.test/" });
  await assert.rejects(
    forwardDocumentationEvent(
      "push",
      randomUUID(),
      {},
      {
        STATELY_DOCUMENTATION_WEBHOOK_URL: "https://stately.test/documentation",
        WEBHOOK_SECRET: secret,
      },
    ),
    /delivery failed/,
  );
  assert.ok(scope.isDone());
});

const pullRequestEvent = {
  action: "synchronize",
  number: 5,
  installation: { id: 7, access_tokens_url: "private" },
  repository: {
    ...push.repository,
    name: "repo",
    private: true,
    owner: { login: "owner", email: "private" },
  },
  sender: { login: "someone", type: "User" },
  pull_request: {
    number: 5,
    state: "open",
    title: "private title",
    body: "private body",
    base: { sha: "b".repeat(40), ref: "main" },
    head: { sha: push.after, ref: "feature" },
  },
};

test("forwards pull request reviews with a scoped token and only revision facts", async () => {
  const tokenRequests: unknown[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(
      new URL(request.url).pathname,
      "/app/installations/7/access_tokens",
    );
    tokenRequests.push(await request.json());
    return new Response(
      JSON.stringify({
        token: "ghs_synthetic_test_token",
        expires_at: "2026-12-07T02:00:00Z",
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  const app = createApp(
    readConfig({
      APP_ID: "123",
      PRIVATE_KEY: privateKey,
      WEBHOOK_SECRET: secret,
      STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
    }),
    fetchImpl,
  );
  const forwarded = {
    action: "synchronize",
    installation: { id: 7 },
    repository: {
      id: 22,
      name: "repo",
      private: true,
      default_branch: "main",
      owner: { login: "owner" },
    },
    pull_request: {
      number: 5,
      state: "open",
      base: { sha: "b".repeat(40), ref: "main" },
      head: { sha: push.after },
    },
    installation_token: {
      token: "ghs_synthetic_test_token",
      expires_at: "2026-12-07T02:00:00Z",
    },
  };
  const body = JSON.stringify(forwarded);
  const scope = nock("https://stately.test", {
    reqheaders: {
      "x-github-event": "pull_request",
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  })
    .post("/review", forwarded)
    .reply(202);
  await app.handleEvent("pull_request", randomUUID(), pullRequestEvent);
  assert.ok(scope.isDone());
  assert.deepEqual(tokenRequests, [
    {
      repository_ids: [22],
      permissions: { contents: "read", pull_requests: "write" },
    },
  ]);

  const retarget = nock("https://stately.test")
    .post("/review", { ...forwarded, action: "edited", changes: { base: true } })
    .reply(202);
  await app.handleEvent("pull_request", randomUUID(), {
    ...pullRequestEvent,
    action: "edited",
    changes: { base: { ref: { from: "main" } } },
  });
  assert.ok(retarget.isDone());

  // Labels, title-only edits and closed PRs mint nothing and send nothing.
  nock.disableNetConnect();
  const minted = tokenRequests.length;
  await app.handleEvent("pull_request", randomUUID(), {
    ...pullRequestEvent,
    action: "labeled",
  });
  await app.handleEvent("pull_request", randomUUID(), {
    ...pullRequestEvent,
    action: "edited",
    changes: { title: { from: "old" } },
  });
  await app.handleEvent("pull_request", randomUUID(), {
    ...pullRequestEvent,
    pull_request: { ...pullRequestEvent.pull_request, state: "closed" },
  });
  assert.equal(tokenRequests.length, minted);
});

test("records the failing review stage and HTTP status without logging credentials", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const deliveryId = randomUUID();
  const reviewConfig = readConfig({
    APP_ID: "123",
    PRIVATE_KEY: privateKey,
    WEBHOOK_SECRET: secret,
    STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
  });
  const authFailure = createApp(reviewConfig, async () =>
    Response.json({ message: "private authentication details" }, { status: 401 }),
  );
  await assert.rejects(authFailure.handleEvent("pull_request", deliveryId, pullRequestEvent), {
    status: 502,
  });
  const token = "ghs_synthetic_test_token";
  const deliveryFailure = createApp(reviewConfig, async () =>
    Response.json({ token, expires_at: "2026-12-07T02:00:00Z" }),
  );
  const scope = nock("https://stately.test")
    .post("/review")
    .reply(503, "private response details");
  await assert.rejects(deliveryFailure.handleEvent("pull_request", deliveryId, pullRequestEvent), {
    status: 502,
  });
  assert.ok(scope.isDone());
  assert.deepEqual(log.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)), [
    { event: "pr_review_forward_failed", deliveryId, stage: "installation_token", status: 401 },
    { event: "pr_review_forward_failed", deliveryId, stage: "viz_delivery", status: 503 },
  ]);
});

function reviewApp(tokenRequests: unknown[]) {
  const fetchImpl: typeof fetch = async (input, init) => {
    tokenRequests.push(await new Request(input, init).json());
    return new Response(
      JSON.stringify({
        token: "ghs_synthetic_test_token",
        expires_at: "2026-12-07T02:00:00Z",
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  return createApp(
    readConfig({
      APP_ID: "123",
      PRIVATE_KEY: privateKey,
      WEBHOOK_SECRET: secret,
      STATELY_PR_REVIEW_WEBHOOK_URL: "https://stately.test/review",
    }),
    fetchImpl,
  );
}

const forwardedRepository = {
  id: 22,
  name: "repo",
  private: true,
  default_branch: "main",
  owner: { login: "owner" },
};

test("forwards closed pull requests without a token so tracked lifecycles update", async () => {
  const tokenRequests: unknown[] = [];
  const app = reviewApp(tokenRequests);
  const merged = {
    ...pullRequestEvent,
    action: "closed",
    pull_request: {
      ...pullRequestEvent.pull_request,
      state: "closed",
      merged: true,
      merge_commit_sha: "d".repeat(40),
    },
  };
  const scope = nock("https://stately.test", {
    reqheaders: { "x-github-event": "pull_request" },
  })
    .post("/review", {
      action: "closed",
      installation: { id: 7 },
      repository: forwardedRepository,
      pull_request: {
        number: 5,
        state: "closed",
        merged: true,
        merge_commit_sha: "d".repeat(40),
        base: { sha: "b".repeat(40), ref: "main" },
        head: { sha: push.after },
      },
    })
    .reply(200);
  await app.handleEvent("pull_request", randomUUID(), merged);
  assert.ok(scope.isDone());

  // Closed without merging: Stately forgets what it started tracking.
  const unmerged = nock("https://stately.test", {
    reqheaders: { "x-github-event": "pull_request" },
  })
    .post("/review", {
      action: "closed",
      installation: { id: 7 },
      repository: forwardedRepository,
      pull_request: {
        number: 5,
        state: "closed",
        merged: false,
        base: { sha: "b".repeat(40), ref: "main" },
        head: { sha: push.after },
      },
    })
    .reply(200);
  await app.handleEvent("pull_request", randomUUID(), {
    ...merged,
    pull_request: { ...merged.pull_request, merged: false, merge_commit_sha: null },
  });
  assert.ok(unmerged.isDone());
  assert.deepEqual(tokenRequests, []);
});

test("forwards edits to the app's review comment with a metadata-only token", async () => {
  const tokenRequests: unknown[] = [];
  const app = reviewApp(tokenRequests);
  const edit = {
    action: "edited",
    installation: { id: 7 },
    repository: { ...pullRequestEvent.repository },
    issue: { number: 5, title: "private", pull_request: { url: "x" } },
    comment: {
      id: 1,
      body: "<!-- statelyai-pr-review -->\n- [x] Track",
      user: { login: "stately-ai[bot]" },
      performed_via_github_app: { id: 123, name: "stately.ai" },
    },
    changes: { body: { from: "<!-- statelyai-pr-review -->\n- [ ] Track" } },
    sender: { login: "dana", type: "User", email: "private" },
  };
  const forwarded = {
    action: "edited",
    installation: { id: 7 },
    repository: forwardedRepository,
    issue: { number: 5, pull_request: {} },
    comment: {
      body: edit.comment.body,
      performed_via_github_app: { id: 123 },
    },
    changes: { body: { from: edit.changes.body.from } },
    sender: { login: "dana", type: "User" },
    installation_token: {
      token: "ghs_synthetic_test_token",
      expires_at: "2026-12-07T02:00:00Z",
    },
  };
  const scope = nock("https://stately.test", {
    reqheaders: { "x-github-event": "issue_comment" },
  })
    .post("/review", forwarded)
    .reply(200);
  await app.handleEvent("issue_comment", randomUUID(), edit);
  assert.ok(scope.isDone());
  assert.deepEqual(tokenRequests, [
    { repository_ids: [22], permissions: { metadata: "read" } },
  ]);

  // Other apps' comments, bot edits and issues send nothing.
  nock.disableNetConnect();
  await app.handleEvent("issue_comment", randomUUID(), {
    ...edit,
    comment: { ...edit.comment, performed_via_github_app: { id: 9 } },
  });
  await app.handleEvent("issue_comment", randomUUID(), {
    ...edit,
    sender: { login: "stately-ai[bot]", type: "Bot" },
  });
  nock.enableNetConnect();
  // Enterprise managed users have underscores in their logins.
  const managed = nock("https://stately.test")
    .post("/review", { ...forwarded, sender: { login: "dana_acme", type: "User" } })
    .reply(200);
  await app.handleEvent("issue_comment", randomUUID(), {
    ...edit,
    sender: { login: "dana_acme", type: "User" },
  });
  assert.ok(managed.isDone());
  nock.disableNetConnect();
  const { pull_request: _, ...issue } = edit.issue;
  await app.handleEvent("issue_comment", randomUUID(), { ...edit, issue });
  assert.equal(tokenRequests.length, 2);
});
