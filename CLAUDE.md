# Codepresso Plugin — Development Guide

## Overview

Codepresso is a **team workflow plugin** for Claude Code, Codex, and OMP that provides Notion task sync, sprint workflow automation, git operation tracking on PRs, daily Google Chat bookends, optional deployment integration, and personal LLM Wiki workflows. Claude hooks and the OMP runtime extension are separate entry points over shared config.

**Version:** 0.2.28
**Runtime:** Node.js >= 20; OMP extension uses the host Bun runtime
**Dependencies:** `@modelcontextprotocol/sdk`

---

## Architecture

```
codepresso-plugin/
├── hooks/hooks.json               # 3 hook declarations (SessionStart, PreToolUse, PostToolUse:Bash)
├── scripts/
│   ├── lib/                        # Shared libraries
│   │   ├── stdin.mjs              # Timeout-protected stdin reader
│   │   ├── config.mjs             # Two-level config loader (global + per-project merge)
│   │   ├── git-utils.mjs          # Branch/PR detection via `gh` CLI
│   │   ├── git-root.mjs           # Resolve git root for monorepo/submodule support
│   │   ├── logger.mjs             # Debug logger (writes to ~/.codepresso/logs/)
│   │   ├── notion-tasks.mjs       # Notion task fetcher with unique ID extraction
│   │   ├── sprint-context.mjs     # Sprint > Epic > Task hierarchy fetcher
│   │   ├── status-transitions.mjs # Task/Epic status transitions with Notion API
│   │   ├── gws.mjs                # Google Chat / gws CLI helpers
│   │   ├── inbox-state.mjs        # Seen-ID dedup, candidate JSONL, schema cache, gating + formatter helpers
│   │   ├── aidlc-detect.mjs       # Repo structure/stack/host/ticket detector (pure, tested)
│   │   ├── aidlc-scan.mjs         # 16-item scorecard detectors + secret scan + score (pure, tested)
│   │   ├── aidlc-template.mjs     # Template substitution + non-destructive file write (pure, tested)
│   │   ├── aws-session.mjs        # AWS MFA session: paths/expiry/cache/parse/redact/detection (pure, tested)
│   │   ├── aws-ini.mjs            # Safe ~/.aws INI section rename/upsert (pure, tested)
│   │   ├── aws-cred-install.mjs   # Copies credential_process entry to ~/.codepresso/bin + repoints stale ~/.aws/config (tested)
│   │   ├── candidate-session.mjs  # KST parsing, session end-cause verdicts, log classification, Google Chat report (pure, tested)
│   │   ├── pr-review.mjs          # PR follow-up review: eligibility, work hours, state, scheduler builders (pure, tested)
│   │   └── candidate-submissions.mjs # Identity checks, opt content-schema name, time-window filter, submission chat reports (pure, tested)
│   ├── aidlc-cli.mjs              # CLI: detect/scan/score/plan/apply-static (JSON output)
│   ├── aws-cli.mjs                # CLI: status/detect-mfa/refresh/setup (JSON output)
│   ├── aws-cred-process.mjs       # credential_process entry: emits cached MFA session or exits 1
│   ├── candidate-session-cli.mjs  # CLI: investigate a live candidate's session (RDS Data API + CloudWatch, JSON or chat output)
│   ├── candidate-submissions-cli.mjs # CLI: final/history/code — a live candidate's submissions, runs, auto-saves (RDS Data API + SSM + S3)
│   ├── session-start.mjs          # SessionStart hook: detect branch/PR, fetch Notion tasks, daily greeting
│   ├── daily-chat-greeting.mjs    # Detached: weekday morning Google Chat greeting
│   ├── daily-chat-summary.mjs     # Evening summary script (manual or scheduled)
│   ├── pre-tool-notion-inject.mjs # PreToolUse hook: task picker + PR title enforcement (opt-in notion.taskWorkflow) + wiki notice
│   ├── post-tool-git-watcher.mjs  # PostToolUse:Bash hook: PR commit comment + merge transition (opt-in notion.taskWorkflow)
│   ├── handle-merge-transition.mjs # Detached: PR merge → task complete → epic cascade
│   ├── pr-review-cli.mjs          # CLI: poll/context/file/post/tick/install-schedule/uninstall-schedule/status
│   └── inbox-cli.mjs              # CLI dispatcher invoked by the scan-inbox skill (prep/redact/stage/complete/schema-cache)
├── skills/
│   ├── setup/SKILL.md             # Interactive setup wizard
│   ├── status/SKILL.md            # Plugin status and diagnostics
│   ├── notion-sync/SKILL.md       # Notion task query/update
│   ├── deploy/SKILL.md            # Deploy trigger (optional)
│   ├── sprint-dashboard/SKILL.md  # Sprint progress dashboard
│   ├── sprint-retro/SKILL.md      # Sprint retrospective report
│   ├── generate-epic/SKILL.md     # Epic PRD document generation
│   ├── daily-chat/SKILL.md        # Morning Google Chat greeting (manual trigger)
│   ├── daily-summary/SKILL.md     # Evening Google Chat summary (manual or 18:00 cron trigger)
│   ├── scan-inbox/SKILL.md        # Inbox triage routine (Gmail + Chat → Notion tasks with due dates)
│   ├── aidlc-init/SKILL.md        # AIDLC scaffolder full pipeline (detect → scan → interview → preview → apply → re-score)
│   ├── aidlc-doctor/SKILL.md      # AIDLC diagnose-only (score + gap report, no writes)
│   ├── aws-login/SKILL.md         # Refresh short-lived AWS MFA session (credential_process bridge)
│   ├── candidate-session/SKILL.md # Why did a live candidate's assessment end when it did? (read-only DB + logs → chat report)
│   ├── pr-review/SKILL.md         # Follow-up review of fix commits → verified, plain-Korean review comment
│   └── candidate-submissions/SKILL.md # What did a live candidate submit, run and auto-save? (read-only DB + S3 → chat report / code file)
├── tests/lib/                     # Unit tests (node:test + node:assert)
├── mcp/
│   └── notion-server.mjs          # MCP server exposing Notion API tools
├── rules/korean-output.md         # Team Korean writing rules; injected by SessionStart every session
├── templates/workflows/           # GitHub Actions templates (ECS, CodePipeline)
├── omp/
│   ├── llm-wiki-capture.ts         # OMP session_stop: evidence-filtered work history + git sync
│   └── pr-review-tools.ts          # Sandboxed tools for the headless OMP PR reviewer (loaded only by `tick`)
├── .claude-plugin/plugin.json      # Claude plugin manifest
├── .codex-plugin/plugin.json       # Codex plugin manifest
├── .mcp.json                       # MCP server declaration
└── package.json                    # omp.extensions declares the OMP runtime entry
```

