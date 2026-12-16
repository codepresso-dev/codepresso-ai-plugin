---
name: setup
description: Interactive setup wizard for Codepresso
---

<Purpose>
Guide the user through configuring Codepresso: verify prerequisites (gh CLI, Notion API key),
configure Notion/sprint workflow integration, and write config files.
</Purpose>

<Use_When>
- User says "setup codepresso" or "codepresso setup"
- User wants to configure Notion integration or sprint workflow
- First time using Codepresso in a project
</Use_When>

<Do_Not_Use_When>
- User wants to sync Notion tasks (use `codepresso:notion-sync`)
</Do_Not_Use_When>

<Steps>
1. **Check prerequisites**
   - Verify `gh` CLI is installed and authenticated: `gh auth status`
   - Verify Node.js >= 20

2. **GitHub configuration**
   - Confirm `gh` auth works for the current repo
   - Test PR access: `gh pr list --limit 1`

3. **Notion configuration** (optional)
   - Ask if user wants Notion integration
   - If yes, prompt for Notion API key (Internal Integration Token)
   - Prompt for default database ID
   - Test connection via MCP notion tools
   - Use `notion_get_users` MCP tool to list workspace members
   - Ask the user to select themselves from the list (sets `notion.userId` and `notion.displayName`)
   - Ask for the name of the assignee property in their database (default: "Assignee")

4. **Sprint workflow configuration** (optional — requires Notion from step 3)
   - Ask if user wants sprint workflow automation
   - If yes, prompt for three database IDs with pre-filled defaults:
     - **Sprint database ID** (default: `171c7154878d8013ab18f159929ba3b8`) — tracks sprints with 상태/Status select, 기간/Date, epic relation
     - **Epic database ID** (default: `6e60ce8862704ef295e3a3f796ee6302`) — tracks epics with 상태/Status select, unique ID prefix "GP"
     - **Task database ID** (default: same as `defaultDatabaseId` from step 3, i.e. `77bb2292512e472d8b049ec5b21b1554`) — tracks tasks
   - Present defaults using AskUserQuestion: "Use default Codepresso database IDs?" with options "Yes, use defaults" / "No, enter custom IDs"
   - If custom: prompt each ID individually. Tip: Database ID is in the Notion URL: `notion.so/workspace/<DATABASE_ID>?v=...`
   - Test connection: use `mcp__plugin_codepresso_notion__notion_query_db` or `mcp__notion__notion_query_db` to query each database with `page_size: 1` to verify access
   - Ask: "Enable the Notion task workflow (task picker on tool use, `[TSK-XXX]` PR title enforcement that blocks `gh pr create`, auto-complete on PR merge)?" using AskUserQuestion. **Default: No** — since 2026-11-23 the team tracks work in GitHub issues/PRs/design docs, so leave `notion.taskWorkflow.enabled` false unless the user explicitly wants it.
   - Only if the user enables the task workflow, ask for its preferences using AskUserQuestion:
     - Auto-transition tasks to "진행 중" when selected? (default: true)
     - Auto-complete epics when all tasks are done? (default: true)
     - PR title format: "task" for `[TSK-XXX]` only, or "epic+task" for `[GP-XXX][TSK-XXX]`? (default: "task")
   - Write `notion.databases`, `notion.sprintWorkflow` and `notion.taskWorkflow` (`{ "enabled": <answer> }`) to config

4.5. **Epic PRD configuration** (optional — requires Notion from step 3)
   - Ask: "Enable PRD document generation for epics?" using AskUserQuestion
   - If yes:
     - Ask output directory (default: `docs/prd`)
     - Ask: include task details table in PRD? (default: true)
     - Ask: any custom section headings? (comma-separated, optional — e.g., "Rollback Plan, Monitoring")
   - Write `epicDocs` section to config:
     ```json
     {
       "epicDocs": {
         "enabled": true,
         "outputDir": "docs/prd",
         "includeTaskDetails": true,
         "customSections": []
       }
     }
     ```

