import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from './ai_board_db';
import { classify, resolvePullRequestStates, type PrState, type PullRequest } from './ai_board_github';
import { createHandler, minutesThisWeek, parseServeArgs, startServer, type Deps } from './ai_board_web';

const dir = mkdtempSync(join(tmpdir(), 'ai-board-web-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let dbFile: string;
let n = 0;
beforeEach(() => {
  dbFile = join(dir, `db-${n++}.db`);
});

const pull = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`;
const key = (url: string) => url.toLowerCase();

function openPr(repo: string, number: number, overrides: Partial<PullRequest> = {}): PrState {
  const pr: PullRequest = {
    number, url: pull(repo, number), title: `pr ${number}`, body: '', headRefName: `b${number}`, baseRefName: 'main',
    isDraft: false, reviewDecision: null, mergeable: 'MERGEABLE', ciState: null, unresolvedThreads: 0,
    pendingReviewRequests: 0, ...overrides,
  };
  return { kind: 'open', pr, status: classify(pr, 'main', [pr]) };
}

// 2026-12-23 is a Wednesday.
const NOW = new Date(2026, 11, 23, 10, 42);

function setup(fetchStates: Deps['fetchStates'] = () => new Map(), now: () => Date = () => NOW) {
  const calls: string[][] = [];
  const deps: Deps = {
    openDb: () => store.openDb(dbFile),
    fetchStates: (urls) => (calls.push(urls), fetchStates(urls)),
    now,
  };
  return { calls, handler: createHandler(deps) };
}

function seed(fn: (db: ReturnType<typeof store.openDb>) => void) {
  const db = store.openDb(dbFile);
  try { fn(db); } finally { db.close(); }
}

const get = (handler: ReturnType<typeof createHandler>, path: string, init: RequestInit = {}) =>
  handler(new Request(`http://127.0.0.1:4747${path}`, init));
const text = async (handler: ReturnType<typeof createHandler>, path: string) => (await get(handler, path)).text();

describe('pages', () => {
  it('shows projects, tasks and total time, and answers 200 on an empty database', async () => {
    const { handler } = setup();
    const empty = await get(handler, '/');
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain('プロジェクトがありません');

    seed((db) => {
      store.addProject(db, { slug: 'alpha', name: 'Alpha project', repo: 'o/r', summary: 'sum' });
      store.addTask(db, 'alpha', '1-1-1', { name: 'First task', goal: 'the goal' });
      store.addLog(db, 'alpha', { date: '2026-12-22', minutes: '90', summary: 'worked' });
      store.addLog(db, 'alpha', { date: '2026-12-10', minutes: '30', summary: 'earlier' });
    });
    const index = await text(handler, '/');
    expect(index).toContain('Alpha project');
    expect(index).toContain('今週 1h 30m');
    const detail = await text(handler, '/projects/alpha');
    expect(detail).toContain('First task');
    expect(detail).toContain('ゴール: the goal');
    expect(detail).toContain('2h</strong>'); // 120 minutes in total
    expect(detail).not.toContain('マネージャー'); // an empty value leaves its row out
  });

  it('lists ended projects newest first with done and dropped counts, without asking GitHub', async () => {
    const { handler, calls } = setup();
    seed((db) => {
      for (const [slug, ended] of [['older', '2026-10-28'], ['newer', '2026-12-10']]) {
        store.addProject(db, { slug, name: `Name ${slug}`, repo: 'o/r', started_on: '2026-10-12', ended_on: ended });
      }
      store.addTask(db, 'newer', '1-1-1', { name: 'a', status: 'done' });
      store.addTask(db, 'newer', '1-1-2', { name: 'b', status: 'dropped' });
      store.addLog(db, 'newer', { date: '2026-11-01', minutes: '75', summary: 's' });
      const task = store.addTask(db, 'older', '1-1-1', { name: 'c', status: 'done' });
      store.addTaskPrs(db, 'older', task.key, [pull('o/r', 1)]);
    });
    const index = await text(handler, '/');
    expect(index.indexOf('Name newer')).toBeLessThan(index.indexOf('Name older'));
    expect(index).toContain('1 完了 · 1 中止');
    expect(index).toContain('1h 15m');
    expect(calls).toEqual([]);
    expect((await get(handler, '/projects/older')).status).toBe(200); // an ended project can be opened
  });

  it('counts a task whose PRs are all merged as done even when it is wip, and leaves out dropped ones', async () => {
    const { handler } = setup((urls) => new Map(urls.map((url) => [key(url), { kind: 'merged' } as PrState])));
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'O/Repo' });
      store.addTask(db, 'p', '1-1-1', { name: 'merged but wip', status: 'wip' });
      // Capitals in the stored URL, while the states are keyed lowercased.
      store.addTaskPrs(db, 'p', '1-1-1', [pull('O/Repo', 1)]);
      store.addTask(db, 'p', '1-1-2', { name: 'todo' });
      store.addTask(db, 'p', '1-1-3', { name: 'dropped one', status: 'dropped' });
    });
    expect(await text(handler, '/')).toContain('タスク 1 / 2 完了');
    const detail = await text(handler, '/projects/p');
    expect(detail).toContain('<div class="tile-value">1 / 2</div>');
    expect(detail).toContain('マージ済み');
    expect(detail).toContain('中止');
  });

  it('classifies PRs against their own repository, so same-named branches do not mix', async () => {
    const node = (number: number, base: string, head: string) => ({
      pullRequest: {
        number, url: '', title: `t${number}`, body: '', headRefName: head, baseRefName: base, isDraft: false,
        reviewDecision: null, mergeable: 'MERGEABLE', state: 'OPEN', reviewRequests: { totalCount: 0 },
        reviewThreads: { nodes: [] }, commits: { nodes: [] },
      },
      defaultBranchRef: { name: 'main' },
    }) as never;
    // r1 #1 is stacked on branch "feat" (PR #2 of r1). r2 #2 is also based on "feat", and has no such parent.
    const urls = [pull('o/r1', 1), pull('o/r1', 2), pull('o/r2', 2)];
    const states = resolvePullRequestStates(
      { pr0: node(1, 'feat', 'child'), pr1: node(2, 'main', 'feat'), pr2: node(2, 'feat', 'x') },
      urls,
    );
    const label = (url: string) => (states.get(key(url)) as Extract<PrState, { kind: 'open' }>).status.label;
    expect(label(urls[0])).toBe('#2 のマージ待ち');
    expect(label(urls[2])).toBe('feat のマージ待ち');
  });

  it('uses the default branch of each repository, not main for all of them', () => {
    const node = (number: number, base: string, defaultBranch: string) => ({
      pullRequest: {
        number, url: '', title: `t${number}`, body: '', headRefName: `h${number}`, baseRefName: base, isDraft: false,
        reviewDecision: null, mergeable: 'MERGEABLE', state: 'OPEN', reviewRequests: { totalCount: 0 },
        reviewThreads: { nodes: [] }, commits: { nodes: [] },
      },
      defaultBranchRef: { name: defaultBranch },
    }) as never;
    const urls = [pull('o/dev', 1), pull('o/main', 2)];
    // Based on "develop": the default branch in o/dev, but a branch of its own in o/main.
    const states = resolvePullRequestStates({ pr0: node(1, 'develop', 'develop'), pr1: node(2, 'develop', 'main') }, urls);
    const label = (url: string) => (states.get(key(url)) as Extract<PrState, { kind: 'open' }>).status.label;
    expect(label(urls[0])).toBe('マージ可');
    expect(label(urls[1])).toBe('develop のマージ待ち');
  });

  it('tells merged, closed and missing PRs apart', () => {
    const closed = { pullRequest: { number: 1, state: 'CLOSED' }, defaultBranchRef: { name: 'main' } } as never;
    const states = resolvePullRequestStates(
      { pr0: closed, pr1: { pullRequest: null, defaultBranchRef: { name: 'main' } }, pr2: null },
      [pull('o/r', 1), pull('o/r', 2), pull('o/gone', 3)],
    );
    expect([...states.values()]).toEqual([{ kind: 'closed' }, { kind: 'missing' }, { kind: 'missing' }]);
  });

  it('shows closed and missing PRs, and does not say there are none when some cannot be found', async () => {
    const urls = [pull('o/r', 1), pull('o/r', 2)];
    const { handler } = setup(() => new Map<string, PrState>([[key(urls[0]), { kind: 'closed' }], [key(urls[1]), { kind: 'missing' }]]));
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'a', status: 'wip' });
      store.addTask(db, 'p', '1-1-2', { name: 'b', status: 'wip' });
      store.addTaskPrs(db, 'p', '1-1-1', [urls[0]]);
      store.addTaskPrs(db, 'p', '1-1-2', [urls[1]]);
    });
    const detail = await text(handler, '/projects/p');
    expect(detail).toContain('クローズ');
    expect(detail).toContain('見つからない');
    const res = await get(handler, '/');
    expect(res.status).toBe(200);
    const index = await res.text();
    expect(index).toContain('見つからない 1');
    expect(index).toContain('一部の PR が見つかりません');
    expect(index).not.toContain('あなたの番の PR はありません');
    expect(index).not.toContain('オープンな PR なし');
  });

  it('leaves out the PRs of dropped tasks', async () => {
    const dropped = pull('o/r', 9);
    const { handler, calls } = setup((urls) => new Map(urls.map((url) => [key(url), openPr('o/r', 9)])));
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'gone', status: 'dropped' });
      store.addTaskPrs(db, 'p', '1-1-1', [dropped]);
    });
    const index = await text(handler, '/');
    expect(calls.flat()).not.toContain(dropped);
    expect(index).not.toContain('pr 9');
    expect(index).toContain('オープンな PR なし');
    expect(await text(handler, '/projects/p')).toContain('中止');
  });

  it('shows unknown PRs beside the table too, not only when the table is empty', async () => {
    const urls = [pull('o/r', 1), pull('o/r', 2)];
    const { handler } = setup(() => new Map<string, PrState>([[key(urls[0]), openPr('o/r', 1)]]));
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      ['1-1-1', '1-1-2'].forEach((k, i) => {
        store.addTask(db, 'p', k, { name: k, status: 'wip' });
        store.addTaskPrs(db, 'p', k, [urls[i]]);
      });
    });
    const index = await text(handler, '/');
    const turn = index.slice(index.indexOf('id="turn"'), index.indexOf('</section>'));
    expect(turn).toContain('pr 1'); // the table has a row
    expect(turn).toContain('状態不明 1');
  });

  it('puts the PRs waiting for you in the table and counts the others', async () => {
    const urls = [1, 2, 3].map((number) => pull('o/r', number));
    const { handler } = setup(() => new Map<string, PrState>([
      [key(urls[0]), openPr('o/r', 1)],
      [key(urls[1]), openPr('o/r', 2, { ciState: 'FAILURE' })],
      [key(urls[2]), openPr('o/r', 3, { reviewDecision: 'REVIEW_REQUIRED' })],
    ]));
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'Pname', repo: 'o/r' });
      ['1-1-1', '1-1-2', '1-1-3'].forEach((k, i) => {
        store.addTask(db, 'p', k, { name: k, status: 'wip' });
        store.addTaskPrs(db, 'p', k, [urls[i]]);
      });
    });
    const index = await text(handler, '/');
    expect(index).toContain('pr 1');
    expect(index).not.toContain('pr 2');
    expect(index).toContain('AI の番 1');
    expect(index).toContain('待ち 1');
  });

  it('says so when no PR waits for you', async () => {
    const { handler } = setup();
    seed((db) => store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' }));
    expect(await text(handler, '/')).toContain('あなたの番の PR はありません');
  });

  it('does not claim there are none when some PR states are unknown', async () => {
    const { handler } = setup(() => { throw new Error('offline'); });
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'T', status: 'wip' });
      store.addTaskPrs(db, 'p', '1-1-1', [pull('o/r', 1)]);
    });
    const body = await text(handler, '/');
    expect(body).toContain('PR の状態を取得できていないため、分かりません');
    expect(body).not.toContain('あなたの番の PR はありません');
  });
});