### Data Flow

```
Session Start → SessionStart hook → resolve gitRoot → detect branch → find PR → fetch Notion tasks → (Mon-Fri + first-of-day) spawn daily-chat-greeting → cache state
First Tool → PreToolUse hook → [notion.taskWorkflow.enabled only] inject task picker (AskUserQuestion) → user selects task → save to file
Git Commit → PostToolUse:Bash hook → if PR exists: detached `gh pr comment` with commit info
PR Merge → PostToolUse:Bash hook → [notion.taskWorkflow.enabled only] detect `gh pr merge` → spawn handle-merge-transition.mjs
Weekday 18:03 (session cron) → `/codepresso:daily-summary` → daily-chat-summary.mjs → claude -p summary → gws send
Inbox scan      → /codepresso:scan-inbox OR morning session-start instruction
                → claude_ai_Gmail + gws fetchChatUnread → filter by seen-IDs
                → classify in-conversation → inbox-cli stage → AskUserQuestion (paginated)
                → per-task due date → claude_ai_Notion create-pages → inbox-cli complete
```

---

## Key Design Decisions

### 1. Silent Hook Pattern
All hooks return `{ continue: true }`. SessionStart emits short `additionalContext` strings: the always-on team Korean writing rules (`rules/korean-output.md`, ~300 tokens) plus on-demand items (PR detection; Notion task list and sprint info only when `notion.taskWorkflow.enabled`). PreToolUse can block on `gh pr create` to enforce Notion link discipline, but only when the opt-in task workflow is enabled (see Decision 4).

### 2. Two-Level Config Merge
`defaults ← ~/.codepresso/config.json ← .codepresso.json`. Merge is **shallow per-section**: project values override global values within each top-level key but don't replace entire sections. See `scripts/lib/config.mjs:mergeSections()`.

### 3. OMC Coexistence
- State files: all prefixed `codepresso-*` in `.codepresso/state/`
- Config: separate path `~/.codepresso/config.json` (not `~/.claude/`)
- Skills: all use `codepresso:` prefix

### 4. Notion–GitHub Auto-Linking via PR Title (opt-in)
**Gated by `notion.taskWorkflow.enabled` (default `false` since 2026-11-23, when the team moved task tracking to GitHub issues/PRs/design docs).** When it is off, the PreToolUse hook injects no task picker and never blocks `gh pr create` (even if a stale `codepresso-selected-task.json` exists), and `gh pr merge` triggers no Notion transition (guarded in both `post-tool-git-watcher.mjs` and `handle-merge-transition.mjs`). SessionStart still fetches Notion tasks for read-only features (daily greeting) but does not show them to the model. The rest of this section describes the enabled behaviour.

The PreToolUse hook extracts Notion's `unique_id` property (e.g., `TSK-9945`) from task pages and enforces a `[UNIQUE-ID] description` PR title format. When `gh pr create` is detected without the Notion ID prefix, the hook **blocks** the command and instructs Claude to re-run with the correct format. This enables Notion's GitHub integration to automatically link PRs to tasks.

**No-task enforcement:** When `gh pr create` runs without a selected task, the hook blocks and emits a pick-or-create `AskUserQuestion` flow (top 3 active tasks + "Create new from PR title"). Picking an existing task transitions it to 진행 중; picking "Create new" calls `notion_create_page`. The selected/created task is written to `codepresso-selected-task.json` and `gh pr create` is retried with the `[UNIQUE-ID]` prefix. Falls through silently when Notion is unconfigured.

### 5. Monorepo / Submodule Support
The plugin resolves `gitRoot` via `git rev-parse --show-toplevel` at session start and passes it to all git/gh operations. When the top-level repo is on a main branch (no PR), the session-start hook enumerates submodules and checks each for non-main branches with open PRs. The first match becomes the session's primary PR context. The `activeSubmodule` field in session state tracks which submodule was selected.

### 6. Daily Google Chat Bookends (Mon–Fri)

The plugin sends two Google Chat messages per workday to the configured space, both as the authenticated user (not a bot) via the `gws` CLI.

**Morning greeting (`daily-chat-greeting.mjs`)** — first weekday session of the day:
- Triggered by `session-start.mjs` when `isWeekday() && isFirstSessionOfDay() && notionTasks`
- Daily detection: `~/.codepresso/daily-greeting.json` (`{ lastDate: "YYYY-MM-DD" }`)
- Content: today's calendar meetings (`📅 오늘 일정`, shown right under the date header), in-progress Notion tasks, my open PRs, PRs awaiting my review, plus a Claude-generated (Haiku) motivational one-liner

**Evening summary (`daily-chat-summary.mjs`)** — Mon–Fri at 18:03:
- Scheduled by a session cron (`3 18 * * 1-5`) that fires `/codepresso:daily-summary`
- Gathers: today's commits, today's merged/closed PRs, still-in-progress Notion tasks, tomorrow's calendar meetings (`📅 내일 일정`, appended at the end)
- Summarizes via `claude -p --model haiku` (deterministic fallback if `claude` is missing). Calendar data is **not** fed to the summary prompt — it is a deterministic appended block.

