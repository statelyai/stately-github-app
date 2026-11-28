import type { Octokit } from "@octokit/rest";
import { z } from "zod";
import { analyzeBehavior, contextSchema, verifiedEntries } from "./behavior-review-model.js";
import { regressionUrl, replayAlreadyReported } from "./browser-replay.js";
import type { ReplayReceipt } from "./browser-replay.js";
import type { ReviewEntry, ReviewFile, ReviewRule } from "./behavior-review-model.js";
import type { ReviewFlowLinks } from "./review-flow.js";

export const VIZ_REVIEW_LABEL = "stately:behavior-review";
export const VIZ_REPOSITORY = "statelyai/viz";
const MARKER = "<!-- stately-behavior-review:v1:";
const CONTEXT_PATH = ".github/stately-behavior-review.json";
const MAX_PATCH_BYTES = 36_000;
const MAX_CONTEXT_BYTES = 12_000;
const MAX_FILES = 12;

const configFileSchema = z.object({
  type: z.literal("file"),
  encoding: z.literal("base64"),
  size: z.number().max(MAX_CONTEXT_BYTES),
  content: z.string().max(Math.ceil(MAX_CONTEXT_BYTES / 3) * 4 + 1500),
});

type ReviewRequest = {
  octokit: Octokit;
  repositoryId: number;
  pullNumber: number;
  headSha: string;
  replay?: ReplayReceipt;
  flowLinks?: ReviewFlowLinks;
  botLogin: string;
  username: string;
  signal: AbortSignal;
  analyze: typeof analyzeBehavior;
  model: string;
  getModelKey: () => string | Promise<string>;
};

const markupEscapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "@": "&#64;",
  ":": "&#58;",
};