describe('escaping', () => {
  it('escapes every value from the database and GitHub, and links only https URLs', async () => {
    const evil = '<img src=x onerror=1>';
    const urls = [pull('o/r', 1), pull('o/r', 2)];
    const { handler } = setup(() => new Map<string, PrState>([
      [key(urls[0]), openPr('o/r', 1, { title: evil })], // your turn: the title is on the index
      [key(urls[1]), openPr('o/r', 2, { baseRefName: evil })], // waiting: the branch is in the label
    ]));
    seed((db) => {
      store.addProject(db, {
        slug: 'x', name: '<script>alert(1)</script>', repo: 'o/r', summary: `"${evil}`,
        umbrella_issue_url: 'javascript:alert(1)',
      });
      store.addTask(db, 'x', '1-1-1', { name: '<b>bold</b>', goal: evil, purpose: evil, status: 'wip' });
      store.addTask(db, 'x', '1-1-2', { name: 'second', status: 'wip' });
      store.addTaskPrs(db, 'x', '1-1-1', [urls[0]]);
      store.addTaskPrs(db, 'x', '1-1-2', [urls[1]]);
      store.addLog(db, 'x', { date: '2026-12-22', minutes: '5', summary: evil });
    });
    const index = await text(handler, '/');
    const detail = await text(handler, '/projects/x');
    for (const body of [index, detail]) {
      expect(body).not.toContain('<script>alert');
      expect(body).not.toContain('<img src=x');
      expect(body).toContain('&#60;script&#62;');
    }
    expect(index).toContain('&#60;img src=x onerror=1&#62;'); // the PR title
    expect(detail).toContain('&#60;b&#62;bold'); // the task name
    expect(detail).not.toContain('<b>bold');
    // The branch in the label, goal, purpose and the log summary, each escaped on the detail page.
    expect(detail.match(/&#60;img src=x onerror=1&#62;/g)!.length).toBeGreaterThanOrEqual(4);
    expect(detail).not.toContain('href="javascript:');
    expect(detail).toContain('javascript:alert(1)'); // shown as text

    seed((db) => store.updateProject(db, 'x', { umbrella_issue_url: 'https://github.com/o/r/issues/228' }));
    expect(await text(handler, '/projects/x')).toContain('href="https://github.com/o/r/issues/228"');
    // A quote in the URL must not end the attribute.
    seed((db) => store.updateProject(db, 'x', { umbrella_issue_url: 'https://example.com/" onclick="alert(1)' }));
    const quoted = await text(handler, '/projects/x');
    expect(quoted).not.toContain('" onclick="');
    expect(quoted).toContain('&#34; onclick=&#34;');
  });

  it('escapes the error message in the banner', async () => {
    const { handler } = setup(() => { throw new Error('<img src=x onerror=1>'); });
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'T' });
      store.addTaskPrs(db, 'p', '1-1-1', [pull('o/r', 1)]);
    });
    const body = await text(handler, '/projects/p');
    expect(body).not.toContain('<img src=x');
    expect(body).toContain('&#60;img src=x onerror=1&#62;');
  });

  it('sends the policy with no inline style or script', async () => {
    const { handler } = setup();
    seed((db) => store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' }));
    const res = await get(handler, '/projects/p');
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    const body = await res.text();
    expect(body).not.toMatch(/ style=|<style|onclick=/i);
    expect(body).not.toMatch(/<script(?![^>]* src=)/);
  });
});

