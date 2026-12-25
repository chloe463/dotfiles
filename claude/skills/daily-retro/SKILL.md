---
name: daily-retro
description: Run the end-of-day retrospective for a project tracked in .ai_logs. Tally PR/task status, record working time (in the `ai-board` database), capture learnings and rework, propose improvements (team-shared ones as a PR via the project's retrospective skill if it has one; personal ones as skills, shared rules, or memory), and list what to do next. Use when the user says things like "今日の振り返り", "本日の作業を終了します", or "振り返りを行いたい".
---

# Daily retrospective

Close out the day as the design session. Working time goes into the `ai-board` database (`ai-board log add`); learnings and TODOs go into the project's plan, whose path is `plan_path` in `ai-board project show <slug>`. If the conversation doesn't say which project, see "Project layout" in the `ai-logs-workflow` skill.

A project that isn't in the database yet: first propose the moving steps in that skill's "Project layout". If the user declines, or the project keeps the old layout, record the day in the plan's actuals log as before (step 3). Projects started before that layout keep their old files: the plan `.ai_logs/YYYY/MM/..._project-plan.md`, plus a daily index `.ai_logs/YYYY/MM/YYYYMMDD_<project>.md` that gets the day's entry in step 3.

Existing plans may use Japanese section titles (e.g. 「実績の記録」 for the actuals log, 「<日付> に分かったこと (後続のタスクへの注意)」 for the learnings section). When a title already exists, match it.

## 1. Gather the state (before asking the user)

- Open PRs and progress: `ai-board`. The latest working-time entries: `ai-board project show <slug>`. PRs merged that day: `gh pr view <number> --json number,state,reviewDecision,headRefOid`
- How the latest learnings section of the plan is written
- Running worktrees and workers (waiting? OK to clean up?)
- What was planned but not done (and why)

## 2. Show the user and ask

Present all of the following in a single message:

1. A table of **what was done today** (PR numbers and states, decisions made, what was not done)
2. **Ask for the working time** (it goes into the database; never guess)
3. **Learnings and rework**: for rework, write down the root cause (e.g. treated the table in the task brief as exhaustive). Also write down what went well and what improved thanks to the user's suggestions
4. **Improvement proposals**, split in two
   - Personal (apply right after approval): personal skills (`~/.claude/skills/`), the project's common rules (e.g. `.ai_logs/.../tools/worker-common-rules.md`), memory
   - Team-shared (goes into a PR): the project's `.claude/rules`, CLAUDE.md, project skills. When creating these, follow the procedure of the project's `retrospective` skill (if it has one) and open a PR from a separate branch. For things whose mechanism isn't settled yet, proposing to postpone is fine
   - Don't over-generalize a one-off event. Check for overlap with existing rules, skills and memory first
5. Put what you want confirmed (the time, which proposals to apply, what to postpone) at the end as a numbered list

## 3. Apply what was approved

- Record the day's time: `ai-board log add <slug> --date <date> --minutes <minutes> --summary "<what was done>"`. If the project has an estimate, end the summary with the portion of it consumed (e.g. `(見積もり 0.5 人日分)`). At the end of a week, add the weekly total and an outlook to the plan's learnings section; sum the minutes from `work_logs` in `ai-board project show <slug> --json`
- Leave actuals logs already in a plan as they are. For a project not in the database (the user declined moving it, or it keeps the old layout), add one row to the plan's actuals log instead: date, what was done, the portion of the estimate consumed, time and person-days
- Add a section "Learnings from <date> (notes for follow-up tasks)" to the plan, above the previous day's section. Besides the learnings, list the rules added that day and the next steps there
- Old layout only: also write those key points (actuals, rules added, next steps) into the day's entry in the index
- **For anything postponed, write it as a TODO in the plan (or a design file the plan links) so it isn't forgotten**
- Update the common rules, skills and memory. Don't let memory duplicate what the rules or the repository already say (if it does, give the user a list of files to delete; the user does the deleting)

## 4. Wrap up

- If every task of the project is done or dropped, propose `ai-board project end <slug>` and run it after the user agrees. A task whose PRs are all merged counts as done on the board even if its stored status is still `wip` or `todo`, so check `ai-board task list <slug>` first and bring leftover statuses up to date
- Briefly list the files that were updated and what to do next (the first task of the next day)
- If any worker or worktree is left waiting, add the reason to keep it (e.g. it will be used for review fixes)
- Personal skills tracked in dotfiles are symlinks into that repository, so the skill edits from step 3 are uncommitted changes there. List those files so they get committed on a branch