**Calendar source**: both bookends read the user's **primary** Google Calendar via `gws calendar +agenda` (read-only) through `scripts/lib/calendar.mjs`. Only *timed* events on the primary calendar are shown — all-day events (휴가/OOO, on-call, holidays) and other calendars (room bookings) are filtered out by `filterMyTimedEvents` (rule: `start` contains `T` **and** `calendar === primary summary`). Controlled by `googleChat.calendar.{enabled,calendarId,maxEvents}`. `calendarId` (when set) must be the calendar's **summary/email**, not an opaque group id, because events are matched by their `calendar` summary field. Primary is auto-detected via `gws calendar calendarList list` when `calendarId` is null. Failure-safe: any `gws` error → section omitted, message still sends.

**Config requirements**: `googleChat.enabled: true`, `googleChat.spaceId` set, `gws` authenticated.

### 7. Sprint Workflow — Forward-Only Relations
The plugin uses Notion's forward relations exclusively (Sprint→Epic via `개발팀 에픽`, Epic→Task via `관계형 그룹`). The `PROPERTY_TYPES` constant in `sprint-context.mjs` centralizes all property names and types. **Critical:** Sprint and Epic DBs use `select` type for 상태, while Task DB uses `status` type — these require different Notion API shapes for updates.

### 12. Inbox Task Tracker — Claude-Driven Routine

Tasks arriving via Gmail or Google Chat are surfaced by a markdown skill (`skills/scan-inbox/SKILL.md`) that Claude follows in-conversation. Deterministic state ops (seen-ID dedup, candidate persistence, schema cache, redaction) are isolated in `scripts/lib/inbox-state.mjs` and exposed via `scripts/inbox-cli.mjs` — the skill calls the CLI for any state mutation. Source fetching uses the official `mcp__claude_ai_Gmail` connector for email and `gws` CLI for Chat. Notion writes use the official `mcp__claude_ai_Notion` connector. The morning trigger is a single `additionalContext` line injected by `session-start.mjs` on the first weekday session of the day (gated by `~/.codepresso/inbox-last-run.json`). Reminders for due-today + overdue tasks are appended to the existing `daily-chat-greeting.mjs` Chat message via `formatReminderSections`. The entire feature ships behind `inbox.enabled: false` until the setup wizard flips it.

### 13. AWS MFA Session Helper (`aws-login`)

When MFA enforcement is active on AWS IAM, every AWS channel (raw `aws` CLI, AWS MCPs) needs a short-lived STS session token. A `credential_process` entry in `~/.aws/config [default]` serves a cached session file (`~/.codepresso/aws-session.json`), so all AWS tooling picks up the session automatically without per-tool changes.

**Setup (one-time, `aws-cli setup`):** backs up `~/.aws/credentials` and `~/.aws/config`, relocates the `[default]` long-term key to `[codepresso-source]`, copies `aws-cred-process.mjs` and its imports to `~/.codepresso/bin/`, writes `credential_process = node "~/.codepresso/bin/aws-cred-process.mjs"` (absolute path) into `[default]`, auto-detects the virtual TOTP MFA serial via `aws iam list-mfa-devices --profile codepresso-source`, and flips `aws.enabled` in `~/.codepresso/config.json`.