describe('requests', () => {
  it('serves the three static files and nothing else', async () => {
    const { handler } = setup();
    for (const [path, type] of [['/theme.css', 'text/css'], ['/app.css', 'text/css'], ['/app.js', 'text/javascript']]) {
      const res = await get(handler, path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain(type);
    }
    expect((await get(handler, '/ai_board_web.ts')).status).toBe(404);
    expect((await get(handler, '/..%2Fai_board.ts')).status).toBe(404);
    expect((await get(handler, '/theme.css/../app.js')).status).toBe(200); // normalised to /app.js by URL parsing
  });

  it('refuses another Host, other methods, and unknown paths', async () => {
    const { handler } = setup();
    seed((db) => store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' }));
    expect((await get(handler, '/', { headers: { host: 'evil.example:4747' } })).status).toBe(403);
    expect((await get(handler, '/', { headers: { host: 'localhost:4747' } })).status).toBe(200);
    for (const host of ['127.0.0.1.evil.example:4747', 'localhost.evil.example', 'evil-localhost']) {
      expect((await get(handler, '/', { headers: { host } })).status).toBe(403);
    }
    expect((await get(handler, '/', { method: 'POST' })).status).toBe(405);
    expect((await get(handler, '/projects/p', { method: 'DELETE' })).status).toBe(405);
    expect((await get(handler, '/api/projects')).status).toBe(404);
    expect((await get(handler, '/projects/nope')).status).toBe(404);
    expect((await get(handler, '/projects/%E0%A4%A')).status).toBe(404);
    const head = await get(handler, '/', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });
});

describe('GitHub', () => {
  function withProject() {
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'Zebra project', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'T', status: 'wip' });
      store.addTaskPrs(db, 'p', '1-1-1', [pull('o/r', 1)]);
    });
  }

  it('still answers 200 with the database content and the error when GitHub fails', async () => {
    const { handler } = setup(() => { throw new Error('gh: network down'); });
    withProject();
    for (const path of ['/', '/projects/p']) {
      const res = await get(handler, path);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('gh: network down');
      expect(body).toContain('Zebra project');
      expect(body).not.toContain('に取得'); // nothing was ever fetched, so no time is shown
    }
    expect(await text(handler, '/projects/p')).toContain('状態不明');
  });

  it('uses the last good data when a later fetch fails, and does not fetch again within 60 seconds', async () => {
    let time = NOW.getTime();
    let fail = false;
    const { handler, calls } = setup(
      (urls) => {
        if (fail) throw new Error('boom');
        return new Map(urls.map((url) => [key(url), { kind: 'merged' } as PrState]));
      },
      () => new Date(time),
    );
    withProject();
    expect(await text(handler, '/projects/p')).toContain('マージ済み');
    time += 59_000;
    await text(handler, '/projects/p');
    expect(calls).toHaveLength(1);

    fail = true;
    time += 2_000; // 61 seconds after the first fetch
    const body = await text(handler, '/projects/p');
    expect(calls).toHaveLength(2);
    expect(body).toContain('boom');
    expect(body).toContain('マージ済み'); // the earlier state is kept

    time += 30_000; // the failure is cached too
    await text(handler, '/projects/p');
    expect(calls).toHaveLength(2);
  });
});

