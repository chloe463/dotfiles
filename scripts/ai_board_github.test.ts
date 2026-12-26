import { afterAll, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gh, graphqlAllowingNotFound } from './ai_board_github';

const dir = mkdtempSync(join(tmpdir(), 'ai-board-gh-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Runs `fn` with a fake `gh` first on PATH.
function withFakeGh<T>(script: string, fn: () => T): T {
  const file = join(dir, 'gh');
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  try {
    return fn();
  } finally {
    process.env.PATH = path;
  }
}

describe('gh timeout', () => {
  it('gives up on a gh that hangs, and says so', () => {
    const started = Date.now();
    withFakeGh('exec sleep 5', () => {
      expect(() => gh(['api', 'x'], 300)).toThrow('gh timed out after 0.3s');
      expect(() => graphqlAllowingNotFound('query {}', 300)).toThrow('gh timed out after 0.3s');
    });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('still returns the output of a gh that answers in time', () => {
    expect(withFakeGh('echo hello', () => gh(['api', 'x'], 5000))).toBe('hello\n');
  });
});
