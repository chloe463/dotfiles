import { afterAll, beforeEach, expect, describe, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDate, type Project, type Task } from './ai_board_db';
import { parseArgs, parsePlan, renderPlan, renderPullRequests, selectProjects } from './ai_board';
import {
  classify,
  countUncheckedTestPlanItems,
  dataIfOnlyNotFound,
  pullRequestsQuery,
  resolvePullRequests,
  searchQuery,
  sinceDate,
  type PullRequest,
} from './ai_board_github';

function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 1,
    url: 'https://github.com/o/r/pull/1',
    title: 'title',
    body: '',
    headRefName: 'feature',
    baseRefName: 'main',
    isDraft: false,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    ciState: 'SUCCESS',
    unresolvedThreads: 0,
    pendingReviewRequests: 0,
    ...overrides,
  };
}

const uncheckedBody = '## Test Plan\n\n- [ ] check it\n';

describe('countUncheckedTestPlanItems', () => {
  it('counts unchecked items in the Test Plan section only', () => {
    const body = '## Summary\n- [ ] not this\n\n## Test Plan\n\n- [x] done\n- [ ] one\n* [ ] two\n\n## Notes\n- [ ] nor this\n';
    expect(countUncheckedTestPlanItems(body)).toBe(2);
  });

  it('reads a section at the end of the body', () => {
    expect(countUncheckedTestPlanItems('## test plan\n- [ ] one')).toBe(1);
  });

  it('accepts a Japanese heading', () => {
    expect(countUncheckedTestPlanItems('## テスト手順\n- [ ] one\n')).toBe(1);
  });

  it('returns 0 without the section', () => {
    expect(countUncheckedTestPlanItems('## Summary\n- [ ] one\n')).toBe(0);
  });

  it('handles CRLF bodies from the GitHub web UI', () => {
    expect(countUncheckedTestPlanItems('## Test Plan\r\n- [ ] one\r\n- [x] two\r\n')).toBe(1);
  });
});

describe('classify', () => {
  it.each([
    ['failing CI', { ciState: 'FAILURE' }, 'ai', 'CI 失敗'],
    ['a conflict', { mergeable: 'CONFLICTING' }, 'ai', 'コンフリクト'],
    ['requested changes', { reviewDecision: 'CHANGES_REQUESTED' }, 'ai', '修正依頼'],
    ['unresolved threads', { unresolvedThreads: 2 }, 'ai', '指摘未解消 2件'],
    ['running CI', { ciState: 'PENDING' }, 'waiting', 'CI 実行中'],
    ['an unchecked test plan', { body: uncheckedBody }, 'human', '手動テスト待ち 1件'],
    ['a draft', { isDraft: true }, 'human', 'ready 待ち'],
    ['a required review', { reviewDecision: 'REVIEW_REQUIRED' }, 'waiting', 'レビュー待ち'],
    ['a requested review', { pendingReviewRequests: 1 }, 'waiting', 'レビュー待ち'],
    ['an approval', { reviewDecision: 'APPROVED' }, 'human', 'マージ可'],
    ['nothing left to do', {}, 'human', 'マージ可'],
    ['no CI at all', { ciState: null }, 'human', 'マージ可'],
  ] as [string, Partial<PullRequest>, string, string][])('classifies %s', (_name, overrides, ball, label) => {
    expect(classify(pr(overrides), 'main', [])).toEqual({ ball, label } as never);
  });

  it('shows the base PR number for a stacked PR', () => {
    const base = pr({ number: 7, headRefName: 'lower' });
    expect(classify(pr({ baseRefName: 'lower' }), 'main', [base]).label).toBe('#7 のマージ待ち');
  });

  it('shows the branch name when the base has no open PR', () => {
    expect(classify(pr({ baseRefName: 'release' }), 'main', []).label).toBe('release のマージ待ち');
  });

  it('respects the default branch name', () => {
    expect(classify(pr({ baseRefName: 'master' }), 'master', []).label).toBe('マージ可');
  });

  it('puts what the agent can fix ahead of what waits on a person', () => {
    const status = classify(pr({ ciState: 'FAILURE', body: uncheckedBody, isDraft: true }), 'main', []);
    expect(status.label).toBe('CI 失敗');
  });
});

