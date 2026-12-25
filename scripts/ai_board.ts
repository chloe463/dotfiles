#!/usr/bin/env bun

// Shows who has to act next on my recent open PRs, and how far this repository's
// projects have progressed. Status is derived from GitHub on every run instead of
// being written down anywhere, so it can't go stale. Only the tasks, their stored
// status and their PR URLs are kept, in the ai-board database.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as store from './ai_board_db';

const DEFAULT_INTERVAL_SECONDS = 60;
const DEFAULT_DAYS = 7;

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

export interface Task {
  id: string;
  topic: string;
  prNumbers: number[];
  done: boolean;
  wip: boolean;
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

// Only `import` reads a plan. Task rows look like `| 1-3-2 | topic | #123 |`.
// The last cell holds the PR numbers, or `done` / `wip` for a task without
// a PR.
export function parsePlan(markdown: string): Task[] {
  const tasks: Task[] = [];
  for (const line of markdown.split('\n')) {
    const cells = line.trim().match(/^\|(.*)\|$/)?.[1].split('|').map((cell) => cell.trim());
    if (!cells || cells.length < 2 || !/^\d+(-\d+)+$/.test(cells[0])) continue;
    const state = cells[cells.length - 1];
    tasks.push({
      id: cells[0],
      topic: cells.length > 2 ? cells.slice(1, -1).join(' | ') : '',
      prNumbers: [...state.matchAll(/#(\d+)/g)].map((match) => Number(match[1])),
      done: /^done$/i.test(state),
      wip: /^wip$/i.test(state),
    });
  }
  return tasks;
}

// GitHub treats owner and repo names case-insensitively, so PR URLs are compared
// lowercased. Stored and displayed URLs keep their case.
const urlKey = (url: string) => url.toLowerCase();

// `merged` holds the lowercased URLs of merged PRs.
function isDone(task: store.Task, merged: Set<string>): boolean {
  return task.status === 'done' || (task.prs.length > 0 && task.prs.every((url) => merged.has(urlKey(url))));
}

export function renderPlan(project: { slug: string; name: string }, allTasks: store.Task[], merged: Set<string>): string[] {
  const tasks = allTasks.filter((task) => task.status !== 'dropped');
  const phases = new Map<string, { done: number; total: number }>();
  for (const task of tasks) {
    const phase = task.key.split('-')[0];
    const counts = phases.get(phase) ?? { done: 0, total: 0 };
    counts.total += 1;
    if (isDone(task, merged)) counts.done += 1;
    phases.set(phase, counts);
  }
  const progress = [...phases].map(([phase, { done, total }]) => `Phase ${phase}: ${done}/${total}`).join('  ');
  const lines = [`${project.slug} ${project.name}  ${progress}`];
  const wip = tasks.filter((task) => task.status === 'wip' && !isDone(task, merged));
  if (wip.length > 0) lines.push(`着手中: ${wip.map((task) => task.key).join(', ')}`);
  const next = tasks.find((task) => task.status === 'todo' && task.prs.length === 0 && !isDone(task, merged));
  lines.push(next ? `次: ${next.key} ${next.name}`.trimEnd() : '次: 未着手のタスクなし');
  return lines;
}

const GROUPS: { ball: Ball; heading: string }[] = [
  { ball: 'human', heading: 'あなたの番' },
  { ball: 'ai', heading: 'AI の番' },
  { ball: 'waiting', heading: '待ち' },
];

function truncate(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let result = '';
  for (const char of text) {
    if (Bun.stringWidth(`${result}${char}…`) > width) break;
    result += char;
  }
  return `${result}…`;
}

export function renderPullRequests(
  prs: PullRequest[],
  defaultBranch: string,
  projects: { slug: string; tasks: store.Task[] }[],
  width: number,
): string[] {
  if (prs.length === 0) return ['オープンな PR はありません'];
  const lines: string[] = [];
  for (const { ball, heading } of GROUPS) {
    const rows = prs
      .map((pr) => ({ pr, status: classify(pr, defaultBranch, prs) }))
      .filter(({ status }) => status.ball === ball);
    if (rows.length === 0) continue;
    lines.push(`▶ ${heading} (${rows.length})`);
    for (const { pr, status } of rows) {
      const owner = projects
        .flatMap((project) => project.tasks.map((task) => ({ project, task })))
        .find(({ task }) => task.prs.some((url) => urlKey(url) === urlKey(pr.url)));
      const label = owner ? `${projects.length > 1 ? `${owner.project.slug} ` : ''}${owner.task.key} ` : '';
      const row = `  #${pr.number} ${label}${status.label}  ${pr.title}`;
      lines.push(truncate(row, width));
      // On its own line and never truncated, so the terminal can open it.
      lines.push(`    ${pr.url}`);
    }
  }
  return lines;
}

function gh(args: string[]): string {
  const result = Bun.spawnSync(['gh', ...args], { stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || `gh ${args[0]} failed`);
  return result.stdout.toString();
}

function graphql<T>(query: string): T {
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
function graphqlAllowingNotFound<T>(query: string): T {
  const result = Bun.spawnSync(['gh', 'api', 'graphql', '-f', `query=${query}`], { stderr: 'pipe' });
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

interface PullRequestNode extends Omit<PullRequest, 'ciState' | 'unresolvedThreads' | 'pendingReviewRequests'> {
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
function fetchPullRequests(owner: string, name: string, since: string): { defaultBranch: string; prs: PullRequest[] } {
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
    return `pr${i}: repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${number}) { ${PULL_REQUEST_FIELDS} } }`;
  });
  return `query { ${fields.join(' ')} }`;
}

// Splits what `pullRequestsQuery(urls)` returned. Merged ones count towards
// progress, and open ones are older than the window but still part of the current
// work, so they go on the board too. A URL whose repository or PR can't be found
// (an issue number, say) is `unresolved`, so it is reported without hiding the
// whole board. A closed PR is resolved, and in none of the three.
export function resolvePullRequests(
  data: Record<string, { pullRequest: PullRequestNode | null } | null>,
  urls: string[],
): { merged: Set<string>; open: PullRequest[]; unresolved: string[] } {
  const nodes = urls.map((_, i) => data[`pr${i}`]?.pullRequest ?? null);
  return {
    merged: new Set(urls.filter((_, i) => nodes[i]?.state === 'MERGED').map(urlKey)),
    open: nodes.filter((node): node is PullRequestNode => node?.state === 'OPEN').map(toPullRequest),
    unresolved: urls.filter((_, i) => nodes[i] === null),
  };
}

function fetchTaskPullRequests(urls: string[]) {
  if (urls.length === 0) return resolvePullRequests({}, []);
  return resolvePullRequests(graphqlAllowingNotFound<Parameters<typeof resolvePullRequests>[0]>(pullRequestsQuery(urls)), urls);
}

// `--project` shows that project even if it has ended. Otherwise, the projects of
// `repo` that are still going, in the order given.
export function selectProjects(projects: store.Project[], repo: string, slug?: string): store.Project[] {
  if (slug === undefined) {
    return projects.filter((project) => !project.ended_on && project.repo.toLowerCase() === repo.toLowerCase());
  }
  const project = projects.find((candidate) => candidate.slug === slug);
  if (!project) throw new Error(`project not found: ${slug}`);
  return [project];
}

function currentRepo(): { owner: { login: string }; name: string } {
  return JSON.parse(gh(['repo', 'view', '--json', 'owner,name']));
}

function render(width: number, days: number, projectSlug?: string): string {
  const { owner, name } = currentRepo();
  const repo = `${owner.login}/${name}`;
  const db = store.openDb();
  let projects: { slug: string; name: string; tasks: store.Task[] }[];
  try {
    projects = selectProjects(store.listProjects(db, true), repo, projectSlug).map((project) => ({ slug: project.slug, name: project.name, tasks: store.listTasks(db, project.slug) }));
  } finally {
    db.close();
  }

  const { defaultBranch, prs: recent } = fetchPullRequests(owner.login, name, sinceDate(new Date(), days));
  const found = new Set(recent.map((pr) => urlKey(pr.url)));
  const taskUrls = projects.flatMap((project) => project.tasks.flatMap((task) => task.prs));
  const others = [...new Map(taskUrls.map((url) => [urlKey(url), url])).values()].filter((url) => !found.has(urlKey(url)));
  const { merged, open, unresolved } = fetchTaskPullRequests(others);

  const lines = renderPullRequests([...recent, ...open], defaultBranch, projects, width);
  if (projects.length === 0) lines.push('', 'このリポジトリの進行中のプロジェクトはありません');
  for (const project of projects) lines.push('', ...renderPlan(project, project.tasks, merged));
  if (unresolved.length > 0) lines.push('', `解決できない PR: ${unresolved.join(' ')}`);
  return lines.join('\n');
}

export interface Options {
  days: number;
  project?: string;
  watch?: number;
}

function positive(value: string | undefined, what: string): number {
  const number = Number(value);
  if (value === undefined || !Number.isFinite(number) || number <= 0) throw new Error(`invalid ${what}: ${value}`);
  return number;
}

export function parseArgs(args: string[]): Options {
  const options: Options = { days: DEFAULT_DAYS };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--watch' || arg === '-w') {
      // The interval is optional, so only take the next argument if it isn't a flag.
      const next = args[i + 1];
      options.watch = next !== undefined && !next.startsWith('-') ? positive(args[++i], 'interval') : DEFAULT_INTERVAL_SECONDS;
    } else if (arg === '--days' || arg === '-d') {
      options.days = positive(args[++i], 'days');
    } else if (arg === '--project' || arg === '-p') {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) throw new Error(`missing value for ${arg}`);
      options.project = next;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

interface Command {
  args: string[];
  flags: string[];
  // Returns what `--json` prints, and what is printed without it.
  run(db: ReturnType<typeof store.openDb>, args: string[], values: Record<string, string>, all: boolean): [unknown, string];
}

function describeTask(task: store.Task): string {
  return [`${task.key}  ${task.status}  ${task.name}`, ...task.prs.map((url) => `    ${url}`)].join('\n');
}

const COMMANDS: Record<string, Command> = {
  import: {
    args: ['slug', 'plan'],
    flags: [],
    run(db, [slug, plan]) {
      store.getProject(db, slug);
      const parsed = parsePlan(readFileSync(plan, 'utf8'));
      if (parsed.length === 0) throw new Error(`no tasks found in ${plan}`);
      const tasks = store.importTasks(
        db,
        slug,
        parsed.map((task) => ({
          key: task.id,
          name: task.topic || task.id,
          status: task.done ? 'done' : task.wip ? 'wip' : 'todo',
          prNumbers: task.prNumbers,
        })),
        resolve(plan),
      );
      return [tasks, `imported ${tasks.length} tasks into ${slug}`];
    },
  },
  'project add': {
    args: ['slug'],
    flags: store.PROJECT_COLUMNS.filter((column) => column !== 'slug' && column !== 'ended_on'),
    run(db, [slug], values) {
      if (!('repo' in values)) {
        const { owner, name } = currentRepo();
        values.repo = `${owner.login}/${name}`;
      }
      const project = store.addProject(db, { started_on: store.localDate(), ...values, slug });
      return [project, `added project ${project.slug}`];
    },
  },
  'project list': {
    args: [],
    flags: [],
    run(db, _args, _values, all) {
      const projects = store.listProjects(db, all);
      return [projects, projects.map((p) => `${p.slug}  ${p.repo}  ${p.name}`).join('\n') || 'no projects'];
    },
  },
  'project show': {
    args: ['slug'],
    flags: [],
    run(db, [slug]) {
      const project = store.getProject(db, slug);
      const tasks = store.listTasks(db, slug);
      const work_logs = store.listLogs(db, slug);
      const lines = [
        ...Object.entries(project).flatMap(([column, value]) => (value === null ? [] : [`${column}: ${value}`])),
        ...tasks.map(describeTask),
        ...work_logs.map((log) => `${log.date}  ${log.minutes}m  ${log.summary}`),
      ];
      return [{ project, tasks, work_logs }, lines.join('\n')];
    },
  },
  'project update': {
    args: ['slug'],
    flags: store.PROJECT_COLUMNS,
    run(db, [slug], values) {
      const project = store.updateProject(db, slug, values);
      return [project, `updated project ${project.slug}`];
    },
  },
  'project end': {
    args: ['slug'],
    flags: [],
    run(db, [slug]) {
      const project = store.endProject(db, slug);
      return [project, `ended project ${project.slug}`];
    },
  },
  'task add': {
    args: ['slug', 'key'],
    flags: ['name', 'purpose', 'goal'],
    run(db, [slug, key], values) {
      const task = store.addTask(db, slug, key, values);
      return [task, `added task ${slug} ${task.key}`];
    },
  },
  'task update': {
    args: ['slug', 'key'],
    flags: store.TASK_COLUMNS,
    run(db, [slug, key], values) {
      const task = store.updateTask(db, slug, key, values);
      return [task, `updated task ${slug} ${task.key}`];
    },
  },
  'task pr': {
    args: ['slug', 'key', 'url...'],
    flags: [],
    run(db, [slug, key, ...urls]) {
      return [store.addTaskPrs(db, slug, key, urls), `linked PRs to task ${slug} ${key}`];
    },
  },
  'task list': {
    args: ['slug'],
    flags: [],
    run(db, [slug]) {
      const tasks = store.listTasks(db, slug);
      return [tasks, tasks.map(describeTask).join('\n') || 'no tasks'];
    },
  },
  'log add': {
    args: ['slug'],
    flags: ['minutes', 'summary', 'date'],
    run(db, [slug], values) {
      const log = store.addLog(db, slug, { date: store.localDate(), ...values });
      return [log, `logged ${log.minutes}m to ${slug}`];
    },
  },
};

function runCommand(argv: string[]): string {
  if (argv[1] === '--help' || argv[1] === '-h') usage();
  const name = argv[0] === 'import' ? 'import' : argv.slice(0, 2).join(' ');
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) throw new Error(`unknown command: ${name}`);

  const args: string[] = [];
  const values: Record<string, string> = {};
  let json = false;
  let all = false;
  for (let i = name.includes(' ') ? 2 : 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') usage();
    else if (arg === '--json') json = true;
    else if (arg === '--all' && name === 'project list') all = true;
    else if (arg.startsWith('--')) {
      const column = command.flags.find((flag) => `--${flag.replaceAll('_', '-')}` === arg);
      if (!column) throw new Error(`unknown flag: ${arg}`);
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      values[column] = value;
    } else args.push(arg);
  }
  const variadic = command.args.at(-1)?.endsWith('...');
  if (variadic ? args.length < command.args.length : args.length !== command.args.length) {
    const names = command.args.map((arg) => (arg.endsWith('...') ? `<${arg.slice(0, -3)}>...` : `<${arg}>`));
    throw new Error(['usage: ai-board', name, ...names].join(' '));
  }

  const db = store.openDb();
  try {
    const [result, message] = command.run(db, args, values, all);
    return json ? JSON.stringify(result, null, 2) : message;
  } finally {
    db.close();
  }
}

function usage(): never {
  console.log(`ai-board - Show who has to act next on your open PRs and the progress of this repository's projects.
Usage:
    ai-board [--project slug] [--days days] [--watch [seconds]]
Options:
    --project, -p   show only this project, even if it has ended (recent PRs are still
                    those of the current repository)
    --days, -d      show PRs created in the last ${DEFAULT_DAYS} days, or the given number of days
    --watch, -w     redraw every ${DEFAULT_INTERVAL_SECONDS} seconds, or the given number of seconds
    --help, -h      print this
Open PRs the tasks name are shown however old they are.
The in-progress projects of the current repository are read from the database below.

Projects, tasks and work time, stored in \$AI_BOARD_DB or \${XDG_DATA_HOME:-~/.local/share}/ai-board/ai-board.db:
    ai-board project add <slug> --name <name> [--repo owner/name] [--summary ..] [--manager-session ..]
                                [--umbrella-issue-url ..] [--plan-path ..] [--started-on YYYY-MM-DD]
    ai-board project list [--all] [--json]
    ai-board project show <slug> [--json]
    ai-board project update <slug> --<column> <value> ...
    ai-board project end <slug>
    ai-board task add <slug> <key> --name <name> [--purpose ..] [--goal ..]
    ai-board task update <slug> <key> --<column> <value> ...
    ai-board task pr <slug> <key> <url>...
    ai-board task list <slug> [--json]
    ai-board import <slug> <plan.md> [--json]    add the task table of a plan as tasks
    ai-board log add <slug> --minutes <n> --summary <text> [--date YYYY-MM-DD]
<column> is a column name with - for _. An empty value clears the column.
Commands that write print the changed row with --json.`);
  process.exit(0);
}

async function main() {
  const args = process.argv.slice(2);
  // Before the --help check below, which would also match a flag's value.
  if (['project', 'task', 'log', 'import'].includes(args[0])) {
    try {
      console.log(runCommand(args));
    } catch (error) {
      console.error(`ai-board: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }
  if (args.includes('--help') || args.includes('-h')) usage();
  let options: Options;
  try {
    options = parseArgs(args);
  } catch (error) {
    console.error(`ai-board: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (options.watch === undefined) {
    try {
      console.log(render(process.stdout.columns ?? 120, options.days, options.project));
    } catch (error) {
      console.error(`ai-board: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    return;
  }

  // Keep the last good board when a fetch fails, so a network blip in a
  // long-lived pane doesn't hide everything.
  let board = '';
  while (true) {
    let error = '';
    try {
      board = render(process.stdout.columns ?? 120, options.days, options.project);
    } catch (caught) {
      error = `\n\n更新失敗: ${caught instanceof Error ? caught.message : String(caught)}`;
    }
    const time = new Date().toLocaleTimeString('ja-JP', { hour12: false });
    process.stdout.write(`\x1b[2J\x1b[H${board}${error}\n\n${time} 更新`);
    await Bun.sleep(options.watch * 1000);
  }
}

if (import.meta.main) await main();
