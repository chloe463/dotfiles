// Projects, tasks, their PRs and work time, in one SQLite file shared by all repositories.

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MIGRATIONS = [
  `
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    summary TEXT,
    repo TEXT NOT NULL,
    manager_session TEXT,
    umbrella_issue_url TEXT,
    plan_path TEXT,
    started_on TEXT,
    ended_on TEXT
  );
  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    purpose TEXT,
    goal TEXT,
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'wip', 'done', 'dropped')),
    started_on TEXT,
    ended_on TEXT,
    UNIQUE (project_id, key)
  );
  CREATE TABLE task_prs (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    url TEXT NOT NULL,
    UNIQUE (task_id, url)
  );
  CREATE TABLE work_logs (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    date TEXT NOT NULL,
    minutes INTEGER NOT NULL,
    summary TEXT NOT NULL
  );
  `,
];

export interface Project {
  id: number;
  slug: string;
  name: string;
  summary: string | null;
  repo: string;
  manager_session: string | null;
  umbrella_issue_url: string | null;
  plan_path: string | null;
  started_on: string | null;
  ended_on: string | null;
}

export interface Task {
  id: number;
  project_id: number;
  key: string;
  name: string;
  purpose: string | null;
  goal: string | null;
  status: 'todo' | 'wip' | 'done' | 'dropped';
  started_on: string | null;
  ended_on: string | null;
  prs: string[];
}

export interface WorkLog {
  id: number;
  project_id: number;
  date: string;
  minutes: number;
  summary: string;
}

export const PROJECT_COLUMNS = [
  'slug', 'name', 'summary', 'repo', 'manager_session', 'umbrella_issue_url', 'plan_path', 'started_on', 'ended_on',
];
export const TASK_COLUMNS = ['key', 'name', 'purpose', 'goal', 'status', 'started_on', 'ended_on'];
const NOT_NULL: Record<string, string[]> = {
  projects: ['slug', 'name', 'repo'],
  tasks: ['key', 'name', 'status'],
  work_logs: ['date', 'minutes', 'summary'],
};
const DATES = new Set(['started_on', 'ended_on', 'date']);
const STATUSES = new Set(['todo', 'wip', 'done', 'dropped']);

type Values = Record<string, string>;
type Row = Record<string, string | null>;

export function dbPath(env: Record<string, string | undefined> = process.env): string {
  return env.AI_BOARD_DB || join(env.XDG_DATA_HOME || join(env.HOME!, '.local/share'), 'ai-board/ai-board.db');
}

export function localDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function openDb(path = dbPath()): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  // The timeout comes first, so that the statements after it wait for other writers.
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA foreign_keys = ON');
  // IMMEDIATE, so two processes opening a new file can't both read user_version 0.
  db.transaction(() => {
    const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!;
    if (user_version > MIGRATIONS.length) {
      throw new Error(`database schema version ${user_version} is newer than this ai-board supports (${MIGRATIONS.length})`);
    }
    if (user_version === MIGRATIONS.length) return;
    for (const sql of MIGRATIONS.slice(user_version)) db.run(sql);
    db.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
  }).immediate();
  return db;
}

function toRow(table: string, columns: string[], values: Values): Row {
  const row: Row = {};
  for (const [column, value] of Object.entries(values)) {
    // Column names end up in the SQL text, so this check is also what keeps that safe.
    if (!columns.includes(column)) throw new Error(`unknown column: ${column}`);
    if (value === '') {
      if (NOT_NULL[table].includes(column)) throw new Error(`${column} cannot be empty`);
      row[column] = null;
      continue;
    }
    if (column === 'repo' && !(/^[\w.-]+\/[\w.-]+$/.test(value) && !value.endsWith('.git'))) {
      throw new Error(`invalid repo: ${value}`);
    }
    if (DATES.has(column) && !isDate(value)) throw new Error(`invalid date: ${value}`);
    if (column === 'status' && !STATUSES.has(value)) throw new Error(`invalid status: ${value}`);
    if (column === 'minutes' && !(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0)) {
      throw new Error(`invalid minutes: ${value}`);
    }
    row[column] = value;
  }
  return row;
}

function isDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function required(row: Row, ...columns: string[]) {
  for (const column of columns) if (row[column] == null) throw new Error(`${column} is required`);
}

