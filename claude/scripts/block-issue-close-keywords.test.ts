import { expect, describe, it, beforeAll, afterAll } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  closingBlockedBecause,
  findClosingCommand,
  findClosingReferences,
  messageSources,
  OWNER,
  parseMessageCommand,
  type GitHubLookup,
} from "./block-issue-close-keywords";

const noFiles = () => "";

// A repository and issues that belong to someone else
const others: GitHubLookup = { repository: () => "someone/repo", issueAuthor: () => "someone" };

describe("findClosingReferences", () => {
  it.each([
    "Fixes #12",
    "fix #1",
    "fixed #1",
    "Closes #3",
    "close #3",
    "closed #3",
    "Resolves #4",
    "resolve #4",
    "resolved #4",
    "CLOSES #5",
    "Fixes: #6",
    "fixes owner/repo#7",
    "feat: x\n\nThis fixes #8 for good",
  ])("matches %p", (text) => {
    expect(findClosingReferences(text)).not.toEqual([]);
  });

  it.each([
    "Refs #12",
    "related to #12",
    "hotfix #12",
    "prefix #12",
    "fixes the bug",
    "fixes #",
    "closes issue #12",
    "fix(api): handle null",
  ])("ignores %p", (text) => {
    expect(findClosingReferences(text)).toEqual([]);
  });

  it("returns every reference with its repository and number", () => {
    expect(findClosingReferences("Fixes #1, closes o/r#2")).toEqual([
      { text: "Fixes #1", number: 1 },
      { text: "closes o/r#2", repo: "o/r", number: 2 },
    ]);
  });
});

describe("closingBlockedBecause", () => {
  const ref = { text: "Fixes #1", number: 1 };
  const lookup = (author: string | null): GitHubLookup => ({ repository: () => null, issueAuthor: () => author });

  it("allows any issue in a repository the owner owns, without looking up the author", () => {
    const issueAuthor = () => {
      throw new Error("must not be called");
    };
    expect(closingBlockedBecause(ref, () => `${OWNER}/dotfiles`, { repository: () => null, issueAuthor })).toBeNull();
    expect(closingBlockedBecause({ ...ref, repo: `${OWNER.toUpperCase()}/x` }, () => null, { repository: () => null, issueAuthor })).toBeNull();
  });

  it("allows an issue the owner opened in someone else's repository", () => {
    expect(closingBlockedBecause(ref, () => "someone/repo", lookup(OWNER))).toBeNull();
  });

  it("blocks someone else's issue in someone else's repository", () => {
    expect(closingBlockedBecause(ref, () => "someone/repo", lookup("someone"))).toContain("opened by someone");
  });

  it("names the repository from the reference over the command's", () => {
    const seen: string[] = [];
    const recording: GitHubLookup = { repository: () => null, issueAuthor: (repo) => (seen.push(repo), "someone") };
    closingBlockedBecause({ ...ref, repo: "other/x" }, () => `${OWNER}/dotfiles`, recording);
    expect(seen).toEqual(["other/x"]);
  });

  it("blocks when GitHub can't be asked", () => {
    expect(closingBlockedBecause(ref, () => null, lookup(OWNER))).toContain("could not be determined");
    expect(closingBlockedBecause(ref, () => "someone/repo", lookup(null))).toContain("could not be looked up");
  });
});

describe("messageSources", () => {
  const flags = { short: { m: "text" as const, F: "file" as const }, long: { "--message": "text" as const, "--file": "file" as const } };
  it("reads separate, =-joined, fused and combined forms", () => {
    expect(messageSources(["-m", "a", "--message=b", "-mc", "-am", "d", "-F", "f", "--file", "g"], flags)).toEqual([
      { kind: "text", value: "a" },
      { kind: "text", value: "b" },
      { kind: "text", value: "c" },
      { kind: "text", value: "d" },
      { kind: "file", value: "f" },
      { kind: "file", value: "g" },
    ]);
  });
  it("ignores other flags and stops at --", () => {
    expect(messageSources(["--amend", "-v", "--", "-m", "x"], flags)).toEqual([]);
  });
});

describe("parseMessageCommand", () => {
  it("recognizes git commit with -C", () => {
    expect(parseMessageCommand(["git", "-C", "sub", "commit", "-m", "x"], "/r")).toEqual({
      label: "commit message",
      dir: "/r/sub",
      sources: [{ kind: "text", value: "x" }],
    });
  });
  it("recognizes gh pr create with -R", () => {
    expect(parseMessageCommand(["gh", "-R", "o/r", "pr", "create", "-t", "t", "-b", "body"], "/r")).toEqual({
      label: "pull request body",
      dir: "/r",
      repo: "o/r",
      sources: [{ kind: "text", value: "body" }],
    });
    expect(parseMessageCommand(["gh", "pr", "create", "-b", "body", "--repo=o/r"], "/r")?.repo).toBe("o/r");
  });
  it("ignores other commands", () => {
    expect(parseMessageCommand(["git", "log", "-m"], "/r")).toBeNull();
    expect(parseMessageCommand(["gh", "pr", "view", "-b", "Fixes #1"], "/r")).toBeNull();
    expect(parseMessageCommand(["echo", "git", "commit"], "/r")).toBeNull();
  });
});