function markdown(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[&<>@:]/g, (character) => markupEscapes[character] ?? "")
    .replace(/[\\`*_[\]()#!~]/g, "\\$&");
}

function renderFlow(steps: string[]) {
  const nodes = steps.map((step, index) => {
    const label = [...step].map((character) =>
      /[a-zA-Z0-9 _.-]/.test(character) ? character : "#" + character.codePointAt(0) + ";",
    ).join("");
    return "  n" + index + '["' + label + '"]';
  });
  const edges = steps.slice(1).map((_, index) => "  n" + index + " --> n" + (index + 1));
  return ["```mermaid", "flowchart TD", ...nodes, ...edges, "```"].join("\n");
}

export function renderBehaviorComment(
  pullNumber: number,
  base: string,
  head: string,
  entries: ReviewEntry[],
  replay?: ReplayReceipt,
  flowLinks?: ReviewFlowLinks,
) {
  const regression = regressionUrl(replay);
  const changes = entries.slice(0, regression ? 2 : 3);
  const anchor = (index: number) =>
    "stately-viz-" + pullNumber + "-" + base.slice(0, 8) + "-" + head.slice(0, 12) + "-flow-" + (index + 1);
  const current = head.slice(0, 8);
  const links = changes.map((entry) => flowLinks?.(pullNumber, base, head, entry));
  const summary = changes.map((entry, index) => {
    const href = links[index]?.page ?? "#user-content-" + anchor(index);
    return "- [" + markdown(entry.summary) + "](" + href + ")";
  });
  const details = changes.map((entry, index) => {
    const link = links[index];
    if (link) return [
      "[![Stately diagram for " + markdown(entry.summary) + "](" + link.image + ")](" + link.page + ")",
      "[Open in Stately](" + link.page + ")",
    ].join("\n\n");
    const source = "https://github.com/" + VIZ_REPOSITORY + "/blob/" + head + "/" +
      entry.evidence.path.split("/").map((segment) =>
        encodeURIComponent(segment).replace(/[()]/g, (character) => character === "(" ? "%28" : "%29"),
      ).join("/") + "#L" + entry.evidence.line;
    return [
      "<details>",
      "<summary>Flow " + (index + 1) + "</summary>",
      "",
      '<a name="' + anchor(index) + '"></a>',
      "",
      ...(entry.before.length ? ["**Before**", "", renderFlow(entry.before), ""] : []),
      "**After**",
      "",
      renderFlow(entry.after),
      "",
      "[View source](" + source + ")",
      "",
      "</details>",
    ].join("\n");
  });
  return [
    MARKER + base + ":" + head + " -->",
    ...(replay ? ["<!-- stately-browser-replay:" + replay.runId + ":" + replay.runAttempt + " -->"] : []),
    "### What changed for users",
    ...(summary.length ? summary : ["No supported user-visible change found at `" + current + "`."]),
    ...(regression ? [
      "### Browser-confirmed regression",
      "- [Double-clicking the resize grip fails to reset the panel width.](" + regression + ")",
    ] : []),
    ...details,
  ].join("\n\n");
}

function isMissing(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error && error.status === 404;
}

export async function reviewVizPullRequest(request: ReviewRequest) {
  const { octokit, pullNumber, headSha, repositoryId, botLogin, signal } = request;
  const repo = { owner: "statelyai", repo: "viz" };
  const pull = { ...repo, pull_number: pullNumber };
  const issue = { ...repo, issue_number: pullNumber };
  const permission = await octokit.rest.repos.getCollaboratorPermissionLevel({
    ...repo, username: request.username,
  }).then(({ data }) => data.permission, (error: unknown) => {
    if (isMissing(error)) return "none";
    throw error;
  });
  if (!["write", "maintain", "admin"].includes(permission)) return;

  const { replay, flowLinks } = request;
  const { data: current } = await octokit.rest.pulls.get(pull);
  const historicalRetry = Boolean(flowLinks && replay && BigInt(replay.runAttempt) > 1n &&
    current.state === "closed" && current.merged);
  const baseSha = historicalRetry && replay ? replay.baseSha : current.base.sha;
  const currentRevision = (pr: typeof current) =>
    pr.base.repo.id === repositoryId &&
    pr.labels.some(({ name }) => name === VIZ_REVIEW_LABEL) &&
    (historicalRetry ? pr.state === "closed" && pr.merged :
      pr.state === "open" && pr.head.sha === headSha && pr.base.sha === baseSha);
  if (!currentRevision(current) || (replay && replay.baseSha !== baseSha))
    return;

  const findComment = async () => {
    let pages = 0;
    for await (const page of octokit.paginate.iterator(octokit.rest.issues.listComments, {
      ...issue, per_page: 100,
    })) {
      const existing = page.data.find((comment) =>
        comment.user?.type === "Bot" && comment.user.login === botLogin &&
        comment.body?.startsWith(MARKER),
      );
      if (existing) return existing;
      if (++pages >= 10 && page.data.length === 100)
        throw new Error("Could not check existing behavior review comments");
    }
    return undefined;
  };

  const existing = await findComment();
  const historicalComment = (body: string | undefined) => Boolean(
    replay && body?.startsWith(MARKER + baseSha + ":" + headSha + " -->") &&
    body.split("\n").some((line) => line.startsWith("<!-- stately-browser-replay:" + replay.runId + ":")),
  );
  if (historicalRetry && !historicalComment(existing?.body ?? undefined)) return;
  const alreadyReported = (body: string | undefined) =>
    body?.startsWith(MARKER + baseSha + ":" + headSha + " -->") && replayAlreadyReported(body, replay);
  if (alreadyReported(existing?.body ?? undefined)) return;

  const { data: comparison } = await octokit.rest.repos.compareCommitsWithBasehead({
    ...repo, basehead: baseSha + "..." + headSha, per_page: 1,
  });
  if (!comparison.files) throw new Error("GitHub comparison did not include files");

  let remaining = MAX_PATCH_BYTES;
  const files: ReviewFile[] = [];
  for (const file of comparison.files) {
    if (!/^packages\/editor\/src\/.*\.[cm]?[jt]sx?$/.test(file.filename) || !file.patch)
      continue;
    const size = Buffer.byteLength(file.patch);
    if (size > remaining) continue;
    files.push({ path: file.filename, patch: file.patch });
    remaining -= size;
    if (files.length === MAX_FILES) break;
  }

  const rules = await readRules(octokit, repo, baseSha, files);
  let entries: ReviewEntry[] = [];
  try {
    entries = files.length ? verifiedEntries(
      (await request.analyze({ files, rules }, {
        model: request.model,
        apiKey: await request.getModelKey(),
        signal: replay ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : signal,
      })).filter(({ kind }) => kind === "change"),
      files,
    ) : [];
  } catch (error) {
    if (!replay) throw error;
  }

  if (!entries.length && (historicalRetry || (!existing && !regressionUrl(replay)))) return;
  const latest = await octokit.rest.pulls.get(pull);
  if (!currentRevision(latest.data)) return;

  const comment = await findComment();
  if (historicalRetry && !historicalComment(comment?.body ?? undefined)) return;
  if (alreadyReported(comment?.body ?? undefined)) return;
  const body = renderBehaviorComment(pullNumber, baseSha, headSha, entries, replay, flowLinks);
  if (comment) {
    await octokit.rest.issues.updateComment({ ...repo, comment_id: comment.id, body });
  } else {
    await octokit.rest.issues.createComment({ ...issue, body });
  }
}

async function readRules(
  octokit: Octokit,
  repo: { owner: string; repo: string },
  base: string,
  files: ReviewFile[],
): Promise<ReviewRule[]> {
  if (!files.length) return [];
  try {
    const result = await octokit.rest.repos.getContent({ ...repo, ref: base, path: CONTEXT_PATH });
    const file = configFileSchema.parse(result.data);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.length > MAX_CONTEXT_BYTES) throw new Error("Behavior context exceeds its byte limit");
    const document = contextSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    const touched = new Set(files.map(({ path }) => path));
    return document.rules.filter((rule) => rule.paths.some((path) => touched.has(path)));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}
