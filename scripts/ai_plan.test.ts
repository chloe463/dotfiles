import { expect, describe, it, beforeEach, afterEach } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Runs the real script with a stub `nvim` that records how it was started.

const script = join(import.meta.dir, '../bin/.local/bin/ai-plan');

let root: string;
let repo: string;
let record: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ai-plan-')));
  repo = join(root, 'repo');
  record = join(root, 'record');
  mkdirSync(repo);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin/nvim'), `#!/bin/bash\n{ echo "viewer=$AI_PLAN_VIEWER"; printf '%s\\n' "$@"; } > "${record}"\n`);
  chmodSync(join(root, 'bin/nvim'), 0o755);
  // Stub `ai-board`: `list` prints $STUB_LIST, `show <slug>` looks it up there; STUB_FAIL makes both fail.
  writeFileSync(
    join(root, 'bin/ai-board'),
    `#!/bin/bash
if [ -n "$STUB_FAIL" ]; then echo "ai-board: database is locked" >&2; exit 1; fi
[ "$1 $2" = "project list" ] && { echo "$STUB_LIST"; exit 0; }
if [ "$1 $2" = "project show" ]; then
  jq -e --arg s "$3" '{project: .[] | select(.slug == $s)}' <<< "$STUB_LIST" || { echo "ai-board: project not found: $3" >&2; exit 1; }
  exit 0
fi
exit 2
`,
  );
  chmodSync(join(root, 'bin/ai-board'), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function git(...args: string[]) {
  execFileSync('git', args, {
    cwd: repo,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' },
  });
}

function projects(...entries: [slug: string, planPath: string | null][]) {
  for (const [, planPath] of entries) {
    if (planPath?.startsWith(root)) {
      mkdirSync(dirname(planPath), { recursive: true });
      writeFileSync(planPath, '# plan');
    }
  }
  return JSON.stringify(entries.map(([slug, plan_path]) => ({ slug, plan_path })));
}

function run(args: string[] = [], cwd = repo, env: Record<string, string> = {}) {
  return spawnSync('bash', [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${join(root, 'bin')}:${process.env.PATH}`, ...env },
  });
}

function opened(): string[] {
  return readFileSync(record, 'utf8').trim().split('\n');
}

describe('ai-plan', () => {
  it('opens the given file unmodifiable, reloading, with the viewer plugins on', () => {
    const file = join(root, 'notes.md');
    writeFileSync(file, '# notes');

    expect(run([file], root).status).toBe(0);

    const args = opened();
    expect(args[0]).toBe('viewer=1');
    expect(args.slice(1, 3)).toEqual(['-M', '-n']);
    expect(args).toContain('set autoread');
    expect(args.some((arg) => arg.includes('checktime'))).toBe(true);
    expect(args.at(-1)).toBe(file);
  });

  it('opens the plan of a project given by slug, and fails for an unknown name', () => {
    const list = projects(['p', join(root, 'somewhere/plan.md')]);

    expect(run(['p'], root, { STUB_LIST: list }).status).toBe(0);
    expect(opened().at(-1)).toBe(join(root, 'somewhere/plan.md'));

    const result = run(['nope'], root, { STUB_LIST: list });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('project not found: nope');
  });

  it('fails for a project without a plan_path', () => {
    const result = run(['p'], root, { STUB_LIST: projects(['p', null]) });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('has no plan_path');
    expect(existsSync(record)).toBe(false);
  });

  it('prefers a file over a slug of the same name', () => {
    writeFileSync(join(root, 'p'), '# notes');

    run(['p'], root, { STUB_LIST: projects(['p', join(root, 'somewhere/plan.md')]) });

    expect(opened().at(-1)).toBe('p');
  });

  it('opens the only project whose plan is in this checkout', () => {
    git('init', '-q');
    const list = projects(['mine', join(repo, '.ai_logs/projects/mine/plan.md')], ['none', null], ['other', '/elsewhere/.ai_logs/projects/o/plan.md']);

    expect(run([], repo, { STUB_LIST: list }).status).toBe(0);
    expect(opened().at(-1)).toBe(join(repo, '.ai_logs/projects/mine/plan.md'));
  });

  it("finds the main checkout's project from a subdirectory and a worktree", () => {
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const expected = join(repo, '.ai_logs/projects/mine/plan.md');
    const env = { STUB_LIST: projects(['mine', expected]) };

    mkdirSync(join(repo, 'sub'));
    run([], join(repo, 'sub'), env);
    expect(opened().at(-1)).toBe(expected);

    const worktree = join(root, 'worktree');
    git('worktree', 'add', '-q', '-b', 'other', worktree);
    run([], worktree, env);
    expect(opened().at(-1)).toBe(expected);
  });

  it('lists the slugs when several projects match', () => {
    git('init', '-q');
    const list = projects(['a', join(repo, '.ai_logs/projects/a/plan.md')], ['none', null], ['b', join(repo, '.ai_logs/projects/b/plan.md')]);

    const result = run([], repo, { STUB_LIST: list });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ai-plan <slug>');
    expect(result.stderr).toContain('  a\n  b');
    expect(existsSync(record)).toBe(false);
  });

  it('explains how to register a project when none matches, including plans of another repository', () => {
    git('init', '-q');

    for (const list of ['[]', projects(['none', null], ['x', '/elsewhere/.ai_logs/projects/x/plan.md'])]) {
      const result = run([], repo, { STUB_LIST: list });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('ai-board project add');
    }
    expect(existsSync(record)).toBe(false);
  });

  it('shows the error of ai-board instead of reporting no candidates', () => {
    git('init', '-q');

    for (const args of [[], ['p']]) {
      const result = run(args, repo, { STUB_FAIL: '1' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('database is locked');
      expect(result.stderr).not.toContain('no project');
    }
  });

  it('fails without an argument outside a repository', () => {
    const result = run([], root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not inside a git repository');
    expect(existsSync(record)).toBe(false);
  });

  it('fails when the plan_path of a project does not exist', () => {
    const result = run(['p'], root, { STUB_LIST: projects(['p', '/nonexistent/plan.md']) });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('file not found');
    expect(existsSync(record)).toBe(false);
  });

  it('treats a missing argument that looks like a path as a file, without calling ai-board', () => {
    for (const arg of ['dir/plan', 'missing.md']) {
      const result = run([arg], root, { STUB_FAIL: '1' });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('file not found');
      expect(result.stderr).not.toContain('database is locked');
    }
    expect(existsSync(record)).toBe(false);
  });

  it('rejects extra arguments', () => {
    expect(run(['a.md', 'b.md'], root).status).toBe(1);
  });
});