**Stable entry path:** plugin updates install into a new versioned cache dir and delete the old one, so `credential_process` must never point into the plugin cache. `repairCredProcess()` (run by the SessionStart hook and `aws-cli status` when `aws.enabled`) refreshes the `~/.codepresso/bin` copy and repoints a `[default]` `credential_process` that still references some other `aws-cred-process.mjs` path (backup: `~/.aws/config.codepresso-repair.bak`, so setup's pre-codepresso `.codepresso.bak` stays intact). Foreign `credential_process` values are left alone.

**Reactive trigger:** the **PostToolUse:Bash hook** (`scripts/post-tool-git-watcher.mjs`) wakes the `aws-login` skill without the user remembering to do so: when the bash command matches `/aws /` and output matches `MFA_SIGNATURES`, it injects an `additionalContext` prompt before the PR/session gate.

**Session lifecycle:** 4-hour TTL (`sessionTtlSeconds: 14400`), 60-second expiry skew in `isSessionValid`. Cache written atomically with `chmod 600`. Secret values never appear on stdout; the `redact()` helper masks them in logs.

**`aws.enabled` gate:** all MFA detection is skipped when `aws.enabled` is false (default), so teams not using MFA are unaffected.

### 14. Candidate Session Investigation (`candidate-session`)

Handles the recurring live inbound "응시자 시험이 N분 만에 끝났다". `scripts/candidate-session-cli.mjs investigate --email <e> [--assessment <id>] [--format chat]`:

- **DB:** RDS Data API (`aws rds-data execute-statement`) on the Seoul live cluster `codepresso-global` (Data API enabled in `monorepo/infra/opt/main.tf`), as `readonly_viewer` via the `opt/rds-readonly-viewer` secret. One fixed, parameterized SELECT over `main.user` ↔ `user_map_custom_assessment` ↔ `custom_assessment`. No bastion tunnel or Postgres client.
- **Logs:** `filter-log-events` on `/aws/ecs/main-backend-opt` from `started_at − 15m` to `ended_at + 5m`. Matches the user UUID (MDC) plus numeric-id lines, because Quartz worker lines carry an empty MDC uid.
- **Verdict** (`analyzeSession`, 60s tolerance): effective deadline = min(`started_at` + `duration` + extensions, window close). `WINDOW_CLOSE` / `TIME_LIMIT` / `EARLY_SUBMIT` / `ENDED_AFTER_DEADLINE` / `NOT_COMPLETED`. The completion line's thread tells who submitted: `http-nio-*` = browser, `schedulerFactoryBean_Worker-*` = Quartz job.
- **Timezone:** backend/main stores KST `timestamp without time zone`; `parseKst` converts to epoch ms.
- **Limits:** `readonly_viewer` has no SELECT on `user_map_custom_assessment_history`, user-action, or extension-log tables. Live opt only.

### 15. Candidate Submissions (`candidate-submissions`)

Handles the live inbound "응시자 X의 제출 내역 / 최종 제출 여부 / 초기화 전 백업본". `scripts/candidate-submissions-cli.mjs final|history|code`, candidate given by any of `--email` / `--user-id` / `--uuid` (all given identifiers must resolve to one user, else `IDENTITY_MISMATCH`):

- **DB:** same RDS Data API connection as `candidate-session` (`readonly_viewer`). Sources: `test_template_submission` (제출; grading status and scores are left out on purpose), `submission_code_history` (실행 — written on RUN only, despite the name), `coderun_history_partitioned` (`payload` JSON `input` = code), `saved_user_code` (auto-save, one row per task, overwritten). SELECT on the last three was granted to `readonly_viewer` on 2026-12-04.
- **Content schema:** task ↔ `task_map_test_template` lives in `cp_codepresso_<db-version>` on opt (backend/main `HibernateConfig` rewrites `cp_codepresso` at runtime). The version is read from SSM `/online-platform-global/properties_opt/db-version` on every run — usually the newest dated schema, but not always. The value is regex-checked before it is spliced into SQL; `--schema` overrides it.
- **S3:** `codepresso-global-user-multi-file/opt/custom_assessment/{assessmentId}/{uuid}/{taskId}/{run_code|save|submit_answer}/`. CODE writes `submit_answer/main.*`; MULTI_FILE_CODE writes the whole tree to all three; EMBED labs incl. opencode write `run_code/` (workspace at start) and `submit_answer/` (workspace at submit). Labs also have `opt/backup/{uuid}/{assessmentId}/{taskId}/{taskId}/`, the workspace the file-server backs up about every 5 minutes (folder `backup`); its siblings `.opencode-data/` and `.ide-state/` are never read. Only the current files are listed (`list-objects-v2`, `summarizeS3`): support asked for the present state, not the version history, although the bucket is versioned. Downloaded paths are checked for `..`/absolute segments, folder-marker keys are skipped, and each download goes to a new timestamped folder (an explicit `--out` must be empty) so deleted files never linger from an earlier run.
- **Code privacy:** `code` checks the row belongs to the user, writes it to a file (mode 600, default under the OS temp dir) and prints only path, line count and sha256. Line counts use `array_length(string_to_array(code, E'\n'), 1)`, the same formula support staff use in ad-hoc SQL.

### 16. Automatic PR Follow-up Review (`pr-review`)

Reviews fix commits on PRs I review. Trigger (all must hold, `evaluatePr` in `lib/pr-review.mjs`): PR open and not draft, not mine, I am a requested reviewer (directly or through a team I am on) or already reviewed, I have a conversation comment or a submitted review with a body or inline comments (an approval with neither does not count, but new commits are still counted from my latest review, approvals included), commits exist after that activity, the head SHA was not reviewed yet (state file **or** the hidden `<!-- codepresso:pr-review sha=… -->` marker, so two machines don't double-post), the head was pushed more than `settleMinutes` ago (push time from the repository activity API; commit time when that is unavailable) and after `activeSince`.

- **New commits:** anchored on my latest review → commits after its `commit.oid`; anchored on a conversation comment, or the reviewed commit was force-pushed away → commits after the branch head as of the last push before that activity (`GET repos/{head repo}/activity?ref=refs/heads/<branch>`), falling back to a later `committedDate` when the push history is unavailable. `committedDate` alone misses a commit made before my comment and pushed after it. The activity call is made only for PRs about to be reviewed or whose "no new commits" rests on commit time.
- **Search:** `review-requested:@me` **and** `reviewed-by:@me` (GitHub drops the review request once I review, so the first query alone misses every follow-up).
- **Timing:** an OS scheduler (Windows Task Scheduler registered from XML — `schtasks /SC` cannot turn off "start only on AC power", so laptops on battery would never tick — via a hidden-window `.vbs`, or crontab) runs `~/.codepresso/bin/pr-review-tick.mjs tick` every `intervalMinutes`. `tick` exits outside `workHours`, holds a lock (`~/.codepresso/pr-review.lock`, created with `wx`; stale after `maxPerRun × reviewTimeoutMinutes + 5` min), stops each headless review after `reviewTimeoutMinutes` (default 10, chosen at setup) by killing its whole process tree (`taskkill /T` on Windows, the process group elsewhere), reviews at most `maxPerRun` PRs, and retries a failed head SHA up to `maxAttempts` (`context` passes `ignoreAttempts`, so the attempt `tick` just counted is not held against itself). Polling is plain `gh api graphql` (2 calls/tick, plus one team-membership lookup only when some PR requests a team); Claude only starts when a PR qualifies. `install-schedule` picks `claude.exe`, then `claude.cmd` on Windows — npm's extensionless `claude` sh script cannot be spawned. With `--agent claude` it first runs one tiny `claude -p` with the scheduled run's flags (`buildAuthCheckArgs`) and installs nothing when that fails (exit 5): a stale `ANTHROPIC_API_KEY` in the user environment is used before the claude.ai login, and every tick would fail with `Invalid API key` and give up after `maxAttempts`. The setup skill then asks the user to replace or remove the key.
- **Stable entry:** like `aws-cred-process`, the scheduler must not point into the versioned plugin cache. The shim finds the current install in `~/.claude/plugins/installed_plugins.json` on every tick and falls back to the path known at install time.
- **Release approval:** with `prReview.releaseApprove: true`, a PR whose head/base match `RELEASE_BRANCHES` (stage-like `stage`/`release`/`release/*` → production-like `main`/`master`/`opt`/`prod`/`production`; teams name them differently, so there is no per-branch setting) is decided by `evaluatePr` before the comment/new-commit gates: `action: 'approve'` when I (or my team) am requested and my approval is not already on the head (`approvedAt`); otherwise skipped. It never gets a follow-up review. `tick` posts `APPROVE` with `commit_id` = head directly (`approveReleasePr`, no headless run, not counted in `maxPerRun`); a failure is only logged and retried next tick. `followUpReview: false` turns off follow-up reviews so the scheduler only approves; `install-schedule` then skips the claude auth check.
- **Review:** `tick` runs `claude -p "/codepresso:pr-review <url> --auto --cli \"<cli path>\""` from this PR's work dir `~/.codepresso/pr-review/work/<owner>_<repo>_<n>/` (`prWorkSubdir`) with `--allowedTools` limited to `Bash(node "<cli path>" *)` (exact path, forward slashes — a loose `node *pr-review-cli.mjs*` also matches `node -e "<code>" pr-review-cli.mjs`), Read/Edit under that PR dir only (Grep/Glob work there as the cwd; nothing else on disk, so planted text cannot read `~/.aws`, the gh token, or another PR's diff — a private repo the PR author may not see, which would bypass `guardFileRepo`), Agent (and Workflow in `workflow` mode). `--allowedTools` only adds to the allow rules in settings files, so the run also passes `--setting-sources ""` (no user/project/local settings — a user rule like `Bash(python:*)` would otherwise apply, and a `.claude/settings.local.json` planted under the writable cwd would widen the next run), `--strict-mcp-config`, and `--plugin-dir <plugin root>` (without user settings the installed plugin is not enabled). The shim writes a failed load to the day's log, since the scheduler shows no console. `mode: simple` = one review pass + one fresh verification Agent; `mode: workflow` = multi-agent Workflow, chosen at setup. Posting is a `COMMENT` review via `POST pulls/{n}/reviews` with `commit_id` = the reviewed SHA — never request changes. `post --approve` sends `APPROVE` instead, only when `prReview.approve` is `no-must-fix` (opt-in at setup, default `never`) and the body has no 🔴 anywhere and no `반영 안 됨`/`일부 반영` line (`approveProblem`); the CLI checks this itself because text in the PR can ask the model to approve. It checks the body only, so a review steered into leaving a finding out is not caught. Earlier nits are never checked for 반영, so an optional nit cannot block a later approval. `prReview.criteria` is each user's own review rules (free text from setup), passed through `context.json`: it sets what is 수정 필요 vs nit (💬, only when it asks for nits) and can make a code-comment/doc mismatch 수정 필요, but not the safety, "already resolved" or approval rules. (`gh pr review` would pin it to the head at post time, so a commit pushed during the review would look reviewed and be skipped.) `tick` sets `CODEPRESSO_PR_REVIEW_TARGET=<owner/repo#N>` for the headless run; the CLI then runs only `context`/`file`/`post` (`HEADLESS_CLI_COMMANDS` — the Bash rule would also allow `poll`, which lists other PRs, and `install-schedule`/`uninstall-schedule`), `context`/`post` accept only that PR, and `file` only its repo plus repos the PR author can read (public, or `collaborators/{author}/permission` ≥ read — GitHub answers that only when I have push access there, so anything unconfirmed is refused). When the target repo is public, `file` reads only public repos: everyone who can read the target reads the review, not only the PR author. `file` refuses a repo that is not `owner/repo` and a path with empty, `.` or `..` parts (`fileArgsProblem`): GitHub resolves `..` in the REST path, so `contents/../../../<org>/<repo>/contents/x` would read any repo I can see. `post` also requires the full 40-character SHA of a commit in the PR. `post` owns the branch-update request: it removes any copy in the body and adds one with `behind_by` at post time. `context` writes the **whole PR diff** (what gets reviewed — a fix that is fine alone can be wrong next to the rest of the PR) plus the diff since my last review (only to tell what is new and to check my earlier comments). That is a compare from my reviewed commit when it is still in the PR and no merge commit came after it; otherwise each new non-merge commit's own diff, so a merge of the target branch never shows up as new code (`planIncremental`). Lists use a plain page loop instead of `gh api --slurp`, which older gh versions lack. It also returns the PR description, the author's replies and other people's comments (conversation, review bodies, inline replies; bots left out), and related PRs/issues in the same repo (`relatedItems`: ones that cross-reference this PR, PRs whose base is this PR's branch, and `#N`/URLs named in the discussion — `collectRelated`; other repos are left out because the review is posted where their readers may not see them). Findings these already explain, settle, defer or handle in an open/merged follow-up are not posted. The description itself is also reviewed (mismatch with the code, not updated after fix commits, required template sections empty), always as 검토 필요. A count of resources/items in docs or the description that grows with the work (e.g. "관련 SSM 파라미터 3개") is never a number fix, even under `criteria`: the review asks, as 검토 필요, to mark it `유동적 (YYYY-MM-DD 기준 n개)`, with the date from `context.json`'s `today` (local date at `context` time — `localDate`, not UTC). Counts of what the PR did (tests added, files changed) stay ordinary findings.
- **OMP (`prReview.agent: "omp"`, `install-schedule --agent omp`):** OMP has no per-command allow rule like `Bash(node "<cli>" *)`, so the run gets no shell and no built-in file tools. `tick` writes the prompt (a step→tool mapping plus this skill, `buildOmpPrompt`) to `~/.codepresso/pr-review/prompts/` and runs `omp -p --no-session --trusted-extension omp/pr-review-tools.ts --tools pr_review_cli,pr_review_read,pr_review_search,pr_review_write,pr_review_verify --approval-mode yolo --no-skills --no-rules --no-context-files --no-lsp @<prompt>` (`buildOmpArgs`). `--trusted-extension` is an exact allowlist (no user/project extensions); context files are off because the reviewer can write under its cwd and a planted AGENTS.md would steer the next run. The extension's tools: `pr_review_cli` runs only `context`/`file`/`post` with `execFile` (no shell); `pr_review_read`/`pr_review_search` read files whose real path is under the target PR's dir (from `CODEPRESSO_PR_REVIEW_TARGET`); `pr_review_write` writes only `review.md` in an existing dir there; `pr_review_verify` is the fresh second pass — a separate `omp -p` with the verifier set (read/search, CLI `file` only), stopped with `taskkill /T` on Windows (a `.cmd` launch is cmd.exe → omp, and `child.kill()` would leave omp running). It is not an OMP `task` subagent: OMP builds a subagent's tools from its agent definition, not from the parent's `--tools`, so a subagent could get bash back. The verifier's brief file under `prompts/` is removed when it ends. `pr_review_search` refuses a pattern longer than 200 characters (`compileSearchPattern`); paths go through `resolveWorkFile`. A `tool_call` handler blocks any other tool. `workflow` mode is Claude-only; OMP runs `simple`. `--tools` (not `--no-tools`, which cannot be combined with `--trusted-extension`) still loads the user's OMP settings: MCP servers may start (inferred from the OMP docs, not observed) but their tools are blocked by the `tool_call` handler, and a memory backend the user turned on (`memory.backend`, off by default) may store parts of the review, private diffs included. `post` (both agents) refuses a `--body-file` outside the target PR's dir in headless runs, so planted text cannot post `~/.aws/credentials` or another PR's diff.
- **State:** `~/.codepresso/pr-review-state.json` (`reviewedSha`, per-SHA `attempts`, `lastFailure` — why the last attempt posted nothing, e.g. `gh pr diff` refusing a very large diff or a timeout, listed by `status` as `failing` with `gaveUp` once `maxAttempts` is reached — and `lastTickAt`; pruned after 30 days). Work files: `~/.codepresso/pr-review/work/<repo>_<n>/<sha>/`.

