import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addLog,
  addProject,
  addTask,
  addTaskPrs,
  dbPath,
  listLogs,
  listProjects,
  listTasks,
  localDate,
  openDb,
  updateProject,
  updateTask,
} from './ai_board_db';

const today = '2026-12-17';
const dir = mkdtempSync(join(tmpdir(), 'ai-board-db-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let db: Database;
beforeEach(() => {
  db = openDb(':memory:');
  addProject(db, { slug: 'demo', name: 'Demo', repo: 'o/r', started_on: today });
  addTask(db, 'demo', '1-1-1', { name: 'first' });
});

describe('openDb', () => {
  it('sets user_version to the number of migrations', () => {
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  });

  it('does not reapply migrations on the second open, and creates the parent directory', () => {
    const path = join(dir, 'nested', 'twice.db');
    const first = openDb(path);
    addProject(first, { slug: 'kept', name: 'Kept', repo: 'o/r' });
    first.close();
    const second = openDb(path);
    expect(second.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(listProjects(second, true).map((p) => p.slug)).toEqual(['kept']);
    second.close();
  });

  it('refuses a database from a newer version', () => {
    const path = join(dir, 'newer.db');
    const newer = openDb(path);
    newer.run('PRAGMA user_version = 99');
    newer.close();
    expect(() => openDb(path)).toThrow('database schema version 99 is newer than this ai-board supports (1)');
  });

  it('uses WAL, a busy timeout and foreign keys', () => {
    const file = openDb(join(dir, 'pragma.db'));
    expect(file.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(file.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    expect(file.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    file.close();
  });
});

describe('dbPath', () => {
  it.each([
    [{ AI_BOARD_DB: ':memory:', XDG_DATA_HOME: '/x', HOME: '/h' }, ':memory:'],
    [{ XDG_DATA_HOME: '/x', HOME: '/h' }, '/x/ai-board/ai-board.db'],
    [{ HOME: '/h' }, '/h/.local/share/ai-board/ai-board.db'],
    [{ XDG_DATA_HOME: '', HOME: '/h' }, '/h/.local/share/ai-board/ai-board.db'],
  ])('resolves %p', (env, expected) => {
    expect(dbPath(env)).toBe(expected);
  });
});

describe('localDate', () => {
  it('uses the local calendar date', () => {
    expect(localDate(new Date(2026, 0, 5, 0, 30))).toBe('2026-01-05');
    expect(localDate(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05');
  });
});

describe('updateTask', () => {
  const update = (values: Record<string, string>) => updateTask(db, 'demo', '1-1-1', values, today);

  it('fills started_on when the task becomes wip', () => {
    expect(update({ status: 'wip' })).toMatchObject({ status: 'wip', started_on: today, ended_on: null });
  });

  it.each(['done', 'dropped'])('fills ended_on when the task becomes %s', (status) => {
    expect(update({ status })).toMatchObject({ status, started_on: null, ended_on: today });
  });

  it('keeps started_on that is already set when the task becomes wip', () => {
    update({ started_on: '2026-12-01' });
    expect(update({ status: 'wip' }).started_on).toBe('2026-12-01');
  });

  it.each(['done', 'dropped'])('keeps ended_on that is already set when the task becomes %s', (status) => {
    update({ ended_on: '2026-12-02' });
    expect(update({ status }).ended_on).toBe('2026-12-02');
  });

  it('prefers a date given in the same update', () => {
    expect(update({ status: 'wip', started_on: '2026-12-10' }).started_on).toBe('2026-12-10');
    expect(update({ status: 'done', ended_on: '' }).ended_on).toBeNull();
  });

  it('clears ended_on when a done task goes back to wip', () => {
    update({ status: 'done' });
    expect(update({ status: 'wip' })).toMatchObject({ started_on: today, ended_on: null });
  });

  it('clears both dates when a task goes back to todo', () => {
    update({ status: 'wip', ended_on: today });
    expect(update({ status: 'todo' })).toMatchObject({ started_on: null, ended_on: null });
  });

  it('records the second date when a task is done again', () => {
    updateTask(db, 'demo', '1-1-1', { status: 'done' }, '2026-12-01');
    update({ status: 'wip' });
    expect(updateTask(db, 'demo', '1-1-1', { status: 'done' }, '2026-12-20').ended_on).toBe('2026-12-20');
  });

  it.each([
    ['wip', { ended_on: '2026-12-05' }],
    ['todo', { started_on: '2026-12-04', ended_on: '2026-12-05' }],
  ])('prefers dates given in the same update as %s', (status, dates) => {
    expect(update({ status, ...dates })).toMatchObject(dates);
  });

  it('stores an empty string as NULL', () => {
    update({ purpose: 'why' });
    expect(update({ purpose: '' }).purpose).toBeNull();
  });

  it.each(['name', 'key', 'status'])('rejects an empty %s', (column) => {
    expect(() => update({ [column]: '' })).toThrow(`${column} cannot be empty`);
  });

  it.each(['id', 'project_id', 'bogus'])('rejects the column %s', (column) => {
    expect(() => update({ [column]: '1' })).toThrow(`unknown column: ${column}`);
  });

  it('rejects an invalid status', () => {
    expect(() => update({ status: 'later' })).toThrow('invalid status: later');
  });

  it('rejects a key another task has', () => {
    addTask(db, 'demo', '1-1-2', { name: 'second' });
    expect(() => update({ key: '1-1-2' })).toThrow('task already exists: demo 1-1-2');
  });

  it('rejects a missing task', () => {
    expect(() => updateTask(db, 'demo', '9-9-9', { name: 'x' }, today)).toThrow('task not found: demo 9-9-9');
  });
});

describe('projects', () => {
  it('rejects a duplicate slug, on add and on rename', () => {
    expect(() => addProject(db, { slug: 'demo', name: 'x', repo: 'o/r' })).toThrow('project already exists: demo');
    addProject(db, { slug: 'other', name: 'x', repo: 'o/r' });
    expect(() => updateProject(db, 'other', { slug: 'demo' })).toThrow('project already exists: demo');
  });

  it('returns the row after a rename', () => {
    expect(updateProject(db, 'demo', { slug: 'renamed' }).slug).toBe('renamed');
  });

  it.each(['2026-02-30', '2026-1-1', 'today'])('rejects the date %s', (date) => {
    expect(() => updateProject(db, 'demo', { ended_on: date })).toThrow(`invalid date: ${date}`);
  });

  it('lists ended projects only when asked', () => {
    updateProject(db, 'demo', { ended_on: today });
    expect(listProjects(db, false)).toEqual([]);
    expect(listProjects(db, true)).toHaveLength(1);
  });
});

describe('listTasks', () => {
  it('sorts keys numerically', () => {
    for (const key of ['1-2-10', '2-1-1', '1-2-9', '1-10-1']) addTask(db, 'demo', key, { name: key });
    expect(listTasks(db, 'demo').map((t) => t.key)).toEqual(['1-1-1', '1-2-9', '1-2-10', '1-10-1', '2-1-1']);
  });

  it('rejects a missing project', () => {
    expect(() => listTasks(db, 'nope')).toThrow('project not found: nope');
  });
});

describe('addTaskPrs', () => {
  const url = (n: number) => `https://github.com/o/r/pull/${n}`;

  it('ignores URLs that are already linked', () => {
    addTaskPrs(db, 'demo', '1-1-1', [url(1)]);
    expect(addTaskPrs(db, 'demo', '1-1-1', [url(1), url(2), url(2)]).prs).toEqual([url(1), url(2)]);
  });

  it.each(['https://github.com/o/r/issues/1', 'https://github.com/o/r/pull/1/files', '#1'])(
    'rejects %s without linking the others',
    (bad) => {
      expect(() => addTaskPrs(db, 'demo', '1-1-1', [url(1), bad])).toThrow(`invalid PR URL: ${bad}`);
      expect(listTasks(db, 'demo')[0].prs).toEqual([]);
    },
  );
});

describe('work logs', () => {
  it('lists the newest date first', () => {
    addLog(db, 'demo', { date: '2026-12-10', minutes: '30', summary: 'older' });
    addLog(db, 'demo', { date: today, minutes: '45', summary: 'newer' });
    expect(listLogs(db, 'demo').map((log) => log.summary)).toEqual(['newer', 'older']);
  });

  it.each([
    ['0', 'invalid minutes: 0'],
    ['-1', 'invalid minutes: -1'],
    ['1.5', 'invalid minutes: 1.5'],
    ['x', 'invalid minutes: x'],
    ['9007199254740993', 'invalid minutes: 9007199254740993'],
    ['', 'minutes cannot be empty'],
  ])('rejects %p minutes', (minutes, message) => {
    expect(() => addLog(db, 'demo', { date: today, minutes, summary: 's' })).toThrow(message);
  });
});