describe('parsePlan', () => {
  const plan = `# Plan

| Task | Topic | PR |
|---|---|---|
| 0-1-1 | setup | done |
| 1-1-1 | first | #10 #11 |
| 1-1-2 | second | wip |
| 1-1-3 | a | b | |
Not a table: 2-1-1
`;

  it('reads task rows and ignores everything else', () => {
    expect(parsePlan(plan).map((task) => task.id)).toEqual(['0-1-1', '1-1-1', '1-1-2', '1-1-3']);
  });

  it('reads the state from the last cell', () => {
    const [setup, first, second, third] = parsePlan(plan);
    expect(setup.done).toBe(true);
    expect(first.prNumbers).toEqual([10, 11]);
    expect(second.wip).toBe(true);
    expect(third).toMatchObject({ topic: 'a | b', prNumbers: [], done: false, wip: false });
  });
});

const base = 'https://github.com/o/r/pull/';
function task(key: string, status: Task['status'], prs: number[] = [], name = key): Task {
  return {
    id: 0, project_id: 1, key, name, purpose: null, goal: null, status, started_on: null, ended_on: null,
    prs: prs.map((n) => `${base}${n}`),
  };
}
const merged = (...numbers: number[]) => new Set(numbers.map((n) => `${base}${n}`));

describe('renderPlan', () => {
  const project = { slug: 'proj', name: 'Project' };
  const tasks = [
    task('1-1-1', 'todo', [1]),
    task('1-1-2', 'todo', [1, 2]),
    task('1-1-3', 'wip', [], 'in progress'),
    task('2-1-1', 'done'),
    task('2-1-2', 'todo', [], 'next one'),
    task('2-1-3', 'todo', [], 'later'),
  ];

  it('counts a task as done when its status is done or all its PRs are merged', () => {
    expect(renderPlan(project, tasks, merged(1))[0]).toBe('proj Project  Phase 1: 1/3  Phase 2: 1/3');
  });

  it('lists work in progress and the first untouched task', () => {
    expect(renderPlan(project, tasks, merged(1)).slice(1)).toEqual(['着手中: 1-1-3', '次: 2-1-2 next one']);
  });

  it('does not count dropped tasks, nor offer them as wip or next', () => {
    const lines = renderPlan(
      project,
      [task('1-1-1', 'dropped'), task('1-1-2', 'done'), task('1-1-3', 'todo', [], 'c'), task('2-1-1', 'dropped')],
      new Set(),
    );
    expect(lines).toEqual(['proj Project  Phase 1: 1/2', '次: 1-1-3 c']);
  });

  it('does not offer a task that has a PR, or a wip task that is done, as wip or next', () => {
    expect(renderPlan(project, [task('1-1-1', 'wip', [5]), task('1-1-2', 'todo', [6])], merged(5)).slice(1)).toEqual([
      '次: 未着手のタスクなし',
    ]);
  });

  it('says so when nothing is left to start', () => {
    const lines = renderPlan(project, [task('1-1-1', 'done')], new Set());
    expect(lines[lines.length - 1]).toBe('次: 未着手のタスクなし');
  });
});

describe('URL case', () => {
  it('counts a merged PR as done even if the stored URL differs in case', () => {
    const stored = { ...task('1-1-1', 'todo'), prs: ['https://github.com/O/R/pull/1'] };
    expect(renderPlan({ slug: 'p', name: 'P' }, [stored], merged(1))[0]).toBe('p P  Phase 1: 1/1');
  });

  it('labels an open PR with its task even if the stored URL differs in case', () => {
    const stored = { ...task('1-3-2', 'wip'), prs: ['https://github.com/O/R/pull/1'] };
    expect(renderPullRequests([pr()], 'main', [{ slug: 'p', tasks: [stored] }], 80)[1]).toBe('  #1 1-3-2 マージ可  title');
  });
});

