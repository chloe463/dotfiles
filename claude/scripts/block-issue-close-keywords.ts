#!/usr/bin/env bun

// PreToolUse hook: deny `git commit` and `gh pr create/edit` whose message or
// body contains an issue-closing keyword ("Fixes #12", "closes owner/repo#3").
// Closing issues is left to the user, except in repositories OWNER owns and
// for issues OWNER opened. runok only sees the command line, so this also
// reads the files and here-documents passed via -F/--body-file.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isValidBashData, runGuard } from "./lib/hook";
import { expandHome, parseGit, resolveCommands, splitCommands } from "./lib/shell";

// The GitHub account whose own repositories and issues may be closed by a
// commit or PR.
export const OWNER = "chloe463";

// GitHub's closing keywords followed by `#123` or `owner/repo#123`
// https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue
const CLOSING_REFERENCE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)/gi;

export interface ClosingReference {
  text: string;
  // `owner/name` when the reference names it, else the command's repository
  repo?: string;
  number: number;
}

export function findClosingReferences(text: string): ClosingReference[] {
  return [...text.matchAll(CLOSING_REFERENCE)].map((m) => ({
    text: m[0],
    ...(m[1] ? { repo: m[1] } : {}),
    number: Number(m[2]),
  }));
}

// What the guard asks GitHub. Each returns null when it can't tell (no gh,
// offline, not a GitHub repository, no such issue).
export interface GitHubLookup {
  // `owner/name` of the repository that gh resolves in `dir`
  repository(dir: string): string | null;
  issueAuthor(repo: string, number: number): string | null;
}

function ghOutput(args: string[], cwd?: string): string | null {
  try {
    const result = Bun.spawnSync(["gh", ...args], { cwd, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    return result.exitCode === 0 ? result.stdout.toString().trim() || null : null;
  } catch {
    // gh is not installed, or `cwd` doesn't exist
    return null;
  }
}

const ghLookup: GitHubLookup = {
  repository: (dir) => ghOutput(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], dir),
  issueAuthor: (repo, number) => ghOutput(["api", `repos/${repo}/issues/${number}`, "--jq", ".user.login"]),
};

const isOwner = (login: string) => login.toLowerCase() === OWNER.toLowerCase();

// Why `ref` may not close its issue, or null when it may: the repository
// belongs to OWNER, or OWNER opened the issue. When GitHub can't be asked,
// it may not.
export function closingBlockedBecause(
  ref: ClosingReference,
  repository: () => string | null,
  lookup: GitHubLookup,
): string | null {
  const repo = ref.repo ?? repository();
  if (!repo) return "the repository it refers to could not be determined";
  if (isOwner(repo.split("/")[0])) return null;
  const author = lookup.issueAuthor(repo, ref.number);
  if (author === null) return `the author of ${repo}#${ref.number} could not be looked up`;
  if (isOwner(author)) return null;
  return `${repo}#${ref.number} was opened by ${author}, in a repository ${OWNER} doesn't own`;
}

type SourceKind = "text" | "file";

export interface MessageSource {
  kind: SourceKind;
  // Message text, or a file path ("-" for stdin)
  value: string;
}

interface MessageFlags {
  short: Record<string, SourceKind>;
  long: Record<string, SourceKind>;
}

const GIT_COMMIT_FLAGS: MessageFlags = {
  short: { m: "text", F: "file" },
  long: { "--message": "text", "--file": "file" },
};
const GH_PR_CREATE_FLAGS: MessageFlags = {
  short: { b: "text", F: "file" },
  long: { "--body": "text", "--body-file": "file" },
};

// Collects message flag values from `args`, handling `--flag value`,
// `--flag=value`, `-m value`, fused `-mvalue` and combined `-am value`.
export function messageSources(args: string[], flags: MessageFlags): MessageSource[] {
  const sources: MessageSource[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const kind = flags.long[name];
      if (!kind) continue;
      const value = eq === -1 ? args[++i] : arg.slice(eq + 1);
      if (value !== undefined) sources.push({ kind, value });
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const kind = flags.short[arg[j]];
        if (!kind) continue;
        const value = j + 1 < arg.length ? arg.slice(j + 1) : args[++i];
        if (value !== undefined) sources.push({ kind, value });
        break;
      }
    }
  }
  return sources;
}