function insert<T>(db: Database, table: string, row: Row | Record<string, string | number | null>): T {
  const columns = Object.keys(row);
  return db
    .query<T, [Record<string, string | number | null>]>(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `$${c}`).join(', ')}) RETURNING *`,
    )
    .get(row)!;
}

function orDuplicate<T>(message: string, write: () => T): T {
  try {
    return write();
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') throw new Error(message);
    throw error;
  }
}

export function getProject(db: Database, slug: string): Project {
  const project = db.query<Project, [string]>('SELECT * FROM projects WHERE slug = ?').get(slug);
  if (!project) throw new Error(`project not found: ${slug}`);
  return project;
}

export function addProject(db: Database, values: Values): Project {
  const row = toRow('projects', PROJECT_COLUMNS, values);
  required(row, 'slug', 'name', 'repo');
  return orDuplicate(`project already exists: ${row.slug}`, () => insert<Project>(db, 'projects', row));
}

export function listProjects(db: Database, all: boolean): Project[] {
  return db.query<Project, []>(`SELECT * FROM projects ${all ? '' : 'WHERE ended_on IS NULL'} ORDER BY id`).all();
}

export function updateProject(db: Database, slug: string, values: Values): Project {
  const row = toRow('projects', PROJECT_COLUMNS, values);
  const columns = Object.keys(row);
  if (columns.length === 0) throw new Error('nothing to update');
  const { id } = getProject(db, slug);
  return orDuplicate(`project already exists: ${row.slug}`, () =>
    db
      .query<Project, [Record<string, string | number | null>]>(
        `UPDATE projects SET ${columns.map((c) => `${c} = $${c}`).join(', ')} WHERE id = $id RETURNING *`,
      )
      .get({ ...row, id })!,
  );
}

export function endProject(db: Database, slug: string, today = localDate()): Project {
  const project = db
    .query<Project, [string, string]>('UPDATE projects SET ended_on = ? WHERE slug = ? AND ended_on IS NULL RETURNING *')
    .get(today, slug);
  if (!project) throw new Error(`project already ended: ${slug} (${getProject(db, slug).ended_on})`);
  return project;
}

function withPrs(db: Database, task: Omit<Task, 'prs'>): Task {
  const prs = db.query<{ url: string }, [number]>('SELECT url FROM task_prs WHERE task_id = ? ORDER BY id').all(task.id);
  return { ...task, prs: prs.map((pr) => pr.url) };
}

function getTask(db: Database, slug: string, key: string): Task {
  const task = db
    .query<Omit<Task, 'prs'>, [number, string]>('SELECT * FROM tasks WHERE project_id = ? AND key = ?')
    .get(getProject(db, slug).id, key);
  if (!task) throw new Error(`task not found: ${slug} ${key}`);
  return withPrs(db, task);
}

export function addTask(db: Database, slug: string, key: string, values: Values): Task {
  const row = toRow('tasks', TASK_COLUMNS, { ...values, key });
  required(row, 'name');
  const project_id = getProject(db, slug).id;
  return orDuplicate(`task already exists: ${slug} ${key}`, () =>
    withPrs(db, insert<Omit<Task, 'prs'>>(db, 'tasks', { ...row, project_id })),
  );
}

function compareKeys(a: string, b: string): number {
  const [left, right] = [a.split('-'), b.split('-')];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = Number(left[i]) - Number(right[i]) || left[i].localeCompare(right[i]);
    if (diff) return diff;
  }
  return left.length - right.length;
}

export function listTasks(db: Database, slug: string): Task[] {
  return db
    .query<Omit<Task, 'prs'>, [number]>('SELECT * FROM tasks WHERE project_id = ?')
    .all(getProject(db, slug).id)
    .sort((a, b) => compareKeys(a.key, b.key))
    .map((task) => withPrs(db, task));
}

export function updateTask(db: Database, slug: string, key: string, values: Values, today = localDate()): Task {
  const row = toRow('tasks', TASK_COLUMNS, values);
  const sets = Object.keys(row).map((c) => `${c} = $${c}`);
  if (sets.length === 0) throw new Error('nothing to update');
  const params: Record<string, string | number | null> = { ...row, id: getTask(db, slug, key).id };
  // A date given in the same update wins, even an empty one.
  const setDate = (column: string, value: string) => {
    if (!(column in row)) sets.push(`${column} = ${value}`);
  };
  if (row.status === 'todo' || row.status === 'wip') setDate('ended_on', 'NULL');
  if (row.status === 'todo') setDate('started_on', 'NULL');
  const fill = row.status === 'wip' ? 'started_on' : row.status === 'done' || row.status === 'dropped' ? 'ended_on' : null;
  if (fill && !(fill in row)) {
    setDate(fill, `coalesce(${fill}, $today)`);
    params.today = today;
  }
  return orDuplicate(`task already exists: ${slug} ${row.key}`, () =>
    withPrs(
      db,
      db
        .query<Omit<Task, 'prs'>, [typeof params]>(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $id RETURNING *`)
        .get(params)!,
    ),
  );
}

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export function addTaskPrs(db: Database, slug: string, key: string, urls: string[]): Task {
  for (const url of urls) if (!PR_URL.test(url)) throw new Error(`invalid PR URL: ${url}`);
  return db.transaction(() => {
    const task = getTask(db, slug, key);
    for (const url of urls) db.run('INSERT OR IGNORE INTO task_prs (task_id, url) VALUES (?, ?)', [task.id, url]);
    return withPrs(db, task);
  }).immediate();
}

export function addLog(db: Database, slug: string, values: Values): WorkLog {
  const row = toRow('work_logs', ['date', 'minutes', 'summary'], values);
  required(row, 'minutes', 'summary', 'date');
  return insert<WorkLog>(db, 'work_logs', { ...row, project_id: getProject(db, slug).id });
}

export function listLogs(db: Database, slug: string): WorkLog[] {
  return db
    .query<WorkLog, [number]>('SELECT * FROM work_logs WHERE project_id = ? ORDER BY date DESC, id DESC')
    .all(getProject(db, slug).id);
}

// All or nothing: a key that already exists fails the whole import. Dates are left
// empty on purpose, since updateTask would stamp past tasks with today.
export function importTasks(
  db: Database,
  slug: string,
  rows: { key: string; name: string; status: string; prNumbers: number[] }[],
  planPath: string,
): Task[] {
  return db.transaction(() => {
    const project = getProject(db, slug);
    const tasks = rows.map((row) => {
      const task = addTask(db, slug, row.key, { name: row.name, status: row.status });
      const prs = [...new Set(row.prNumbers)].map((n) => `https://github.com/${project.repo}/pull/${n}`);
      for (const url of prs) {
        if (!PR_URL.test(url)) throw new Error(`invalid PR URL: ${url}`);
        db.run('INSERT INTO task_prs (task_id, url) VALUES (?, ?)', [task.id, url]);
      }
      return { ...task, prs };
    });
    db.run('UPDATE projects SET plan_path = ? WHERE id = ? AND plan_path IS NULL', [planPath, project.id]);
    return tasks;
  }).immediate();
}