describe('resolvePullRequests', () => {
  const node = (n: number, state: string) => ({
    pullRequest: {
      number: n, url: `${base}${n}`, state, reviewRequests: { totalCount: 0 }, reviewThreads: { nodes: [] },
      commits: { nodes: [] },
    },
  }) as never;
  const urls = [1, 2, 3, 4, 5, 6, 7].map((n) => `${base}${n}`);
  const data = {
    pr0: node(1, 'OPEN'),
    pr1: node(2, 'MERGED'),
    pr2: node(3, 'CLOSED'),
    pr3: { pullRequest: null }, // an issue number or a missing PR
    pr4: null, // a missing repository
    pr5: {} as never,
    // pr6 is missing from the data altogether.
  };

  it('sorts nodes into merged, open and unresolved', () => {
    const result = resolvePullRequests(data, urls);
    expect([...result.merged]).toEqual([`${base}2`]);
    expect(result.open.map((p) => p.number)).toEqual([1]);
    expect(result.unresolved).toEqual([`${base}4`, `${base}5`, `${base}6`, `${base}7`]);
  });

  it('keys merged on the stored URL, lowercased, not on the one GitHub returns', () => {
    const stored = 'https://github.com/O/R/pull/2';
    expect([...resolvePullRequests({ pr0: node(2, 'MERGED') }, [stored]).merged]).toEqual([stored.toLowerCase()]);
  });

  it('has nothing unresolved when every URL resolves, even a closed PR', () => {
    expect(resolvePullRequests({ pr0: node(3, 'CLOSED') }, [`${base}3`])).toEqual({
      merged: new Set(), open: [], unresolved: [],
    });
  });
});

describe('selectProjects', () => {
  const project = (slug: string, repo: string, ended_on: string | null = null): Project => ({
    id: 1, slug, name: slug, summary: null, repo, manager_session: null, umbrella_issue_url: null,
    plan_path: null, started_on: null, ended_on,
  });
  const all = [project('a', 'Owner/Repo'), project('b', 'owner/repo', '2026-12-01'), project('c', 'x/y')];

  it('picks the going projects of the repository, ignoring case', () => {
    expect(selectProjects(all, 'owner/REPO').map((p) => p.slug)).toEqual(['a']);
  });

  it('shows an ended project when asked for it, whatever its repository', () => {
    expect(selectProjects(all, 'owner/repo', 'b').map((p) => p.slug)).toEqual(['b']);
    expect(selectProjects(all, 'owner/repo', 'c').map((p) => p.slug)).toEqual(['c']);
  });

  it('fails for an unknown slug', () => {
    expect(() => selectProjects(all, 'owner/repo', 'nope')).toThrow('project not found: nope');
  });
});

describe('pullRequestsQuery', () => {
  it('asks for each PR through its repository, aliased, in one query', () => {
    const query = pullRequestsQuery(['https://github.com/o/r/pull/1', 'https://github.com/A/b.c/pull/22']);
    expect(query).toContain('pr0: repository(owner: "o", name: "r") { pullRequest(number: 1) {');
    expect(query).toContain('pr1: repository(owner: "A", name: "b.c") { pullRequest(number: 22) {');
    expect(query).not.toContain('resource(');
    expect(query.match(/defaultBranchRef \{ name \}/g)).toHaveLength(2); // once per URL
  });
});

describe('renderPullRequests', () => {
  it('groups by whose turn it is, with the task key when a task has the PR', () => {
    const prs = [
      pr({ number: 3, url: 'https://github.com/o/r/pull/3', reviewDecision: 'REVIEW_REQUIRED', title: 'waits' }),
      pr({ number: 2, url: 'https://github.com/o/r/pull/2', ciState: 'FAILURE', title: 'broken' }),
      pr({ number: 1, title: 'ready' }),
    ];
    const projects = [{ slug: 'p', tasks: [task('1-3-2', 'wip', [1])] }];
    expect(renderPullRequests(prs, 'main', projects, 80)).toEqual([
      '▶ あなたの番 (1)',
      '  #1 1-3-2 マージ可  ready',
      '    https://github.com/o/r/pull/1',
      '▶ AI の番 (1)',
      '  #2 CI 失敗  broken',
      '    https://github.com/o/r/pull/2',
      '▶ 待ち (1)',
      '  #3 レビュー待ち  waits',
      '    https://github.com/o/r/pull/3',
    ]);
  });

  it('prefixes the project slug when more than one project is shown', () => {
    const projects = [
      { slug: 'a', tasks: [task('1-1-1', 'wip', [9])] },
      { slug: 'b', tasks: [task('1-3-2', 'wip', [1])] },
    ];
    expect(renderPullRequests([pr()], 'main', projects, 80)[1]).toBe('  #1 b 1-3-2 マージ可  title');
  });

  it('truncates rows to the width, counting wide characters', () => {
    const [, row] = renderPullRequests([pr({ title: 'あ'.repeat(50) })], 'main', [], 30);
    expect(Bun.stringWidth(row)).toBeLessThanOrEqual(30);
    expect(row.endsWith('…')).toBe(true);
  });

  it('never truncates the URL', () => {
    const url = 'https://github.com/owner/a-very-long-repository-name/pull/123';
    const [, , line] = renderPullRequests([pr({ url })], 'main', [], 20);
    expect(line).toBe(`    ${url}`);
  });

  it('says so when there are no PRs', () => {
    expect(renderPullRequests([], 'main', [], 80)).toEqual(['オープンな PR はありません']);
  });
});