interface MessageCommand {
  label: string;
  dir: string;
  // The repository given with gh's -R/--repo
  repo?: string;
  sources: MessageSource[];
}

// gh's -R/--repo, which `gh pr create` also accepts after the subcommand
function repoFlag(args: string[]): string | undefined {
  let repo: string | undefined;
  for (let j = 0; j < args.length && args[j] !== "--"; j++) {
    if (args[j] === "-R" || args[j] === "--repo") repo = args[++j];
    else if (args[j].startsWith("--repo=")) repo = args[j].slice("--repo=".length);
  }
  return repo;
}

// Recognizes `git commit` and `gh pr create/edit` and returns their message sources
export function parseMessageCommand(words: string[], cwd: string): MessageCommand | null {
  const git = parseGit(words, cwd);
  if (git) {
    if (git.args[0] !== "commit") return null;
    return { label: "commit message", dir: git.dir, sources: messageSources(git.args.slice(1), GIT_COMMIT_FLAGS) };
  }

  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  if (words[i] !== "gh") return null;
  i++;
  // gh's only global flag that takes a value
  const ghArgs = i;
  while (words[i] === "-R" || words[i] === "--repo" || words[i]?.startsWith("--repo=")) {
    i += words[i].startsWith("--repo=") ? 1 : 2;
  }
  if (words[i] !== "pr" || !["create", "new", "edit"].includes(words[i + 1])) return null;
  const repo = repoFlag(words.slice(ghArgs));
  return {
    label: "pull request body",
    dir: cwd,
    ...(repo ? { repo } : {}),
    sources: messageSources(words.slice(i + 2), GH_PR_CREATE_FLAGS),
  };
}

// Reads a message file. A missing file makes git/gh fail on their own, so it
// counts as empty; any other error propagates and the tool call is asked.
function readMessageFile(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

// Returns a deny reason if a commit message or PR body in `command` contains
// an issue-closing reference that may not close its issue, else null.
export function findClosingCommand(
  command: string,
  cwd: string,
  readFile: (path: string) => string = readMessageFile,
  lookup: GitHubLookup = ghLookup,
): string | null {
  // stdin ("-") may be fed by a here-document on another command of the
  // pipeline, so every here-document in the input counts as stdin
  const stdin = splitCommands(command).flatMap((c) => c.heredocs);

  for (const { words, cwd: dir } of resolveCommands(command, cwd)) {
    const target = parseMessageCommand(words, dir);
    if (!target) continue;
    // Looked up once per command, and only if a reference needs it
    let resolved: string | null | undefined = target.repo;
    const repository = () => (resolved === undefined ? (resolved = lookup.repository(target.dir)) : resolved);

    for (const source of target.sources) {
      const texts =
        source.kind === "text"
          ? [source.value]
          : source.value === "-"
            ? stdin
            : [readFile(resolve(target.dir, expandHome(source.value)))];
      for (const text of texts) {
        for (const ref of findClosingReferences(text)) {
          const blocked = closingBlockedBecause(ref, repository, lookup);
          if (blocked) {
            return `The ${target.label} contains "${ref.text}", which closes the issue when merged. Closing keywords are allowed only in repositories ${OWNER} owns or for issues ${OWNER} opened, and ${blocked}. Closing this issue is left to the user: mention it without a closing keyword (e.g. "Refs #123") instead.`;
          }
        }
      }
    }
  }
  return null;
}

if (import.meta.main) {
  await runGuard(
    "block-issue-close-keywords",
    isValidBashData,
    ({ tool_input: { command }, cwd }) =>
      // Cheap pre-filter: this hook runs on every Bash call
      /\b(?:commit|pr)\b/.test(command) ? findClosingCommand(command, cwd) : null,
    (data) => data.tool_input.command,
  );
}
