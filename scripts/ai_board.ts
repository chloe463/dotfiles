#!/usr/bin/env bun

// Shows who has to act next on my recent open PRs, and how far this repository's
// projects have progressed. Status is derived from GitHub on every run instead of
// being written down anywhere, so it can't go stale. Only the tasks, their stored
// status and their PR URLs are kept, in the ai-board database.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as store from './ai_board_db';
import { DEFAULT_PORT, parseServeArgs, startServer } from './ai_board_web';
import {
  classify,
  fetchPullRequests,
  fetchTaskPullRequests,
  gh,
  progress,
  sinceDate,
  urlKey,
  type Ball,
  type PullRequest,
} from './ai_board_github';

const DEFAULT_INTERVAL_SECONDS = 60;
const DEFAULT_DAYS = 7;

export interface Task {
  id: string;
  topic: string;
  prNumbers: number[];
  done: boolean;
  wip: boolean;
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

export function renderPlan(project: { slug: string; name: string }, allTasks: store.Task[], merged: Set<string>): string[] {
  const { phases, wip, next } = progress(allTasks, merged);
  const summary = phases.map(({ phase, done, total }) => `Phase ${phase}: ${done}/${total}`).join('  ');
  const lines = [`${project.slug} ${project.name}  ${summary}`];
  if (wip.length > 0) lines.push(`着手中: ${wip.map((task) => task.key).join(', ')}`);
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
    ai-board serve [--port ${DEFAULT_PORT}]
Options:
    --project, -p   show only this project, even if it has ended (recent PRs are still
                    those of the current repository)
    --days, -d      show PRs created in the last ${DEFAULT_DAYS} days, or the given number of days
    --watch, -w     redraw every ${DEFAULT_INTERVAL_SECONDS} seconds, or the given number of seconds
    --help, -h      print this
    serve           show the projects in a browser, read-only, on 127.0.0.1 (port ${DEFAULT_PORT} unless --port)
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
  if (args[0] === 'serve') {
    if (args.includes('--help') || args.includes('-h')) usage();
    try {
      const server = startServer(parseServeArgs(args.slice(1)).port);
      console.log(`ai-board: serving http://127.0.0.1:${server.port}/ (Ctrl-C to stop)`);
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