### AIDLC Scaffolder (`aidlc-init` / `aidlc-doctor`)

Scaffolds the 16-item AI-native repo template into any target path. Non-destructive (creates only missing items). Pipeline: detect → scan → interview → preview → apply → re-score.

- Skills: `skills/aidlc-init/SKILL.md` (full pipeline), `skills/aidlc-doctor/SKILL.md` (diagnose-only).
- CLI: `scripts/aidlc-cli.mjs` — `detect`/`scan`/`score`/`plan`/`apply-static` (JSON out).
- Libs (pure, tested): `scripts/lib/aidlc-detect.mjs`, `aidlc-scan.mjs` (16 detectors + secret scan + score), `aidlc-template.mjs` (substitution + non-destructive write).
- Templates: `templates/aidlc/**` (canonical static files).
- State: `<target>/.codepresso/state/aidlc-scorecard.json` (last scan).
- Content model: structural/policy files = canonical templates; AGENTS.md/CLAUDE.md/codesight = repo-aware authored. AGENTS.md is the single authoritative entry point; CLAUDE.md + other tool files are thin pointers.

### OMP LLM Wiki Auto-Capture

`package.json#omp.extensions` loads `omp/llm-wiki-capture.ts` only in OMP. The extension reads the
existing two-level `wiki` config, runs an ephemeral classifier at `session_stop`, and records only
completed or validated work. `wiki.autoCapture` is opt-in. `wiki.workHistoryPath` selects the ledger;
missing ledgers are created inside the vault. With `wiki.autoSync`, the extension fetches and
fast-forwards before writing, creates a path-limited commit, and pushes. Divergence fails closed.
The extension registers no status-line item and does not alter Claude hook behavior.

