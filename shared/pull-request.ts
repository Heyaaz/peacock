import type { GithubFailure, GithubPullSummary } from "./repo-ipc.js";


export interface PullRequestTarget {
  repo: string;
  base: string;
  branch: string;
  head: string;
  fork: boolean;
}

export interface PullRequestDraft {
  title: string;
  body: string;
}

export interface PullRequestStatus {
  target: PullRequestTarget;
  pull: GithubPullSummary | null;
  pushed: boolean;
  draft: PullRequestDraft;
}

export type PullRequestFailure =
  | GithubFailure
  | { state: "default-branch"; branch: string }
  | { state: "not-pushed"; branch: string }
  | { state: "no-branch" };

export type PullRequestQuery<T> = { state: "ok"; value: T } | PullRequestFailure;

export interface PullRequestInput {
  title: string;
  body: string;
}

export const PULL_REQUEST_TITLE_LIMIT = 256;
export const PULL_REQUEST_BODY_LIMIT = 60_000;

export function checkedPullRequestInput(input: PullRequestInput): PullRequestInput {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  const body = typeof input?.body === "string" ? input.body.replace(/\r\n/gu, "\n").trimEnd() : "";
  if (!title) throw new Error("Pull request title is required");
  if (title.length > PULL_REQUEST_TITLE_LIMIT || /[\r\n\0]/u.test(title))
    throw new Error(`Pull request title must be one line of at most ${PULL_REQUEST_TITLE_LIMIT} characters`);
  if (body.length > PULL_REQUEST_BODY_LIMIT || body.includes("\0"))
    throw new Error(`Pull request body must be at most ${PULL_REQUEST_BODY_LIMIT} characters`);
  return { title, body };
}