describe('sinceDate', () => {
  it('goes back the given number of days', () => {
    expect(sinceDate(new Date('2026-11-03T12:00:00Z'), 7)).toBe('2026-10-27');
  });

  it('crosses a year boundary', () => {
    expect(sinceDate(new Date('2026-01-03T00:00:00Z'), 7)).toBe('2025-12-27');
  });
});

describe('searchQuery', () => {
  it('asks only for my open PRs created since the date', () => {
    expect(searchQuery('o', 'r', '2026-10-27')).toBe(
      'repo:o/r is:pr is:open author:@me created:>=2026-10-27 sort:updated-desc',
    );
  });
});

describe('parseArgs', () => {
  it('defaults to a week without watching', () => {
    expect(parseArgs([])).toEqual({ days: 7 });
  });

  it('reads the number of days', () => {
    expect(parseArgs(['--days', '14'])).toEqual({ days: 14 });
    expect(parseArgs(['-d', '3'])).toEqual({ days: 3 });
  });

  it('watches with the default interval when none is given', () => {
    expect(parseArgs(['--watch'])).toEqual({ days: 7, watch: 60 });
  });

  it('does not take the next flag as the interval', () => {
    expect(parseArgs(['-w', '--days', '3'])).toEqual({ days: 3, watch: 60 });
    expect(parseArgs(['--days', '3', '-w', '30'])).toEqual({ days: 3, watch: 30 });
  });

  it('names the flag when its value is missing', () => {
    expect(() => parseArgs(['-p'])).toThrow('missing value for -p');
  });

  it('reads the project', () => {
    expect(parseArgs(['--project', 'wf'])).toEqual({ days: 7, project: 'wf' });
    expect(parseArgs(['-p', 'wf', '-d', '3'])).toEqual({ days: 3, project: 'wf' });
  });

  it.each([
    [['--project']],
    [['-p', '--days']],
    [['--days']],
    [['--days', '0']],
    [['--days', 'x']],
    [['--watch', 'x']],
    [['--watch', '0']],
    [['--bogus']],
  ])('rejects %p', (args) => {
    expect(() => parseArgs(args)).toThrow();
  });
});

describe('dataIfOnlyNotFound', () => {
  // The shape gh prints for `pr1: pullRequest(number: 213) pr2: pullRequest(number: 99999)`.
  const notFound = JSON.stringify({
    data: { repository: { pr1: { number: 213 }, pr2: null } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'pr2'], message: 'Could not resolve to a PullRequest' }],
  });

  it('keeps the data of the PRs that exist', () => {
    expect(dataIfOnlyNotFound<object>(notFound)).toEqual({ repository: { pr1: { number: 213 }, pr2: null } });
  });

  it.each([
    ['another error type', JSON.stringify({ data: { repository: null }, errors: [{ type: 'FORBIDDEN' }] })],
    ['NOT_FOUND mixed with another error', JSON.stringify({ data: {}, errors: [{ type: 'NOT_FOUND' }, { type: 'RATE_LIMITED' }] })],
    ['no data', JSON.stringify({ errors: [{ type: 'NOT_FOUND' }] })],
    ['no errors', JSON.stringify({ data: {} })],
    ['non-JSON output', 'gh: HTTP 502'],
  ])('gives up on %s', (_name, stdout) => {
    expect(dataIfOnlyNotFound(stdout)).toBeUndefined();
  });
});

