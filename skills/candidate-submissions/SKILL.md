---
name: candidate-submissions
description: Look up what a live candidate submitted, ran and auto-saved in an assessment (응시자 제출 내역·실행 이력·백업본 문의) — per-task final submission status, time-ordered code versions with line counts, and code extraction to a file
---

<Purpose>
Answer inbound like "1교시 최종 제출 내역 확인해 주세요", "초기화 눌렀는데 백업본 있나요", "11:22 전 10분 안에 129줄 이상 쓴 버전 있나요" in one pass. The CLI reads the live (opt) Aurora DB through the RDS Data API as `readonly_viewer` (fixed, parameterized SELECTs), reads the opt content-schema version from SSM, and lists the candidate's current files in S3 (submit folders and the lab workspace backup). It never writes and never prints candidate code.
</Purpose>

<Use_When>
- Slash command `/codepresso:candidate-submissions`
- "응시자 X 제출 내역", "최종 제출 여부", "미제출 문제", "코드 백업본", "초기화 전 코드", "N줄 이상 쓴 버전", "제출한 코드 원문 뽑아줘"
- The inquiry gives any of: email, user id, uuid — plus an assessment id and often a task id
</Use_When>

<Do_Not_Use_When>
- Why or when a session ended → `codepresso:candidate-session`
- Stage/dev (the CLI targets live opt only)
- Changing data (restoring code into the editor, reopening a submission) — this skill is read-only
</Do_Not_Use_When>

## Where the data lives (backend/main)
| Store | Written when | Rows |
|---|---|---|
| `main.test_template_submission` | candidate presses 제출 | one per submit |
| `main.submission_code_history` | candidate presses 실행 (RUN) — despite the name, not submit | one per run |
| `main.coderun_history_partitioned` | the execution request reaches coderun (`payload.input` = code) | one per run |
| `main.saved_user_code` | editor auto-save | one per task, overwritten |
| S3 `codepresso-global-user-multi-file/opt/custom_assessment/{assessmentId}/{uuid}/{taskId}/{folder}/` | CODE: `submit_answer/main.*` on 제출. MULTI_FILE_CODE: whole tree in `run_code/` (실행), `save/` (저장), `submit_answer/` (제출). EMBED labs incl. opencode (`EMBED_OPENCODE`): `run_code/` = workspace at lab start, `submit_answer/` = workspace at 제출. CODE_WITHOUT_RUN and non-code tasks: nothing | current files shown |
| S3 `codepresso-global-user-multi-file/opt/backup/{uuid}/{assessmentId}/{taskId}/{taskId}/` | EMBED labs incl. opencode: the workspace the file-server backs up about every 5 minutes — the candidate's actual work (an opencode submit folder can equal the starter files) | current files shown as 실습 작업 공간 백업. Its siblings `.opencode-data/` (AI conversation) and `.ide-state/` (editor state) are never read |

- Task ↔ `task_map_test_template` mapping lives in the content schema. opt uses `cp_codepresso_<db-version>` (SSM `/online-platform-global/properties_opt/db-version`), usually but not always the newest dated schema. The CLI reads SSM every time; `--schema` overrides it.
- DB timestamps are KST.

<Steps>
1. Identify the candidate with any of `--email`, `--user-id`, `--uuid`. Pass every identifier the inquiry gave: the CLI refuses with `IDENTITY_MISMATCH` when they name different users.

2. Final submission status per task (no task id needed):
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/candidate-submissions-cli.mjs" final --user-id <ID> --assessment <ASSESSMENT_ID> --format chat
   ```
   Drop `--format chat` for JSON (`summary.missing` lists unsubmitted task ids).

3. Code versions of one task over time:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/candidate-submissions-cli.mjs" history --email <EMAIL> --assessment <ID> --task <TASK_ID> \
     [--before HH:MM --minutes 10] [--min-lines 129] [--no-coderun] --format chat
   ```
   - `--before` is KST, on the session's start date unless a full `YYYY-MM-DD HH:MM` is given. When the inquiry says "N분 전에 들어온 문의", compute the inquiry time from the current time first and say which time you used.
   - Each line shows the source: 실행 (`submission_code_history`), 실행 요청 (`coderun_history_partitioned`), 제출 (`test_template_submission`; grading result and score are left out), 자동 저장 (`saved_user_code`).
   - `coderunError` in JSON means the coderun lookup failed (statement timeout included; AWS auth errors stop the command instead). The other sources are still complete; rerun with `--no-coderun` if it keeps failing.
   - Line counts, the `N줄 이상` count and ✅ appear only for single-file code tasks. For multi-file and lab (EMBED, opencode) tasks the answer is the S3 file tree.
   - A bare `--before HH:MM` earlier than the session start means the next day only when the session ran past midnight.
   - *S3 현재 상태* shows, per folder (제출 / 저장 / 실행·시작 파일 / 실습 작업 공간 백업), the current file count, total bytes and the newest upload time. It is the present state only, not a history. Installed dependencies (`node_modules`, `.venv`, `__pycache__`) are left out and only counted as 의존성 파일 N개 제외.

4. Extract one version's code (for the backup the candidate asked for):
   ```bash
   # a DB row (single-file code)
   node "${CLAUDE_PLUGIN_ROOT}/scripts/candidate-submissions-cli.mjs" code --user-id <ID> --id <ROW_ID> --source run|submit|saved|coderun [--out <file>]
   # an S3 folder as it is now (multi-file, labs, opencode, and CODE submits); default folder submit_answer
   node "${CLAUDE_PLUGIN_ROOT}/scripts/candidate-submissions-cli.mjs" code --user-id <ID> --source s3 --assessment <ID> --task <TASK_ID> \
     [--folder submit_answer|save|run_code|backup] [--all-files] [--out <dir>]
   ```
   - A DB id must belong to that user (`CODE_NOT_FOUND` otherwise). The S3 prefix is built from the resolved user's uuid, so it cannot reach another candidate's files.
   - S3 downloads take the folder as it is now with one `aws s3 sync`, into a new owner-only folder each run (`--out` must be a new or empty folder). Dependency folders are skipped unless `--all-files` is given; a lab backup can hold thousands of dependency files. For a lab or opencode task, `--folder backup` is the candidate's latest workspace.
   - The CLI prints file paths, sizes and (for DB rows) line count and sha256 — never the code. Do not cat the files into the conversation; tell the user where they are.

5. Errors: `AWS_AUTH` → `codepresso:aws-login`, then rerun. `USER_NOT_FOUND`, `SESSION_NOT_FOUND`, `TASK_NOT_IN_ASSESSMENT` → report as is; for the last one run `final` to list the assessment's tasks.

6. Reply in Korean: the answer first, then the evidence rows, then the chat block inside a code block so it can be pasted verbatim.
</Steps>

## Limits
- `coderun_history_partitioned` has no assessment column: rows are matched by user, task and the session time ±5 minutes, so a run of the same task outside the assessment in that span would also show.
- Live opt (Seoul cluster) only.
- The editor's unsaved state is not stored anywhere; between two auto-saves or runs nothing is recoverable.
- `submission_code_history` and `saved_user_code` exist only for code tasks; multiple-choice and essay answers appear only in `test_template_submission`.

<Tool_Usage>
- `Bash` for the CLI (AWS CLI with the codepresso MFA session underneath)
- No writes to DB or S3, no DB tunnels
</Tool_Usage>