describe('header time', () => {
  it('shows no fetch time without a PR to ask about, and shows it once data was fetched', async () => {
    const { handler, calls } = setup((urls) => new Map(urls.map((url) => [key(url), { kind: 'merged' } as PrState])));
    seed((db) => {
      store.addProject(db, { slug: 'none', name: 'No PRs', repo: 'o/r' });
      store.addProject(db, { slug: 'with', name: 'With PR', repo: 'o/r' });
      store.addTask(db, 'with', '1-1-1', { name: 'T' });
      store.addTaskPrs(db, 'with', '1-1-1', [pull('o/r', 1)]);
    });
    expect(await text(handler, '/projects/none')).not.toContain('に取得');
    expect(calls).toEqual([]);
    expect(await text(handler, '/projects/with')).toContain('GitHub 10:42 に取得');
  });
});

describe('fetch time with a date', () => {
  it('adds the date when the data was fetched on an earlier day', async () => {
    let time = NOW.getTime();
    let fail = false;
    const { handler } = setup(
      (urls) => {
        if (fail) throw new Error('offline');
        return new Map(urls.map((url) => [key(url), { kind: 'merged' } as PrState]));
      },
      () => new Date(time),
    );
    seed((db) => {
      store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r' });
      store.addTask(db, 'p', '1-1-1', { name: 'T' });
      store.addTaskPrs(db, 'p', '1-1-1', [pull('o/r', 1)]);
    });
    expect(await text(handler, '/projects/p')).toContain('GitHub 10:42 に取得');
    fail = true;
    time += 25 * 60 * 60 * 1000; // 11:42 the next day
    expect(await text(handler, '/projects/p')).toContain('GitHub 12-23 10:42 に取得');
  });
});

