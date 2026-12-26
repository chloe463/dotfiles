// GitHub side of ai-board: PR types, what a PR is waiting for, and the gh queries.

import type { Task } from './ai_board_db';

export type Ball = 'human' | 'ai' | 'waiting';

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  headRefName: string;
  baseRefName: string;
  isDraft: boolean;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  ciState: string | null;
  unresolvedThreads: number;
  pendingReviewRequests: number;
}

export interface Status {
  ball: Ball;
  label: string;
}

export function countUncheckedTestPlanItems(body: string): number {
  const section = body.match(/^#+\s*(?:test plan|テスト).*$([\s\S]*?)(?=^#+\s|(?![\s\S]))/im);
  return section?.[1].match(/^\s*[-*] \[ \]/gm)?.length ?? 0;
}

// The first match wins, so anything the agent can fix comes before anything
// that waits on a person.
export function classify(pr: PullRequest, defaultBranch: string, openPrs: PullRequest[]): Status {
  if (pr.ciState === 'FAILURE' || pr.ciState === 'ERROR') return { ball: 'ai', label: 'CI 失敗' };
  if (pr.mergeable === 'CONFLICTING') return { ball: 'ai', label: 'コンフリクト' };
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return { ball: 'ai', label: '修正依頼' };
  if (pr.unresolvedThreads > 0) return { ball: 'ai', label: `指摘未解消 ${pr.unresolvedThreads}件` };
  if (pr.ciState === 'PENDING' || pr.ciState === 'EXPECTED') return { ball: 'waiting', label: 'CI 実行中' };
  if (pr.baseRefName !== defaultBranch) {
    const base = openPrs.find((other) => other.headRefName === pr.baseRefName);
    return { ball: 'waiting', label: `${base ? `#${base.number}` : pr.baseRefName} のマージ待ち` };
  }
  const unchecked = countUncheckedTestPlanItems(pr.body);
  if (unchecked > 0) return { ball: 'human', label: `手動テスト待ち ${unchecked}件` };
  if (pr.isDraft) return { ball: 'human', label: 'ready 待ち' };
  if (pr.reviewDecision === 'REVIEW_REQUIRED' || pr.pendingReviewRequests > 0) {
    return { ball: 'waiting', label: 'レビュー待ち' };
  }
  return { ball: 'human', label: 'マージ可' };
}

// GitHub treats owner and repo names case-insensitively, so PR URLs are compared
// lowercased. Stored and displayed URLs keep their case.
export const urlKey = (url: string) => url.toLowerCase();

// A hung gh (a dropped VPN, a wake from sleep) would block the whole process, since the
// calls are synchronous, so each one is cut off after this long.
export const GH_TIMEOUT_MS = 15_000;

// stderr is empty when gh is killed, so a timeout gets its own message.
function runGh(args: string[], timeoutMs: number) {
  const result = Bun.spawnSync(['gh', ...args], { stderr: 'pipe', timeout: timeoutMs, env: process.env });
  if (result.exitedDueToTimeout) throw new Error(`gh timed out after ${timeoutMs / 1000}s`);
  return result;
}

export function gh(args: string[], timeoutMs = GH_TIMEOUT_MS): string {
  const result = runGh(args, timeoutMs);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `gh ${args[0]} failed`);
  return result.stdout.toString();
}

export function graphql<T>(query: string): T {
  return JSON.parse(gh(['api', 'graphql', '-f', `query=${query}`])).data as T;
}

// `gh api graphql` exits 1 when any field fails, even though the other fields'
// data is printed. Returns that data when every error is NOT_FOUND (a field
// resolved to null), and undefined otherwise.
export function dataIfOnlyNotFound<T>(stdout: string): T | undefined {
  try {
    const { data, errors } = JSON.parse(stdout);
    const onlyNotFound = Array.isArray(errors) && errors.length > 0 && errors.every((e) => e?.type === 'NOT_FOUND');
    return onlyNotFound && data ? (data as T) : undefined;
  } catch {
    return undefined;
  }
}

// Like graphql(), but a field that doesn't exist resolves to null instead of
// failing the whole query.
export function graphqlAllowingNotFound<T>(query: string, timeoutMs = GH_TIMEOUT_MS): T {
  const result = runGh(['api', 'graphql', '-f', `query=${query}`], timeoutMs);
  const stdout = result.stdout.toString();
  if (result.exitCode === 0) return JSON.parse(stdout).data as T;
  const data = dataIfOnlyNotFound<T>(stdout);
  if (data !== undefined) return data;
  throw new Error(result.stderr.toString().trim() || 'gh api graphql failed');
}

const PULL_REQUEST_FIELDS = `
  number url title body headRefName baseRefName isDraft reviewDecision mergeable state
  reviewRequests { totalCount }
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
`;

export interface PullRequestNode extends Omit<PullRequest, 'ciState' | 'unresolvedThreads' | 'pendingReviewRequests'> {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  reviewRequests: { totalCount: number };
  reviewThreads: { nodes: { isResolved: boolean }[] };
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
}

function toPullRequest(node: PullRequestNode): PullRequest {
  return {
    number: node.number,
    url: node.url,
    title: node.title,
    body: node.body,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    isDraft: node.isDraft,
    reviewDecision: node.reviewDecision,
    mergeable: node.mergeable,
    ciState: node.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
    unresolvedThreads: node.reviewThreads.nodes.filter((thread) => !thread.isResolved).length,
    pendingReviewRequests: node.reviewRequests.totalCount,
  };
}

// The date `days` days before `now`, as GitHub search's `created:>=` takes it.
export function sinceDate(now: Date, days: number): string {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function searchQuery(owner: string, name: string, since: string): string {
  return `repo:${owner}/${name} is:pr is:open author:@me created:>=${since} sort:updated-desc`;
}

// Searching rather than listing the repository's PRs lets GitHub filter by
// author and age, so other people's PRs can't push mine out of the first 100.
export function fetchPullRequests(owner: string, name: string, since: string): { defaultBranch: string; prs: PullRequest[] } {
  const data = graphql<{
    repository: { defaultBranchRef: { name: string } };
    search: { nodes: PullRequestNode[] };
  }>(`query {
    repository(owner: "${owner}", name: "${name}") { defaultBranchRef { name } }
    search(type: ISSUE, first: 100, query: "${searchQuery(owner, name, since)}") {
      nodes { ... on PullRequest { ${PULL_REQUEST_FIELDS} } }
    }
  }`);
  return {
    defaultBranch: data.repository.defaultBranchRef.name,
    prs: data.search.nodes.map(toPullRequest),
  };
}

// `urls` are validated PR URLs (see addTaskPrs), so what is taken from them can go
// into the query as it is. `repository(owner:, name:)` rather than `resource(url:)`:
// resource() is case-sensitive on the owner and returns null for a differently
// cased URL, while repository() is not.
export function pullRequestsQuery(urls: string[]): string {
  const fields = urls.map((url, i) => {
    const [, owner, name, number] = url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/)!;
    return `pr${i}: repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${number}) { ${PULL_REQUEST_FIELDS} } defaultBranchRef { name } }`;
  });
  return `query { ${fields.join(' ')} }`;
}

type RepositoryData = { pullRequest: PullRequestNode | null; defaultBranchRef?: { name: string } | null } | null;

// Splits what `pullRequestsQuery(urls)` returned. Merged ones count towards
// progress, and open ones are older than the window but still part of the current
// work, so they go on the board too. A URL whose repository or PR can't be found
// (an issue number, say) is `unresolved`, so it is reported without hiding the
// whole board. A closed PR is resolved, and in none of the three.
export function resolvePullRequests(
  data: Record<string, RepositoryData>,
  urls: string[],
): { merged: Set<string>; open: PullRequest[]; unresolved: string[] } {
  const nodes = urls.map((_, i) => data[`pr${i}`]?.pullRequest ?? null);
  return {
    merged: new Set(urls.filter((_, i) => nodes[i]?.state === 'MERGED').map(urlKey)),
    open: nodes.filter((node): node is PullRequestNode => node?.state === 'OPEN').map(toPullRequest),
    unresolved: urls.filter((_, i) => nodes[i] === null),
  };
}

export function fetchTaskPullRequests(urls: string[]) {
  if (urls.length === 0) return resolvePullRequests({}, []);
  return resolvePullRequests(graphqlAllowingNotFound<Parameters<typeof resolvePullRequests>[0]>(pullRequestsQuery(urls)), urls);
}

// What one task PR is, for the web view.
export type PrState =
  | { kind: 'merged' | 'closed' | 'missing' | 'unknown' }
  | { kind: 'open'; pr: PullRequest; status: Status };

// Like resolvePullRequests, but keeps every PR's state, keyed by lowercased URL. An open PR
// is classified against its own repository's default branch and open PRs only, so
// same-named branches in two repositories don't mix.
export function resolvePullRequestStates(data: Record<string, RepositoryData>, urls: string[]): Map<string, PrState> {
  const repoOf = (url: string) => url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\//)![1].toLowerCase();
  const nodes = urls.map((_, i) => data[`pr${i}`]?.pullRequest ?? null);
  const open = urls.flatMap((url, i) => {
    const node = nodes[i];
    if (node?.state !== 'OPEN') return [];
    // shortcut: a repository without a default branch ref is treated as if the PR targets it, so stacking isn't shown; upgrade if that ever matters
    return [{ repo: repoOf(url), pr: toPullRequest(node), defaultBranch: data[`pr${i}`]?.defaultBranchRef?.name ?? node.baseRefName }];
  });
  const states = new Map<string, PrState>();
  urls.forEach((url, i) => {
    const node = nodes[i];
    if (!node) return void states.set(urlKey(url), { kind: 'missing' });
    if (node.state === 'MERGED') return void states.set(urlKey(url), { kind: 'merged' });
    if (node.state === 'CLOSED') return void states.set(urlKey(url), { kind: 'closed' });
    const mine = open.find((entry) => entry.pr.number === node.number && entry.repo === repoOf(url))!;
    const sameRepo = open.filter((entry) => entry.repo === mine.repo).map((entry) => entry.pr);
    states.set(urlKey(url), { kind: 'open', pr: mine.pr, status: classify(mine.pr, mine.defaultBranch, sameRepo) });
  });
  return states;
}

export function fetchPullRequestStates(urls: string[]): Map<string, PrState> {
  if (urls.length === 0) return new Map();
  return resolvePullRequestStates(graphqlAllowingNotFound<Record<string, RepositoryData>>(pullRequestsQuery(urls)), urls);
}

// `merged` holds the lowercased URLs of merged PRs.
export function isDone(task: Task, merged: Set<string>): boolean {
  return task.status === 'done' || (task.prs.length > 0 && task.prs.every((url) => merged.has(urlKey(url))));
}

// Progress of a project's tasks, shared by the CLI board and the web view. A dropped
// task counts towards nothing.
export function progress(allTasks: Task[], merged: Set<string>) {
  const tasks = allTasks.filter((task) => task.status !== 'dropped');
  const phases = new Map<string, { done: number; total: number }>();
  for (const task of tasks) {
    const phase = task.key.split('-')[0];
    const counts = phases.get(phase) ?? { done: 0, total: 0 };
    counts.total += 1;
    if (isDone(task, merged)) counts.done += 1;
    phases.set(phase, counts);
  }
  return {
    phases: [...phases].map(([phase, counts]) => ({ phase, ...counts })),
    done: tasks.filter((task) => isDone(task, merged)).length,
    total: tasks.length,
    wip: tasks.filter((task) => task.status === 'wip' && !isDone(task, merged)),
    next: tasks.find((task) => task.status === 'todo' && task.prs.length === 0 && !isDone(task, merged)),
  };
}