describe("findClosingCommand", () => {
  it.each([
    'git commit -m "fix: x" -m "Closes #12"',
    "git commit -am 'Fixes #1'",
    'gh pr create --title t --body "Fixes owner/repo#3"',
    'gh pr create -t t --body="resolves #4"',
    'git commit -m "$(cat <<\'EOF\'\nfeat: x\n\nFixes #5\nEOF\n)"',
    "git commit -F - <<'EOF'\nfeat: x\n\nCloses #6\nEOF",
    "cat <<EOF | git commit -F -\nfixes #7\nEOF",
    "gh pr create --title t --body-file - <<< 'Fixes #8'",
    'gh pr edit 5 --body "Fixes #10"',
    "gh pr edit -F - <<< 'Closes #11'",
    'git add . && git commit -m "Fixes #9" && git push',
  ])("denies %p", (command) => {
    expect(findClosingCommand(command, "/r", noFiles, others)).not.toBeNull();
  });

  it.each([
    'git commit -m "fix(api): handle null" -m "Refs #12"',
    'gh pr create --title "Fixes #1" --body "Refs #1"',
    'git log --grep "Fixes #1"',
    'echo "Fixes #1"',
    "cat <<EOF > notes.md\nFixes #1\nEOF\ngit commit -m x",
  ])("allows %p", (command) => {
    expect(findClosingCommand(command, "/r", noFiles, others)).toBeNull();
  });

  it("allows closing keywords in the owner's repository", () => {
    const own: GitHubLookup = { repository: () => `${OWNER}/dotfiles`, issueAuthor: () => "someone" };
    expect(findClosingCommand('git commit -m "Fixes #1"', "/r", noFiles, own)).toBeNull();
    expect(findClosingCommand('gh pr create -t t -b "Closes #2"', "/r", noFiles, own)).toBeNull();
  });

  it("checks the repository given with -R instead of the directory's", () => {
    const own: GitHubLookup = { repository: () => `${OWNER}/dotfiles`, issueAuthor: () => "someone" };
    expect(findClosingCommand('gh pr create -R someone/repo -t t -b "Closes #2"', "/r", noFiles, own)).toContain(
      "someone/repo#2",
    );
  });

  it("denies when one of several references may not close its issue", () => {
    const byNumber: GitHubLookup = { repository: () => "someone/repo", issueAuthor: (_, n) => (n === 1 ? OWNER : "someone") };
    expect(findClosingCommand('git commit -m "Fixes #1" -m "Closes #2"', "/r", noFiles, byNumber)).toContain('"Closes #2"');
    expect(findClosingCommand('git commit -m "Fixes #1"', "/r", noFiles, byNumber)).toBeNull();
  });

  it("looks up the command's repository once, and only when needed", () => {
    let calls = 0;
    const counting: GitHubLookup = { repository: () => (calls++, "someone/repo"), issueAuthor: () => OWNER };
    findClosingCommand('git commit -m "Fixes #1" -m "Closes #2" -m "Fixes o/r#3"', "/r", noFiles, counting);
    expect(calls).toBe(1);
    findClosingCommand('git commit -m "feat: x"', "/r", noFiles, counting);
    expect(calls).toBe(1);
  });

  it("reads -F and --body-file relative to the command's directory", () => {
    const files: Record<string, string> = { "/r/sub/msg.txt": "Fixes #1", "/r/body.md": "Closes #2" };
    const read = (path: string) => files[path] ?? "";
    expect(findClosingCommand("git -C sub commit -F msg.txt", "/r", read, others)).toContain("Fixes #1");
    expect(findClosingCommand("cd sub && git commit --file=msg.txt", "/r", read, others)).toContain("Fixes #1");
    expect(findClosingCommand("gh pr create --body-file body.md", "/r", read, others)).toContain("Closes #2");
    expect(findClosingCommand("git commit -F other.txt", "/r", read, others)).toBeNull();
  });
});

describe("hook script", () => {
  const script = join(import.meta.dir, "block-issue-close-keywords.ts");
  let dir: string;

  // The script logs under $HOME, which must not be the real one.
  const env = () => ({ ...process.env, HOME: dir });

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "block-issue-close-keywords-")));
    writeFileSync(join(dir, "msg.txt"), "feat: x\n\nFixes #12\n");
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (command: string) =>
    execFileSync("bun", [script], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir }),
      encoding: "utf8",
      env: env(),
    });

  it("prints a deny decision with the reason", () => {
    const output = JSON.parse(run("git commit -F msg.txt")).hookSpecificOutput;
    expect(output.permissionDecision).toBe("deny");
    expect(output.permissionDecisionReason).toContain('"Fixes #12"');
  });

  it("logs under $HOME", () => {
    run("git commit -F msg.txt");
    const log = join(dir, ".claude", "logs", `${userInfo().username}-hook-block-issue-close-keywords.log`);
    expect(readFileSync(log, "utf8")).toContain("[deny]");
  });

  it("prints nothing for a clean message", () => {
    expect(run('git commit -m "feat: x"')).toBe("");
    expect(run("ls")).toBe("");
  });

  it.each([
    ["invalid JSON", "not json"],
    ["unexpected hook input", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" })],
  ])("exits non-zero with no decision for %s", (_, input) => {
    const result = spawnSync("bun", [script], { input, encoding: "utf8", env: env() });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });
});