---

## Hook Contracts

### SessionStart (`scripts/session-start.mjs`)
- **Timeout:** 5s
- **Output:** `{ continue: true, additionalContext: string }` — always contains `rules/korean-output.md`; PR/Notion/sprint/inbox lines appended when applicable
- **Side effects:** Writes `.codepresso/state/codepresso-session.json` (gitRoot, activeSubmodule, branch, PR, Notion tasks with unique IDs, sprint context). Scans submodules for active PRs when top-level repo has none. Spawns detached `wiki-cli.mjs fetch` when `wiki.enabled` and `wiki.autoFetch !== false`.
- **Failure mode:** Silent

### PreToolUse (`scripts/pre-tool-notion-inject.mjs`)
- **Timeout:** 3s
- **Matcher:** `*` (all tools)
- **Output:** `{ continue: true/false, hookSpecificOutput?: { hookEventName, additionalContext } }`
- **Gate:** Behaviors 1–3 run only when `notion.taskWorkflow.enabled === true` (`isTaskWorkflowEnabled` in `lib/config.mjs`). Otherwise the hook returns `{ continue: true }` (plus Behavior 4 when pending).
- **Behavior 1 — Task Picker:** On first tool use, injects cached Notion tasks as `additionalContext` with instructions for Claude to present an interactive `AskUserQuestion` picker.
- **Behavior 2 — PR Title Enforcement:** On `gh pr create` Bash commands, reads the selected task. If a task with a `uniqueId` is selected and the PR title doesn't include it, **blocks** the command.
- **Behavior 3 — PR Link Enforcement (no-task case):** On `gh pr create` without a selected task, blocks with a pick-or-create `AskUserQuestion`. Falls through silently when Notion is unconfigured.
- **Behavior 4 — Wiki staleness notice:** Injects a one-time "vault is N commits behind" notice from `~/.codepresso/wiki-status.json`. Shown once per session (gated by `session.wikiNoticeShown`). Never auto-merges; user decides whether to pull.
- **Failure mode:** Silent