5. **Google Chat daily greeting** (optional)
   - Ask: "Enable daily Google Chat greeting?" using AskUserQuestion
   - If yes:
     - Explain: sends a summary of in-progress Notion tasks to a Google Chat space on the first Claude session each day, as the user's profile (not a bot)
     - Requires `gws` CLI installed and authenticated with `chat.messages.create` scope
     - Check `gws` CLI: `which gws` and `gws auth status`
     - If not authenticated, guide user: `gws auth login --scopes "https://www.googleapis.com/auth/chat.messages.create,https://www.googleapis.com/auth/chat.messages,https://www.googleapis.com/auth/chat.spaces.readonly"`
     - Ask for Google Chat space ID (default: `AAAAxQcYA-o` — found in the space URL: `https://chat.google.com/room/SPACE_ID`)
   - Write `googleChat` section to config:
     ```json
     {
       "googleChat": {
         "enabled": true,
         "dailyGreeting": true,
         "spaceId": "AAAAxQcYA-o"
       }
     }
     ```

6. **Write configuration**
   - Write global config to `~/.codepresso/config.json`
   - Optionally write per-project `.codepresso.json`
   - Add `.codepresso.json` pattern to `.gitignore` if it contains secrets

7. **Configure MCP tool permissions**
   - Create `.claude/settings.local.json` (if not exists) to auto-allow Notion MCP tools:
     ```json
     {
       "permissions": {
         "allow": [
           "mcp__notion__*",
           "mcp__plugin_codepresso_notion__*"
         ]
       }
     }
     ```
   - If the file already exists, merge the `permissions.allow` entries without overwriting existing ones
   - This prevents permission prompts when running sprint-dashboard, sprint-retro, and notion-sync skills

8. **Verify setup**
   - Start a test by detecting current branch and PR
   - If sprint workflow enabled, test sprint fetch: query sprint DB for current sprint
   - Confirm everything works
   - Print summary of configuration

10. **Inbox scan setup** (optional)
   - Ask using AskUserQuestion: "Enable inbox task tracker (scans Gmail + Chat for action items)? [y/N]". If no, skip this step.

   **10.1 Gmail connector**
   - Verify `mcp__claude_ai_Gmail` is authenticated:
     1. Call `mcp__claude_ai_Gmail__authenticate`. If already authenticated, continue. Otherwise complete OAuth via `mcp__claude_ai_Gmail__complete_authentication`.
     2. Confirm by listing 1 message from inbox.
   - If unable to authenticate, emit `⚠️ Gmail not authed — inbox will use Chat only until you re-run setup.` and continue to 10.4.

   **10.2 Notion task database schema**
   - Ask the user for the task database ID (default to existing `notion.databases.task`). Save to `inbox.notion.taskDatabaseId` if different.
   - Fetch the database schema via `mcp__claude_ai_Notion__notion-fetch`:
     - If a property with type `date` and name matching `inbox.notion.dueDateProperty` (default `마감일`) exists, continue to 10.3.
     - If absent, prompt using AskUserQuestion: "Add date property '마감일' to your task DB? [Y/n]".
       - If yes: call `mcp__claude_ai_Notion__notion-update-data-source` with:
         ```json
         { "data_source_id": "<dbid>", "properties": { "마감일": { "date": {} } } }
         ```
       - If no: prompt for the existing property name and save to `inbox.notion.dueDateProperty`.

   **10.3 Reminder configuration (one-time manual step)**
   - Emit this instruction verbatim:
     ```
     📅 One-time Notion setup needed for native reminders:
        1. Open your task database in Notion.
        2. Click the "마감일" property header.
        3. Click "Edit property".
        4. Toggle on "Remind me".
        5. Set "On day at 9am" (or your preferred reminder offset).

        You can skip this — the plugin's morning Chat ping will still surface
        overdue + due-today tasks regardless.
     ```

   **10.4 Chat space IDs**
   - Ask using AskUserQuestion: "Which Chat space IDs should the scan watch? (comma-separated, or Enter for DMs only)". Save to `inbox.sources.chat.spaceIds`.

   **10.5 Flip the master switch**
   - Update `~/.codepresso/config.json` to set `inbox.enabled: true`.
   - Emit `✅ Inbox scan enabled. Run /codepresso:scan-inbox to try it now, or wait for tomorrow morning.`

