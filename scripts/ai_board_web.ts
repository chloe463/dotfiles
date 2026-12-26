// `ai-board serve`: a read-only view of the ai-board database and of the task PRs' state
// on GitHub, on 127.0.0.1 only. Requests only read. Opening the database can still create
// the file or migrate it, as it does for the CLI. Nothing is written to GitHub.

import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import * as store from './ai_board_db';
import { fetchPullRequestStates, isDone, progress, urlKey, type Ball, type PrState } from './ai_board_github';

export const DEFAULT_PORT = 4747;
const CACHE_MS = 60_000;
const REFRESH_SECONDS = 60;
const CSP =
  "default-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// Everything the server needs from outside, so tests can stub it.
export interface Deps {
  openDb: () => Database;
  fetchStates: (urls: string[]) => Map<string, PrState>;
  now: () => Date;
}

const defaultDeps: Deps = { openDb: () => store.openDb(), fetchStates: fetchPullRequestStates, now: () => new Date() };

// Fixed list: no file path is ever built from the URL.
const STATIC: Record<string, { file: string; type: string }> = {
  '/theme.css': { file: 'theme.css', type: 'text/css; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};

// ---- HTML -------------------------------------------------------------------

class Raw {
  constructor(readonly text: string) {}
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

// Tagged template: every interpolated value is escaped unless it came from html().
function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  const part = (value: unknown): string => {
    if (value instanceof Raw) return value.text;
    if (Array.isArray(value)) return value.map(part).join('');
    if (value === null || value === undefined || value === false) return '';
    return escape(String(value));
  };
  return new Raw(strings.reduce((out, text, i) => out + text + (i < values.length ? part(values[i]) : ''), ''));
}

// Only https URLs become links. Anything else (javascript:, data:, ...) is shown as text.
function link(url: string, label: unknown = url, className = ''): Raw {
  if (!/^https:\/\//i.test(url)) return html`${label}`;
  return html`<a href="${url}" class="${className}">${label}</a>`;
}

// ---- Formatting ---------------------------------------------------------------

export function formatMinutes(minutes: number): string {
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  if (h && m) return `${h}h ${m}m`;
  return h ? `${h}h` : m ? `${m}m` : '0h';
}

// The local date of the Monday of `now`'s week.
export function weekStart(now: Date): string {
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  return store.localDate(monday);
}

export function minutesThisWeek(logs: store.WorkLog[], now: Date): number {
  const start = weekStart(now);
  const [y, m, d] = start.split('-').map(Number);
  const end = store.localDate(new Date(y, m - 1, d + 7));
  return logs.filter((log) => log.date >= start && log.date < end).reduce((sum, log) => sum + log.minutes, 0);
}

const sum = (logs: store.WorkLog[]) => logs.reduce((total, log) => total + log.minutes, 0);

function period(from: string | null, to: string | null, fullDates = false): string {
  const short = (date: string | null) => (date ? date.slice(5) : '');
  // The year is only shown when the two ends are in different years.
  const crossYear = from && to && from.slice(0, 4) !== to.slice(0, 4);
  const [a, b] = fullDates || crossYear ? [from, to] : [short(from), short(to)];
  return `${a ?? ''} → ${b ?? ''}`.trim();
}

// The date comes first when it isn't today, so yesterday's 10:42 isn't read as today's.
function fetchTime(date: Date, now: Date): string {
  const time = clock(date);
  return store.localDate(date) === store.localDate(now) ? time : `${store.localDate(date).slice(5)} ${time}`;
}

const clock = (date: Date) => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;

// ---- Data ---------------------------------------------------------------------

interface ProjectData {
  project: store.Project;
  tasks: store.Task[];
  logs: store.WorkLog[];
}

function readProjects(db: Database, slug?: string): ProjectData[] {
  const projects = slug === undefined ? store.listProjects(db, true) : [store.getProject(db, slug)];
  return projects.map((project) => ({
    project,
    tasks: store.listTasks(db, project.slug),
    logs: store.listLogs(db, project.slug),
  }));
}

// Dropped tasks are shown as cancelled and take no part in the board.
const liveTasks = (tasks: store.Task[]) => tasks.filter((task) => task.status !== 'dropped');

function prUrls(projects: ProjectData[], includeDropped: boolean): string[] {
  const urls = projects.flatMap(({ tasks }) => (includeDropped ? tasks : liveTasks(tasks)).flatMap((task) => task.prs));
  return [...new Map(urls.map((url) => [urlKey(url), url])).values()];
}

interface Github {
  states: Map<string, PrState>;
  error?: string;
  // Undefined when no PR state has ever been fetched, or there was nothing to ask for.
  fetchedAt?: Date;
  now: Date;
}

// One GitHub query per set of PRs per minute, failures included. When a query fails,
// the last good state of each PR is used, and a PR never seen is "unknown".
function createGithub(deps: Deps) {
  const recent = new Map<string, { at: number; error?: string }>();
  const lastGood = new Map<string, { state: PrState; at: Date }>();

  return (urls: string[]): Github => {
    const now = deps.now();
    if (urls.length === 0) return { states: new Map(), now };
    const key = urls.map(urlKey).sort().join('\n');
    let entry = recent.get(key);
    if (!entry || now.getTime() - entry.at >= CACHE_MS || now.getTime() < entry.at) {
      try {
        for (const [url, state] of deps.fetchStates(urls)) lastGood.set(url, { state, at: now });
        entry = { at: now.getTime() };
      } catch (error) {
        entry = { at: now.getTime(), error: error instanceof Error ? error.message : String(error) };
      }
      recent.set(key, entry);
    }
    const states = new Map<string, PrState>();
    let fetchedAt: Date | undefined;
    for (const url of urls) {
      const good = lastGood.get(urlKey(url));
      states.set(urlKey(url), good?.state ?? { kind: 'unknown' });
      if (good && (!fetchedAt || good.at < fetchedAt)) fetchedAt = good.at;
    }
    return { states, error: entry.error, fetchedAt, now };
  };
}

const mergedUrls = (states: Map<string, PrState>) =>
  new Set([...states].filter(([, state]) => state.kind === 'merged').map(([url]) => url));

interface Counts {
  human: number;
  ai: number;
  waiting: number;
  unknown: number;
  missing: number;
}

function countBalls(tasks: store.Task[], states: Map<string, PrState>): Counts {
  const counts: Counts = { human: 0, ai: 0, waiting: 0, unknown: 0, missing: 0 };
  const seen = new Set<string>();
  for (const url of liveTasks(tasks).flatMap((task) => task.prs)) {
    if (seen.has(urlKey(url))) continue;
    seen.add(urlKey(url));
    const state = states.get(urlKey(url));
    if (state?.kind === 'open') counts[state.status.ball] += 1;
    else if (state?.kind === 'unknown') counts.unknown += 1;
    else if (state?.kind === 'missing') counts.missing += 1;
  }
  return counts;
}

// ---- Components ---------------------------------------------------------------

const BALL_LABEL: Record<Ball, string> = { human: 'あなたの番', ai: 'AI の番', waiting: '待ち' };

function ballPill(ball: Ball, text: string): Raw {
  if (ball === 'human') return html`<span class="pill solid">${text}</span>`;
  return html`<span class="pill"><span class="dot ${ball}"></span>${text}</span>`;
}

function countPills(counts: Counts, only?: Ball[]): Raw {
  const balls = (only ?? ['human', 'ai', 'waiting']).filter((ball) => counts[ball] > 0);
  return html`${balls.map((ball) => ballPill(ball, `${BALL_LABEL[ball]} ${counts[ball]}`))}${
    counts.unknown > 0 ? html`<span class="pill quiet">状態不明 ${counts.unknown}</span>` : ''
  }${counts.missing > 0 ? html`<span class="pill quiet">見つからない ${counts.missing}</span>` : ''}`;
}

const prNumber = (url: string) => url.match(/\/pull\/(\d+)$/)?.[1];

function prCell(url: string, state: PrState | undefined): Raw {
  const label = html`${link(url, `#${prNumber(url) ?? url}`, 'mono')}`;
  switch (state?.kind) {
    case 'merged': return html`<span>${label} <span class="small muted">マージ済み</span></span>`;
    case 'closed': return html`<span>${label} <span class="small muted">クローズ</span></span>`;
    case 'missing': return html`<span>${label} <span class="small muted">見つからない</span></span>`;
    case 'open': return html`<span>${label} ${ballPill(state.status.ball, state.status.label)}</span>`;
    default: return html`<span>${label} <span class="small muted">状態不明</span></span>`;
  }
}

function taskLabel(task: store.Task, done: boolean): Raw {
  if (task.status === 'dropped') return html`<span class="pill quiet">中止</span>`;
  if (done) return html`<span class="pill"><span class="dot done"></span>完了</span>`;
  if (task.status === 'wip') return html`<span class="pill"><span class="dot ai"></span>着手中</span>`;
  return html`<span class="pill quiet">未着手</span>`;
}

const toggleIcon = html`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"></path></svg>`;
const chevron = html`<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6"></path></svg>`;

function page(title: string, github: Github | undefined, crumb: Raw | undefined, body: Raw): string {
  return `<!doctype html>\n${
    html`<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${REFRESH_SECONDS}">
<title>${title}</title>
<link rel="stylesheet" href="/theme.css">
<link rel="stylesheet" href="/app.css">
<script src="/app.js"></script>
</head>
<body>
<header class="header"><div class="header-inner">
  <a class="brand" href="/">ai-board</a>
  ${crumb}
  <div class="header-end">
    ${github?.fetchedAt ? html`<span class="updated">GitHub ${fetchTime(github.fetchedAt, github.now)} に取得</span>` : ''}
    <button type="button" class="icon-button" data-theme-toggle aria-label="ダークモード切替">${toggleIcon}</button>
  </div>
</div></header>
<main>
${github?.error ? html`<div class="banner" role="alert">GitHub から PR の状態を取得できませんでした: ${github.error}</div>` : ''}
${body}
</main>
</body>
</html>`.text
  }\n`;
}

// ---- Pages --------------------------------------------------------------------

function indexPage(projects: ProjectData[], github: Github, now: Date): string {
  const { states } = github;
  const active = projects.filter(({ project }) => !project.ended_on);
  const ended = projects
    .filter(({ project }) => project.ended_on)
    .sort((a, b) => b.project.ended_on!.localeCompare(a.project.ended_on!) || b.project.id - a.project.id);

  const rows: { url: string; project: store.Project; task: store.Task; state: Extract<PrState, { kind: 'open' }> }[] = [];
  const seen = new Set<string>();
  for (const { project, tasks } of active) {
    for (const task of liveTasks(tasks)) {
      for (const url of task.prs) {
        const state = states.get(urlKey(url));
        if (state?.kind !== 'open' || seen.has(urlKey(url))) continue;
        seen.add(urlKey(url));
        rows.push({ url, project, task, state });
      }
    }
  }
  const mine = rows.filter((row) => row.state.status.ball === 'human');
  const all = active.map(({ tasks }) => countBalls(tasks, states));
  const unknown = all.reduce((total, counts) => total + counts.unknown, 0);
  const missing = all.reduce((total, counts) => total + counts.missing, 0);
  const others = { human: 0, ai: 0, waiting: 0, unknown, missing };
  const incomplete = [
    unknown > 0 && 'PR の状態を取得できていないため、分かりません',
    missing > 0 && '一部の PR が見つかりません',
  ].filter(Boolean);
  for (const row of rows) others[row.state.status.ball] += 1;

  const turn = html`<section class="card" aria-labelledby="turn">
  <div class="section-head">
    <div><h1 class="title-lg" id="turn">あなたの番</h1><p class="small muted">進行中のプロジェクトの PR のうち、人が動く必要があるもの</p></div>
    <div class="pills">${countPills(others, ['ai', 'waiting'])}</div>
  </div>
  ${mine.length === 0 ? html`<p class="empty">${incomplete.length > 0 ? incomplete.join(' / ') : 'あなたの番の PR はありません'}</p>` : html`<div class="scroll"><table class="w-720">
    <thead><tr><th scope="col">PR</th><th scope="col">プロジェクト / タスク</th><th scope="col">状態</th><th scope="col">タイトル</th></tr></thead>
    <tbody>${mine.map(({ url, project, task, state }) => html`<tr>
      <td class="mono">${link(url, `#${state.pr.number}`)}</td>
      <td><a href="/projects/${encodeURIComponent(project.slug)}">${project.name}</a> <span class="key">${task.key}</span></td>
      <td>${ballPill('human', state.status.label)}</td>
      <td class="break">${state.pr.title}</td>
    </tr>`)}</tbody>
  </table></div>`}
</section>`;

  const cards = active.map(({ project, tasks, logs }) => {
    const prog = progress(tasks, mergedUrls(states));
    const percent = prog.total === 0 ? 0 : Math.round((prog.done / prog.total) * 100);
    const counts = countBalls(tasks, states);
    const pills = countPills(counts);
    return html`<a class="card project-card" href="/projects/${encodeURIComponent(project.slug)}">
  <div class="stack"><div class="project-name">${project.name}</div>${project.summary ? html`<div class="project-summary">${project.summary}</div>` : ''}</div>
  <div class="tile">
    <div class="tile-label">${project.slug}</div>
    <div class="tile-value">${percent}%</div>
    <progress value="${prog.done}" max="${Math.max(prog.total, 1)}" aria-label="完了率"></progress>
    <div class="tile-foot"><span>タスク ${prog.done} / ${prog.total} 完了</span><strong>今週 ${formatMinutes(minutesThisWeek(logs, now))}</strong></div>
  </div>
  <div class="pills">${pills.text ? pills : html`<span class="pill quiet">オープンな PR なし</span>`}</div>
</a>`;
  });

  const activeSection = html`<section class="group" aria-labelledby="projects">
  <h2 class="title-lg" id="projects">進行中のプロジェクト</h2>
  ${active.length === 0 ? html`<p class="empty">進行中のプロジェクトはありません</p>` : html`<div class="cards">${cards}</div>`}
</section>`;

  const endedSection = ended.length === 0 ? '' : html`<section class="card" aria-labelledby="ended">
  <h2 class="title-lg" id="ended">終わったプロジェクト</h2>
  <div class="scroll"><table class="w-600">
    <thead><tr><th scope="col">プロジェクト</th><th scope="col">期間</th><th scope="col">タスク</th><th scope="col" class="num">作業時間</th></tr></thead>
    <tbody>${ended.map(({ project, tasks, logs }) => {
      const done = tasks.filter((task) => task.status === 'done').length;
      const dropped = tasks.filter((task) => task.status === 'dropped').length;
      return html`<tr>
        <th scope="row"><a href="/projects/${encodeURIComponent(project.slug)}">${project.name}</a></th>
        <td class="mono small muted">${period(project.started_on, project.ended_on)}</td>
        <td>${done} 完了${dropped > 0 ? ` · ${dropped} 中止` : ''}</td>
        <td class="num">${formatMinutes(sum(logs))}</td>
      </tr>`;
    })}</tbody>
  </table></div>
</section>`;

  const body = projects.length === 0 ? html`<p class="empty">プロジェクトがありません</p>` : html`${turn}${activeSection}${endedSection}`;
  return page('ai-board', github, undefined, body);
}

function projectPage({ project, tasks, logs }: ProjectData, github: Github, now: Date): string {
  const { states } = github;
  const merged = mergedUrls(states);
  const prog = progress(tasks, merged);
  const ended = Boolean(project.ended_on);
  const phases = new Map<string, store.Task[]>();
  for (const task of tasks) phases.set(task.key.split('-')[0], [...(phases.get(task.key.split('-')[0]) ?? []), task]);

  const facts: [string, Raw | string][] = [['リポジトリ', project.repo]];
  if (project.manager_session) facts.push(['マネージャー', project.manager_session]);
  if (project.plan_path) facts.push(['プラン', project.plan_path]);
  if (project.started_on || project.ended_on) facts.push(['期間', period(project.started_on, project.ended_on, true)]);
  const umbrella = project.umbrella_issue_url;

  const body = html`<section class="hero">
  <div class="hero-main">
    <span class="pill"><span class="dot ${ended ? 'waiting' : 'done'}"></span>${ended ? '終了' : '進行中'}</span>
    <h1>${project.name}</h1>
    ${project.summary ? html`<p>${project.summary}</p>` : ''}
    <div class="buttons">
      ${umbrella && /^https:\/\//i.test(umbrella) ? html`<a class="button primary" href="${umbrella}">Umbrella issue${umbrella.match(/\/(\d+)$/) ? ` #${umbrella.match(/\/(\d+)$/)![1]}` : ''}</a>` : ''}
      ${/^[\w.-]+\/[\w.-]+$/.test(project.repo) ? html`<a class="button" href="https://github.com/${project.repo}/pulls">リポジトリの PR 一覧</a>` : ''}
    </div>
    ${umbrella && !/^https:\/\//i.test(umbrella) ? html`<p class="small break">Umbrella issue: ${umbrella}</p>` : ''}
  </div>
  <div class="card hero-side">
    <div class="tile-label">${project.slug}</div>
    <dl class="facts">${facts.map(([term, value]) => html`<dt>${term}</dt><dd>${value}</dd>`)}</dl>
    <div class="total"><span class="muted">作業時間の合計</span><strong>${formatMinutes(sum(logs))}</strong></div>
  </div>
</section>

<section aria-labelledby="progress" class="phases">
  <h2 id="progress" hidden>進捗</h2>
  ${prog.phases.length === 0 ? html`<p class="empty">タスクがありません</p>` : ''}
  ${prog.phases.map(({ phase, done, total }) => {
    const wip = prog.wip.filter((task) => task.key.split('-')[0] === phase);
    const next = prog.next && prog.next.key.split('-')[0] === phase ? prog.next : undefined;
    return html`<div class="tile">
      <div class="phase-title">Phase ${phase}</div>
      <div class="tile-value">${done} / ${total}</div>
      <progress value="${done}" max="${Math.max(total, 1)}" aria-label="Phase ${phase} の完了数"></progress>
      <div class="small muted">${wip.length > 0 ? `着手中 ${wip.map((task) => task.key).join(', ')}` : next ? `次 ${next.key}` : ''}</div>
    </div>`;
  })}
</section>

<section class="card" aria-labelledby="tasks">
  <h2 class="title-lg" id="tasks">タスク</h2>
  ${tasks.length === 0 ? html`<p class="empty">タスクがありません</p>` : ''}
  ${[...phases].map(([phase, phaseTasks]) => html`<h3 class="phase-title">Phase ${phase}</h3>
  <div class="scroll"><table class="tasks w-860">
    <colgroup><col class="c-key"><col><col class="c-state"><col class="c-pr"><col class="c-period"></colgroup>
    <thead><tr><th scope="col">キー</th><th scope="col">タスク</th><th scope="col">状態</th><th scope="col">PR</th><th scope="col">期間</th></tr></thead>
    <tbody>${phaseTasks.map((task) => {
      const notes = [task.goal && `ゴール: ${task.goal}`, task.purpose && `目的: ${task.purpose}`].filter(Boolean);
      return html`<tr>
        <th scope="row" class="mono">${task.key}</th>
        <td><div class="stack"><span class="break">${task.name}</span>${notes.map((note) => html`<span class="task-goal">${note}</span>`)}</div></td>
        <td>${taskLabel(task, isDone(task, merged))}</td>
        <td>${task.prs.length === 0 ? html`<span class="muted">—</span>` : html`<div class="stack loose">${task.prs.map((url) => prCell(url, states.get(urlKey(url))))}</div>`}</td>
        <td class="mono small muted">${task.started_on || task.ended_on ? period(task.started_on, task.ended_on) : '—'}</td>
      </tr>`;
    })}</tbody>
  </table></div>`)}
</section>

<section class="card" aria-labelledby="logs">
  <h2 class="title-lg" id="logs">作業時間の実績</h2>
  ${logs.length === 0 ? html`<p class="empty">作業時間の記録はありません</p>` : html`<div class="scroll"><table class="w-600">
    <thead><tr><th scope="col">日付</th><th scope="col">やったこと</th><th scope="col" class="num">時間</th></tr></thead>
    <tbody>${logs.map((log) => html`<tr><td class="mono small muted">${log.date}</td><td class="break">${log.summary}</td><td class="num">${formatMinutes(log.minutes)}</td></tr>`)}</tbody>
    <tfoot><tr><th scope="row" class="muted">合計</th><td class="muted">${new Set(logs.map((log) => log.date)).size} 日</td><td class="num"><strong>${formatMinutes(sum(logs))}</strong></td></tr></tfoot>
  </table></div>`}
</section>`;

  const crumb = html`<nav class="crumbs" aria-label="パンくず"><a href="/">プロジェクト</a>${chevron}<span aria-current="page">${project.slug}</span></nav>`;
  return page(project.name, github, crumb, body);
}

// ---- Server -------------------------------------------------------------------

function respond(status: number, body: string | null, type = 'text/html; charset=utf-8', extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': type, 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', ...extra },
  });
}

// Takes a request and returns a response, with no server involved, so tests can call it.
export function createHandler(deps: Deps = defaultDeps): (req: Request) => Promise<Response> {
  const github = createGithub(deps);

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Anything but the loopback names is a page on another site pointing at this port
    // (DNS rebinding).
    const host = (req.headers.get('host') ?? url.host).replace(/:\d+$/, '').toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost') return respond(403, 'forbidden\n', 'text/plain; charset=utf-8');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return respond(405, 'method not allowed\n', 'text/plain; charset=utf-8', { allow: 'GET, HEAD' });
    }

    const asset = Object.hasOwn(STATIC, url.pathname) ? STATIC[url.pathname] : undefined;
    if (asset) return respond(200, await Bun.file(join(import.meta.dir, 'ai_board_web', asset.file)).text(), asset.type);

    const now = deps.now();
    const projectSlug = url.pathname.match(/^\/projects\/([^/]+)$/)?.[1];
    if (url.pathname !== '/' && projectSlug === undefined) return notFound();

    const db = deps.openDb();
    try {
      if (projectSlug === undefined) {
        const projects = readProjects(db);
        const active = projects.filter(({ project }) => !project.ended_on);
        return respond(200, indexPage(projects, github(prUrls(active, false)), now));
      }
      let data: ProjectData;
      try {
        data = readProjects(db, decodeURIComponent(projectSlug))[0];
      } catch (error) {
        if (error instanceof URIError || (error as Error).message.startsWith('project not found')) return notFound();
        throw error;
      }
      return respond(200, projectPage(data, github(prUrls([data], true)), now));
    } finally {
      db.close();
    }
  }

  return async (req) => {
    try {
      const res = await handle(req);
      // The same headers as GET, without the body.
      return req.method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`ai-board: ${message}`);
      // The refresh header lets the tab recover once the cause (a locked database, say) is gone.
      return respond(500, `internal error: ${message}\n`, 'text/plain; charset=utf-8', { refresh: String(REFRESH_SECONDS) });
    }
  };
}

const notFound = () => respond(404, 'not found\n', 'text/plain; charset=utf-8');

export function parseServeArgs(args: string[]): { port: number } {
  let port = DEFAULT_PORT;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--port') throw new Error(`unknown argument: ${args[i]}`);
    const value = args[++i];
    if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
      throw new Error(`invalid port: ${value}`);
    }
    port = Number(value);
  }
  return { port };
}

export function startServer(port: number, deps?: Deps) {
  return Bun.serve({ hostname: '127.0.0.1', port, fetch: createHandler(deps) });
}
