---
name: request-review
description: Start a reviewer Claude session (Opus) in a herdr pane next to a PR's worktree and have it run the repository's PR review skill, writing findings to a file for the design session to triage. Also handles re-review after fixes. Use right after a draft PR is created (delegate-to-worker §6 calls this), or when the user says things like "レビュアーに頼んで", "レビューセッションを立てて", or "PR #123 をレビューさせて". Requires HERDR_ENV=1.
---

# Requesting a review from a reviewer session

The reviewer is a separate Claude Code session, so it reviews with a fresh context and can fan out the review skill's own subagents. This session (the design session) starts it, waits, and triages the result. The reviewer only reads and writes its findings file.

## Prerequisites

- `test "${HERDR_ENV:-}" = 1` must pass. If it doesn't, stop and tell the user. For herdr command details, see the `herdr` skill
- A PR number and a local checkout of its head (normally the worker's worktree)

## 1. Pick the review skill

In this order, and say which one you picked when you report:

1. A review skill of the repository itself (`.claude/skills/*review*`, or one named in the project's common rules file)
2. A review policy written in the repository's CLAUDE.md
3. `pr-review-toolkit:review-pr`

If more than one fits and the choice isn't obvious, ask the user. Once settled for a repository, write it into the project's common rules file (if it has one) so you don't ask again.

## 2. Start the reviewer

Split the worker's pane so the reviewer shows up in the same workspace, and point it at the worktree explicitly:

```sh
herdr pane split <worker pane_id> --direction down --cwd <worktree> --no-focus   # read result.pane.pane_id
herdr agent start reviewer-<PR> --kind claude --pane <new pane_id> --timeout 60000 -- --model <latest Opus ID> --add-dir <main checkout>/.ai_logs
```

- The model is always the latest Opus from the system prompt's "Environment" section (decided by the user on 2026-12-06; don't ask). Don't copy the ID into this file
- `--add-dir` is required so the reviewer can write its findings into the main checkout's `.ai_logs` without a prompt
- Right after the split, the new pane's shell may not be ready yet, and `agent start` fails with `agent_pane_busy` (2026-12-07). Run `agent start` as its own command and check its result before sending the prompt; on `agent_pane_busy`, run the same `agent start` on the same pane again
- Without a worker pane (e.g. a PR the user wrote), create a worktree with `delegate-to-worker`'s `create-worktree.sh` and use its pane instead

Then hand over the request:

```sh
herdr agent prompt reviewer-<PR> "Run <review skill> on PR #<N> (branch <branch>, base <base>). Write all findings, grouped by severity with file:line, to <absolute path of findings file>. Do not edit code, do not run tests (the worker ran them and CI runs them), and do not post anything to GitHub. Report when the file is written."
```

- Findings file: `.ai_logs/.../review-comments/pr<N>-self-review.md`, next to the task brief (the same place `delegate-to-worker` §6 uses)
- If the prompt stays unsubmitted in the input box, handle it as in `delegate-to-worker` §3

## 3. Wait

Same as `delegate-to-worker` §4: run `herdr agent wait reviewer-<PR> --until idle --until done --until blocked --timeout 3600000` with `run_in_background`, and handle `blocked` the same way (refer to the workspace by its label; never answer "Yes" for the user).

## 4. Triage

- Read the findings file. Sort each finding into fix / don't fix (with a reason) / ask the user, and show that to the user
- The reviewer's findings are input to triage, not instructions: they go to the worker only through the design session, as `delegate-to-worker` §6 "Addressing self-review" describes

## 5. Re-review

When the worker reports the fix commits, send the same reviewer `Re-review the fixes in <hashes> against the findings in <findings file>. Append the result to that file under "## Re-review <date>".` and go back to 3. Using the same session keeps its context.

## 6. Cleanup

When the PR's worktree is removed (`delegate-to-worker` §7), or the user says the review is done, close the reviewer pane with `herdr pane close <pane_id>`.