describe('subcommands', () => {
  const root = mkdtempSync(join(tmpdir(), 'ai-board-cli-test-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let db: string;
  let count = 0;

  function cli(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'ai_board.ts'), ...args], {
      // bun test runs in UTC without setting TZ, so pass on the zone this process is really in.
      env: { ...process.env, TZ: Intl.DateTimeFormat().resolvedOptions().timeZone, AI_BOARD_DB: db },
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }
  const json = (...args: string[]) => JSON.parse(cli(...args, '--json').stdout);

  beforeEach(() => {
    db = join(root, `${++count}.db`);
    expect(cli('project', 'add', 'demo', '--name', 'Demo', '--repo', 'owner/repo').code).toBe(0);
  });

  it('round-trips what was added through show --json', () => {
    const today = localDate();
    cli('task', 'add', 'demo', '1-1-1', '--name', 'first', '--purpose', 'why', '--goal', 'what');
    cli('task', 'update', 'demo', '1-1-1', '--status', 'wip');
    cli('task', 'pr', 'demo', '1-1-1', 'https://github.com/owner/repo/pull/1');
    cli('log', 'add', 'demo', '--minutes', '30', '--summary', 'test');
    expect(json('project', 'show', 'demo')).toEqual({
      project: {
        id: 1, slug: 'demo', name: 'Demo', summary: null, repo: 'owner/repo', manager_session: null,
        umbrella_issue_url: null, plan_path: null, started_on: today, ended_on: null,
      },
      tasks: [{
        id: 1, project_id: 1, key: '1-1-1', name: 'first', purpose: 'why', goal: 'what', status: 'wip',
        started_on: today, ended_on: null, prs: ['https://github.com/owner/repo/pull/1'],
      }],
      work_logs: [{ id: 1, project_id: 1, date: today, minutes: 30, summary: 'test' }],
    });
  });

  it('prints the changed row with --json and one line without', () => {
    expect(json('project', 'update', 'demo', '--umbrella-issue-url', 'https://example.com/1')).toMatchObject({
      slug: 'demo', umbrella_issue_url: 'https://example.com/1',
    });
    expect(cli('task', 'add', 'demo', '1-1-1', '--name', 'first').stdout).toBe('added task demo 1-1-1\n');
    expect(json('log', 'add', 'demo', '--minutes', '5', '--summary', 's', '--date', '2026-12-01')).toMatchObject({
      date: '2026-12-01', minutes: 5,
    });
    expect(json('project', 'end', 'demo').ended_on).toBe(localDate());
  });

  it('accepts a valid repo', () => {
    expect(json('project', 'update', 'demo', '--repo', 'My-Org/my.repo_1').repo).toBe('My-Org/my.repo_1');
  });

  it('refuses to end a project twice, keeping the first date', () => {
    cli('project', 'update', 'demo', '--ended-on', '2026-12-01');
    expect(cli('project', 'end', 'demo')).toEqual({
      code: 1, stdout: '', stderr: 'ai-board: project already ended: demo (2026-12-01)\n',
    });
    expect(json('project', 'show', 'demo').project.ended_on).toBe('2026-12-01');
  });

  it('lists projects and tasks', () => {
    cli('task', 'add', 'demo', '1-1-1', '--name', 'first');
    expect(json('task', 'list', 'demo')).toMatchObject([{ key: '1-1-1', prs: [] }]);
    expect(cli('task', 'list', 'demo').stdout).toContain('1-1-1');
    cli('project', 'end', 'demo');
    expect(json('project', 'list')).toEqual([]);
    expect(json('project', 'list', '--all')).toMatchObject([{ slug: 'demo' }]);
  });

  it.each([
    [['project', 'update', 'demo', '--bogus', 'x'], 'unknown flag: --bogus'],
    [['project', 'update', 'demo', '--id', '9'], 'unknown flag: --id'],
    [['project', 'update', 'demo', '--started_on', '2026-12-01'], 'unknown flag: --started_on'],
    [['project', 'update', 'demo', '--name'], 'missing value for --name'],
    [['project', 'update', 'demo', '--name', '--json'], 'missing value for --name'],
    [['project', 'update', 'demo', '--name', ''], 'name cannot be empty'],
    [['project', 'update', 'demo'], 'nothing to update'],
    [['project', 'update', 'demo', '--repo', 'https://github.com/o/n'], 'invalid repo: https://github.com/o/n'],
    [['project', 'update', 'demo', '--repo', 'o/n.git'], 'invalid repo: o/n.git'],
    [['project', 'add', 'other', '--name', 'x', '--repo', 'o/n.git'], 'invalid repo: o/n.git'],
    [['project', 'show', 'nope'], 'project not found: nope'],
    [['project', 'add', 'demo', '--name', 'x', '--repo', 'o/r'], 'project already exists: demo'],
    [['project', 'add', 'other', '--repo', 'o/r'], 'name is required'],
    [['project', 'update', 'demo', '--started-on', '2026-02-30'], 'invalid date: 2026-02-30'],
    [['task', 'update', 'demo', '9-9-9', '--name', 'x'], 'task not found: demo 9-9-9'],
    [['task', 'add', 'demo'], 'usage: ai-board task add <slug> <key>'],
    [['log', 'add', 'demo', '--minutes', '0', '--summary', 's'], 'invalid minutes: 0'],
    [['task', 'pr', 'demo', '1-1-1'], 'usage: ai-board task pr <slug> <key> <url>...'],
    [['log', 'bogus'], 'unknown command: log bogus'],
  ])('%p fails with %p', (args, message) => {
    expect(cli(...args)).toEqual({ code: 1, stdout: '', stderr: `ai-board: ${message}\n` });
  });

  describe('import', () => {
    const plan = join(root, 'plan.md');
    const planText = '| 0-1-1 | setup | done |\n| 1-1-1 | first | #10 #11 #10 |\n| 1-1-2 | | wip |\n| 1-1-3 | third | |\n';
    const tasks = () => json('task', 'list', 'demo');

    it('adds a task per row, linking PRs of the project repo and keeping dates empty', () => {
      writeFileSync(plan, planText);
      expect(cli('import', 'demo', plan)).toEqual({ code: 0, stdout: 'imported 4 tasks into demo\n', stderr: '' });
      expect(tasks().map((t: Task) => [t.key, t.name, t.status, t.prs, t.started_on, t.ended_on])).toEqual([
        ['0-1-1', 'setup', 'done', [], null, null],
        ['1-1-1', 'first', 'todo', ['https://github.com/owner/repo/pull/10', 'https://github.com/owner/repo/pull/11'], null, null],
        ['1-1-2', '1-1-2', 'wip', [], null, null],
        ['1-1-3', 'third', 'todo', [], null, null],
      ]);
      expect(json('project', 'show', 'demo').project.plan_path).toBe(plan);
    });

    it('prints the tasks with --json and keeps an existing plan_path', () => {
      writeFileSync(plan, planText);
      cli('project', 'update', 'demo', '--plan-path', '/kept.md');
      expect(json('import', 'demo', plan)).toMatchObject([{ key: '0-1-1' }, { key: '1-1-1' }, { key: '1-1-2' }, { key: '1-1-3' }]);
      expect(json('project', 'show', 'demo').project.plan_path).toBe('/kept.md');
    });

    it('writes nothing when a key already exists', () => {
      writeFileSync(plan, planText);
      cli('task', 'add', 'demo', '1-1-2', '--name', 'old');
      expect(cli('import', 'demo', plan)).toEqual({ code: 1, stdout: '', stderr: 'ai-board: task already exists: demo 1-1-2\n' });
      expect(tasks().map((t: Task) => t.key)).toEqual(['1-1-2']);
      expect(json('project', 'show', 'demo').project.plan_path).toBeNull();
    });

    it('fails without a task table, or for an unknown project', () => {
      writeFileSync(plan, '# nothing here\n');
      expect(cli('import', 'demo', plan).stderr).toBe(`ai-board: no tasks found in ${plan}\n`);
      expect(cli('import', 'nope', plan).stderr).toBe('ai-board: project not found: nope\n');
    });
  });

  it('documents the subcommands in --help', () => {
    for (const args of [['--help'], ['project', '--help']]) {
      const { code, stdout } = cli(...args);
      expect(code).toBe(0);
      expect(stdout).toContain('ai-board log add <slug>');
      expect(stdout).toContain('$AI_BOARD_DB or ${XDG_DATA_HOME:-~/.local/share}/ai-board/ai-board.db');
    }
  });

  it('takes -h as a value, not as a request for help', () => {
    expect(json('project', 'update', 'demo', '--summary', '-h').summary).toBe('-h');
  });
});