### PostToolUse:Bash (`scripts/post-tool-git-watcher.mjs`)
- **Timeout:** 3s
- **Matcher:** `Bash` only
- **Output:** `{ continue: true, additionalContext?: string }`
- **Side effects:** Spawns detached `gh pr comment` for git commits when a PR exists. Detects `gh pr merge` and spawns `handle-merge-transition.mjs` for Notion status transitions (only when `notion.taskWorkflow.enabled`).
- **Failure mode:** Silent

---

## State Files

All state lives in `.codepresso/state/` with `codepresso-` prefix:

| File | Format | Purpose |
|------|--------|---------|
| `codepresso-session.json` | JSON | Cached gitRoot, activeSubmodule, branch, PR number, session ID, Notion tasks (with uniqueId), `sprintContext`, `sprintDatabases` |
| `codepresso-selected-task.json` | JSON | Selected Notion task (`{ id, title, uniqueId, epicId, epicUniqueId }`) |
| `codepresso-merge-{N}.json` | JSON | Temporary payload for detached merge handler (auto-cleaned) |
| `codepresso-greeting-{ts}.json` | JSON | Temporary payload for daily greeting (auto-cleaned) |
| `codepresso-inbox-seen.json` | JSON | Dedup: source IDs already triaged. Pruned to 30 days on every write. |
| `codepresso-inbox-candidates.jsonl` | JSONL | Pending candidates between scan and approval. Survives across interrupted runs. |
| `codepresso-inbox-cache.json` | JSON | Cached Notion task-DB property names. 7-day TTL. |

**Daily greeting state** (separate location: `~/.codepresso/`):

| File | Format | Purpose |
|------|--------|---------|
| `daily-greeting.json` | JSON | Last greeting date (`{ lastDate: "YYYY-MM-DD" }`) |
| `inbox-last-run.json` | JSON | Last date the inbox scan instruction was injected (`{ lastDate: "YYYY-MM-DD" }`) |
| `wiki-status.json` | JSON | LLM Wiki fetch result (behind count, upstream, vaultPath). Written by detached `wiki-cli.mjs fetch`. |

---

## Configuration Schema

```jsonc
{
  "github": { "token": null },                    // Optional, falls back to `gh` CLI auth
  "notion": {
    "apiKey": null,                                // Notion Internal Integration Token (ntn_...)
    "defaultDatabaseId": null,                     // Default Notion DB for sync
    "userId": null,                                // Notion user ID (for filtering tasks by assignee)
    "displayName": null,                           // Display name (for auto-assigning created tasks)
    "assigneeProperty": "Assignee",                 // Name of the assignee property in the Notion DB
    "syncWindowDays": 14,                            // Query window in days (0 = no limit)
    "databases": {
      "sprint": null,                              // Sprint database ID
      "epic": null,                                // Epic database ID
      "task": null                                 // Task database ID
    },
    "sprintWorkflow": {
      "enabled": false,                            // Enable sprint automation (requires databases config)
      "autoTransition": true,                      // Auto-transition task to "진행 중" on selection
      "epicAutoComplete": true,                    // Auto-complete epic when all tasks done
      "prTitleFormat": "task"                      // PR title format: "task" → [TSK-XXX], "epic+task" → [GP-XXX][TSK-XXX]
    },
    "taskWorkflow": {
      "enabled": false                             // Opt-in: task picker, [TSK-XXX] PR title enforcement, merge auto-complete
    }
  },
  "deploy": {
    "enabled": false,                              // Deploy disabled by default
    "method": null,                                // "ecs" | "codepipeline" | "workflow" | "custom"
    "awsRegion": null,
    "ecsCluster": null,
    "ecsService": null,
    "pipelineName": null
  },
  "epicDocs": {
    "enabled": true,                               // Enable epic PRD generation
    "outputDir": "docs/prd",                       // Output directory relative to gitRoot
    "includeTaskDetails": true,                    // Include task table with status/assignee
    "customSections": []                           // Extra section headings to include
  },
  "googleChat": {
    "enabled": false,                              // Enable Google Chat integration
    "dailyGreeting": true,                         // Send daily task summary on first session
    "spaceId": null,                               // Google Chat space ID (e.g., "AAAAxxxxxxx")
    "calendar": {
      "enabled": true,                             // Show calendar sections in greeting/summary (requires googleChat.enabled)
      "calendarId": null,                          // null = auto-detect primary; or explicit calendar summary/email
      "maxEvents": 8                               // Cap lines per calendar section
    }
  },
  "inbox": {
    "enabled": false,
    "sources": {
      "gmail": { "enabled": true, "lookbackHours": 24, "query": "in:inbox is:unread -category:promotions -category:social", "maxResults": 30 },
      "chat":  { "enabled": true, "lookbackHours": 24, "spaceIds": [], "maxPerSpace": 20 }
    },
    "ignoreSenders": ["noreply@", "notifications@github\\.com", "no-reply@"],
    "classifier": { "maxCandidatesPerScan": 10 },
    "notion": { "taskDatabaseId": null, "dueDateProperty": "마감일", "defaultDueOption": "Tomorrow" },
    "reminder": { "showOverdue": true, "showDueToday": true, "maxPerSection": 5 }
  },
  "wiki": {
    "enabled": false,
    "vaultPath": "~/Documents/Obsidian/llm-wiki",
    "autoFetch": true,                              // Claude SessionStart fetch/status notice
    "autoCapture": false,                           // OMP session_stop work-history capture
    "autoSync": true,                               // OMP ff-only-before + push-after
    "workHistoryPath": "pages/process/omp-work-history.md"
  },
  "aws": {
    "enabled": false,                              // Flipped true by `aws-cli setup`
    "sourceProfile": "codepresso-source",          // ~/.aws profile holding the long-term key
    "mfaSerial": null,                             // ARN of the virtual TOTP device (auto-detected at setup)
    "sessionTtlSeconds": 14400,                    // STS session duration (GetSessionToken allows up to 36h for IAM users)
    "sessionFile": "~/.codepresso/aws-session.json", // Cached session credentials (chmod 600)
    "region": "ap-northeast-2"                     // Default AWS region
  },
  "prReview": {
    "enabled": false,                              // Flipped true by `pr-review-cli install-schedule`
    "agent": "claude",                             // "claude" | "omp" (headless CLI, chosen at setup)
    "mode": "simple",                              // "simple" | "workflow" (multi-agent, chosen at setup; claude only)
    "intervalMinutes": 10,                         // OS scheduler tick
    "settleMinutes": 10,                           // Wait until the newest commit is this old
    "workHours": { "days": [1,2,3,4,5], "start": "09:00", "end": "19:00" }, // Local time, end exclusive
    "maxPerRun": 3, "maxAttempts": 2,
    "reviewTimeoutMinutes": 10,                    // One PR's headless review is killed after this (1..60, chosen at setup)
    "postWhenClean": true,                         // Post a short "all addressed" note when nothing survives
    "criteria": null,                              // My own review rules (free text, chosen at setup): must-fix vs nit
    "approve": "never",                            // "never" | "no-must-fix" (approve when no 🔴 and no earlier comment open)
    "followUpReview": true,                        // false = scheduler only does release approvals
    "releaseApprove": false,                       // ON/OFF: approve stage → opt PRs I am asked to review, no review run
    "repos": [],                                   // Optional "owner/repo" allowlist
    "activeSince": null,                           // Set at install; older commits never trigger
    "claudePath": null, "ompPath": null,
    "model": null,                                 // Optional --model for agent "claude"
    "ompModel": null                               // Optional --model for agent "omp" (OMP names models differently)
  },
  "excludePatterns": [                             // Regex patterns (kept for future use)
    "^/",
    "(executed|registered)"
  ],
  "debug": false                                   // Enable debug logging to ~/.codepresso/logs/
}
```