11. **Automatic PR follow-up review** (optional)
   - Explain in one or two lines: when I am a reviewer on an open, non-draft PR and already commented, and the author pushes new commits, Claude reviews the whole PR again (new commits checked against the rest of the PR), verifies its review a second time, and posts one plain-Korean review comment (꼭 고쳐야 할 곳 / 확인이 필요한 곳). It never requests changes, and approves only if the user opts in below.
   - Ask using AskUserQuestion: "Enable automatic PR follow-up review?" (default: No).
   - Ask using AskUserQuestion: "stage → opt(운영) 배포 PR에 리뷰어로 지정되면, 리뷰 없이 바로 승인할까요?"
     - **OFF (Recommended)** — `prReview.releaseApprove: false`. Release PRs are handled like any other PR.
     - **ON** — `prReview.releaseApprove: true`. When I am asked to review (directly or through my team) a PR whose head is a stage branch (`stage`, `release`, `release/*`) and whose base is a production branch (`main`, `master`, `opt`, `prod`, `production`), the scheduler approves its head right away, with no review run. A new push after my approval is approved again only when I am asked to review again. Such PRs never get a follow-up review.
   - If both answers are no/OFF, skip the rest of this step. If only ON was chosen, skip the CLI, mode, time limit, criteria and approve questions below: set `prReview.followUpReview: false` and run `install-schedule --agent claude` (no auth check runs when `followUpReview` is false); still ask work hours and the polling interval, since approvals happen only on ticks within work hours.
   - Ask using AskUserQuestion: "Which CLI runs the review?"
     - **claude (Recommended)** — Claude Code headless (`claude -p`).
     - **omp** — oh-my-pi headless (`omp -p`). Needs `omp` on PATH (the review tools load from this plugin's `omp/pr-review-tools.ts`; no `omp plugin link` needed). Only `simple` mode; skip the next question and use `simple`. Tell the user: if their OMP memory is on (`memory.backend` other than `off`, off by default), parts of each review, private diffs included, may be stored in that memory. A model for the omp run goes in `prReview.ompModel`, not `model`.
   - Ask using AskUserQuestion: "Review mode?"
     - **simple (Recommended)** — one review pass + one verification pass. Cheaper and faster.
     - **workflow** — multi-agent Workflow (parallel reviewers + per-finding verification). More thorough, uses noticeably more tokens. Choosing this is the user's opt-in for the Workflow tool in this skill.
   - Ask work hours (default Mon–Fri 09:00–19:00, local time) and polling interval (default 10 minutes). Mention: a review starts only after the newest commit has been pushed `settleMinutes` (default 10) ago, so authors can finish pushing.
   - Ask using AskUserQuestion: "Time limit for one PR's review?" — **10 minutes (Recommended)** / 5 minutes / 20 minutes (Other: any whole number 1–60). The headless run is stopped at the limit and retried on a later tick (up to `maxAttempts`). `workflow` mode runs more agents and takes longer than `simple`, so suggest a longer limit there.
   - **My review criteria.** Ask in plain text (not AskUserQuestion — the answer is free text): "리뷰할 때 본인 기준이 있나요? 무엇은 꼭 고쳐 달라고 하고, 무엇은 nit(참고)로만 남길지 적어 주세요. 없으면 '없음'." Example to show: `주석이나 docs(README 등)가 실제 코드와 다르면 꼭 고쳐야 할 곳으로 남긴다. 그 밖의 이름·표현·더 간단한 작성 방식 같은 nit도 참고로 남긴다.` Save the answer as-is to `prReview.criteria` (`null` for 없음). Each teammate sets their own; it lives only in their `~/.codepresso/config.json`.
   - Ask using AskUserQuestion: "When the review finds nothing that must be fixed, approve the PR?"
     - **No, comment only (Recommended)** — `prReview.approve: "never"`. Same as before: every review is a comment.
     - **Yes, approve** — `prReview.approve: "no-must-fix"`. Approves (with the 🟡/nit items in the approval body) when no 🔴 item is left and every earlier comment is addressed; otherwise comments. `post` refuses an approval whose body has a 🔴 or an earlier comment marked 반영 안 됨/일부 반영. It checks the body only, so it cannot catch a review that text in the PR steered into leaving a finding out — tell the user this when they choose it.
   - Write `prReview` to `~/.codepresso/config.json` (`mode`, `workHours`, `intervalMinutes`, `reviewTimeoutMinutes`, `criteria`, `approve`, `followUpReview`, `releaseApprove`; keep other keys).
   - Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-review-cli.mjs" install-schedule --agent <claude|omp> --interval <N> --review-timeout <M>`. This registers an OS scheduler task (Windows Task Scheduler / crontab) that runs every N minutes; the script itself skips outside work hours. It also sets `prReview.enabled: true`, `agent`, `activeSince` (older commits never trigger) and `claudePath` or `ompPath`.
     - With `--agent claude` it first makes one tiny `claude -p` call with the scheduled run's auth. Exit code 5 (`failed the auth check, nothing was installed`) usually means an `ANTHROPIC_API_KEY` in the user environment is invalid or expired; it is used before the claude.ai login. Show the error and ask using AskUserQuestion: replace the key with a valid one, or remove it from the user environment (Windows: System Properties → Environment Variables; elsewhere: the shell profile) to use the claude.ai login. The user changes it themselves; then open a new terminal (the scheduler and new shells read the updated environment) and run `install-schedule` again.
   - Verify with `node "${CLAUDE_PLUGIN_ROOT}/scripts/pr-review-cli.mjs" status` and `... poll`, then report which PRs would be reviewed now.
   - Tell the user: no Claude session needs to be open. To stop: `pr-review-cli.mjs uninstall-schedule`. Logs: `~/.codepresso/logs/pr-review-YYYY-MM-DD.log`.
</Steps>

<Tool_Usage>
- Use `Bash` for running `gh auth status` and `gh pr list`
- Use `AskUserQuestion` for preference gathering
- Use `Write` for config files
</Tool_Usage>

<Examples>
<Good>
User: "setup codepresso"
Action: Run full interactive wizard
</Good>
<Good>
User: "configure codepresso for this project"
Action: Run wizard focused on per-project config
</Good>
</Examples>

## AWS MFA session (optional)

If the team enforces MFA on AWS access, offer to configure the credential_process bridge:

1. Confirm a virtual TOTP MFA device is registered for the user's IAM user (passkey alone is not enough for CLI).
2. Run: `node "${CLAUDE_PLUGIN_ROOT}/scripts/aws-cli.mjs" setup`
   - This backs up `~/.aws/credentials` and `~/.aws/config` (`.codepresso.bak`), relocates the `[default]` long-term key to `[codepresso-source]`, writes a `[default]` `credential_process` profile, detects the MFA serial, and flips `aws.enabled`.
3. Report the result. If `mfaSerial` is null, tell the user to register a TOTP and re-run.

<Final_Checklist>
- [ ] `gh` CLI authenticated
- [ ] Global config written to `~/.codepresso/config.json`
- [ ] PR detection works for current branch
- [ ] Notion configured (if requested)
- [ ] Notion user identity set (userId and displayName in config)
- [ ] Sprint databases configured (if requested): sprint, epic, task IDs
- [ ] Notion task workflow decided (`notion.taskWorkflow.enabled`, default false); preferences set only if enabled (autoTransition, epicAutoComplete, prTitleFormat)
- [ ] MCP tool permissions configured in `.claude/settings.local.json`
- [ ] Epic PRD configuration set (if requested)
- [ ] Google Chat daily greeting configured (if requested): gws CLI authenticated, spaceId set
- [ ] PR follow-up review configured (if requested): mode chosen (simple/workflow), own criteria and approve policy saved, release approval (stage → opt) ON/OFF saved, schedule installed, `status` shows `scheduled: true`
- [ ] Inbox scan configured (if requested): Gmail authenticated, Notion due-date property verified, Chat space IDs set, `inbox.enabled: true`
</Final_Checklist>