describe('errors', () => {
  it('puts the message in the 500 body and refreshes, so the tab recovers', async () => {
    const handler = createHandler({
      openDb: () => { throw new Error('database is locked'); },
      fetchStates: () => new Map(),
      now: () => NOW,
    });
    const res = await get(handler, '/');
    expect(res.status).toBe(500);
    expect(res.headers.get('refresh')).toBe('60');
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toContain('database is locked');
  });
});

describe('period in the detail header', () => {
  it('starts with the year', async () => {
    const { handler } = setup();
    seed((db) => store.addProject(db, { slug: 'p', name: 'P', repo: 'o/r', started_on: '2026-12-13' }));
    expect(await text(handler, '/projects/p')).toContain('2026-12-13 →');
  });
});

describe('work time of this week', () => {
  const log = (date: string, minutes: number) => ({ date, minutes }) as store.WorkLog;
  // The week of Wed 2026-12-23 runs Monday 12-21 to Sunday 12-27.
  const logs = [log('2026-12-20', 1), log('2026-12-21', 10), log('2026-12-27', 100), log('2026-12-28', 1000)];

  it('starts on Monday and ends on Sunday', () => {
    expect(minutesThisWeek(logs, NOW)).toBe(110);
  });

  it('treats Sunday as the last day of the week and Monday as the first of the next', () => {
    expect(minutesThisWeek(logs, new Date(2026, 11, 27, 23, 59))).toBe(110);
    expect(minutesThisWeek(logs, new Date(2026, 11, 28, 0, 0))).toBe(1000);
  });
});

describe('serve', () => {
  it('parses --port and rejects the rest', () => {
    expect(parseServeArgs([])).toEqual({ port: 4747 });
    expect(parseServeArgs(['--port', '8080'])).toEqual({ port: 8080 });
    for (const bad of [['--port'], ['--port', 'abc'], ['--port', '0'], ['--port', '70000'], ['--bogus']]) {
      expect(() => parseServeArgs(bad)).toThrow();
    }
  });

  it('listens on 127.0.0.1, and a taken port makes the command exit 1', async () => {
    const server = startServer(0, { openDb: () => store.openDb(dbFile), fetchStates: () => new Map(), now: () => NOW });
    try {
      expect(server.hostname).toBe('127.0.0.1');
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(res.status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${server.port}/`, { headers: { host: 'evil.example' } })).status).toBe(403);

      const proc = Bun.spawnSync(['bun', join(import.meta.dir, 'ai_board.ts'), 'serve', '--port', String(server.port)], {
        env: { ...process.env, AI_BOARD_DB: dbFile }, stderr: 'pipe', timeout: 10_000,
      });
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain(`ai-board: Failed to start server. Is port ${server.port} in use?`);
    } finally {
      server.stop(true);
    }
  });
});