**Global config:** `~/.codepresso/config.json`
**Per-project override:** `.codepresso.json` (committed to repo, no secrets)

---

## Development Guidelines

### Adding a New Hook

1. Create script in `scripts/` following the pattern:
   - Import `readStdin` from `lib/stdin.mjs`
   - Import `loadConfig` from `lib/config.mjs`
   - Parse stdin JSON, extract relevant fields
   - Always return `{ continue: true }` (even on error)
   - Keep execution under the timeout
2. Register in `hooks/hooks.json` with appropriate matcher and timeout
3. For long operations, spawn a detached child process (see `handle-merge-transition.mjs`)

### Adding a New Skill

1. Create `skills/<name>/SKILL.md` with:
   - Clear trigger phrases
   - Step-by-step instructions for the LLM
   - Required tools/commands
2. Use `codepresso:` prefix for the skill name

### Adding a New MCP Tool

1. Add tool definition in `mcp/notion-server.mjs` (or create a new server)
2. Register the server in `.mcp.json`
3. Ensure `.claude/settings.local.json` has `enableAllProjectMcpServers: true`

### Testing Hooks Locally

```bash
# Test session-start hook
echo '{}' | node scripts/session-start.mjs

# Test pre-tool-notion-inject: gh pr create without Notion ID (should block)
echo '{"hookInput":{"toolName":"Bash","toolInput":{"command":"gh pr create --title \"Add feature\" --body \"test\""}}}' | node scripts/pre-tool-notion-inject.mjs

# Test pre-tool-notion-inject: gh pr create with Notion ID (should pass)
echo '{"hookInput":{"toolName":"Bash","toolInput":{"command":"gh pr create --title \"TSK-9945 Add feature\" --body \"test\""}}}' | node scripts/pre-tool-notion-inject.mjs

# Test git-watcher with a mock commit output
echo '{"toolInput":{"command":"git commit -m \"test\""},"toolOutput":"[main abc1234] test"}' | node scripts/post-tool-git-watcher.mjs
```

### Code Style

- ESM modules (`"type": "module"` in package.json)
- No TypeScript — plain `.mjs` for zero build step
- `node:` prefix for built-in modules
- Graceful error handling: catch-and-continue, never crash hooks
- No console.log in hooks (stdout is captured by Claude Code)
- Use `process.stderr.write()` for debug logging if needed

### Performance Rules

- **PreToolUse hook MUST complete in <3s** — stdin parse + file reads only, no network
- **SessionStart hook MUST complete in <5s** — one `gh` CLI call max
- **PostToolUse hook MUST complete in <3s** — spawn detached for `gh` calls
- Long-running work happens in detached child processes, never in hook

---

## External Dependencies

| Dependency | Required | Used For |
|-----------|----------|----------|
| `gh` CLI | Yes | PR detection, comment posting |
| Notion API key | No | Notion task sync features |
| AWS CLI | No | Deploy features (ECS, CodePipeline), MFA session, `candidate-session` (RDS Data API + CloudWatch Logs), `candidate-submissions` (RDS Data API + SSM + S3) |
| `gws` CLI | No | Daily Google Chat bookends |
| `claude` CLI | No | Morning motivational phrase, evening Haiku summary, headless PR follow-up review |
| `omp` CLI | No | Headless PR follow-up review when `prReview.agent` is `omp`; LLM Wiki auto-capture |

---

## Troubleshooting for Developers

### Hook not firing
- Check `hooks/hooks.json` is valid JSON
- Verify plugin is installed: `ls ~/.claude/plugins/codepresso`
- Restart Claude Code (hooks load at session start)

### State file corruption
- Delete `.codepresso/state/codepresso-*.json`
- Restart Claude Code to regenerate session state
