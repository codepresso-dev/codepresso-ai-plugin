#!/usr/bin/env node
// Codepresso candidate-submissions CLI: what did a candidate submit, run and auto-save?
// Usage:
//   node candidate-submissions-cli.mjs final   <who> --assessment <id> [--format json|chat] [--schema <name>]
//   node candidate-submissions-cli.mjs history <who> --assessment <id> --task <id> [--before HH:MM] [--minutes N]
//                                              [--min-lines N] [--no-coderun] [--format json|chat] [--schema <name>]
//   node candidate-submissions-cli.mjs code    <who> --id <id> --source run|submit|saved|coderun [--out <file>]
//   node candidate-submissions-cli.mjs code    <who> --source s3 --assessment <id> --task <id>
//                                              [--folder submit_answer|save|run_code|backup] [--all-files] [--out <dir>]
//   <who> = any of --email <e> / --user-id <n> / --uuid <u>; when several are given they must name the same user.
// Read-only: fixed, parameterized SELECTs via the RDS Data API as `readonly_viewer`, one SSM read, S3 listing of the current files and S3 downloads for `code --source s3`.
// Candidate code is never printed: `code` writes it to a file and prints only its path and size.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, isAbsolute } from 'node:path';
import { MFA_SIGNATURES } from './lib/aws-session.mjs';
import { parseKst } from './lib/candidate-session.mjs';
import {
  contentSchemaFromVersion,
  checkSchemaName,
  parseIdentity,
  resolveUser,
  parseBefore,
  inWindow,
  mergeVersions,
  summarizeFinal,
  buildFinalChat,
  buildHistoryChat,
  parseS3Key,
  summarizeS3,
  S3_FOLDERS,
  DEPENDENCY_DIRS,
  isDependencyPath,
  countsLines,
  meetsMinLines,
} from './lib/candidate-submissions.mjs';

// Live (opt) — Seoul Aurora primary, same connection as candidate-session.
const ENV = {
  label: 'Live',
  region: 'ap-northeast-2',
  clusterArn: 'arn:aws:rds:ap-northeast-2:204573508773:cluster:codepresso-global',
  secretArn: 'arn:aws:secretsmanager:ap-northeast-2:204573508773:secret:opt/rds-readonly-viewer-AyT3EU',
  database: 'global_seoul',
  schemaVersionParam: '/online-platform-global/properties_opt/db-version',
  submitBucket: 'codepresso-global-user-multi-file',
};

const LINES = (expr) => `array_length(string_to_array(${expr}, E'\\n'), 1)`;

const USER_SQL = `
select u.id, u.uuid::text as uuid, u.email
from main."user" u
where (cast(:userId as bigint) is null or u.id = cast(:userId as bigint))
  and (cast(:uuid as text) is null or u.uuid::text = lower(cast(:uuid as text)))
  and (cast(:email as text) is null or lower(u.email) = lower(cast(:email as text)))
limit 5`;

const USER_ANY_SQL = `
select u.id, u.uuid::text as uuid, u.email
from main."user" u
where u.id = cast(:userId as bigint) or u.uuid::text = lower(cast(:uuid as text)) or lower(u.email) = lower(cast(:email as text))
limit 5`;

const SESSION_SQL = `
select umca.id as umca_id, umca.custom_assessment_id as assessment_id, umca.status,
       umca.started_at::text as started_at, umca.ended_at::text as ended_at, ca.title
from main.user_map_custom_assessment umca
join main.custom_assessment ca on ca.id = umca.custom_assessment_id
where umca.user_id = :userId and umca.custom_assessment_id = :assessmentId
order by umca.started_at desc nulls last, umca.created_at desc
limit 1`;

const tasksSql = (schema) => `
with r as (select unnest(test_template_result_id) as rid from main.user_map_custom_assessment where id = :umcaId)
select tmtt.id as tmtt_id, tmtt.task_id, tmtt."order" as ord, ttr.id as result_id, t.type as task_type,
       count(s.id) as submit_count,
       max(s.created_at)::text as last_at
from r
join main.test_template_result ttr on ttr.id = r.rid
join ${schema}.task_map_test_template tmtt on tmtt.test_template_id = ttr.test_template_id
left join ${schema}.task t on t.id = tmtt.task_id
left join main.test_template_submission s
       on s.task_map_test_template_id = tmtt.id and s.test_template_result_id = ttr.id and s.user_id = :userId
group by tmtt.id, tmtt.task_id, tmtt."order", ttr.id, t.type
order by ttr.id, tmtt."order", tmtt.id`;

const RUNS_SQL = `
select h.id, h.created_at::text as created_at, ${LINES('h.code')} as lines, length(h.code) as chars
from main.submission_code_history h
where h.user_id = :userId and h.test_template_result_id = :resultId and h.task_map_test_template_id = :tmttId
order by h.created_at, h.id`;

const SUBMITS_SQL = `
select s.id, s.created_at::text as created_at,
       ${LINES('s.submission_answer[1]')} as lines, length(s.submission_answer[1]) as chars
from main.test_template_submission s
where s.user_id = :userId and s.test_template_result_id = :resultId and s.task_map_test_template_id = :tmttId
order by s.created_at, s.id`;

const SAVED_SQL = `
select c.id, c.created_at::text as created_at, c.updated_at::text as updated_at,
       ${LINES('c.code')} as lines, length(c.code) as chars
from main.saved_user_code c
where c.user_id = :userId and c.domain_type = 'CUSTOM_ASSESSMENT' and c.domain_id = :assessmentId and c.task_id = :taskId`;

// The coderun payload is the execution request JSON; the code is its "input" field.
const CODERUNS_SQL = `
select x.id, x.created_at::text as created_at, ${LINES('x.code')} as lines, length(x.code) as chars
from (select h.id, h.created_at, cast(h.payload as jsonb) ->> 'input' as code
      from main.coderun_history_partitioned h
      where h.user_id = :userId and h.task_id = :taskId
        and h.created_at between cast(:fromAt as timestamp) and cast(:toAt as timestamp)) x
order by x.created_at, x.id`;

const CODE_SQL = {
  run: 'select h.code, h.created_at::text as created_at from main.submission_code_history h where h.id = :id and h.user_id = :userId',
  submit: 'select s.submission_answer[1] as code, s.created_at::text as created_at from main.test_template_submission s where s.id = :id and s.user_id = :userId',
  saved: 'select c.code, c.updated_at::text as created_at from main.saved_user_code c where c.id = :id and c.user_id = :userId',
  coderun: `select cast(h.payload as jsonb) ->> 'input' as code, h.created_at::text as created_at
            from main.coderun_history_partitioned h where h.id = :id and h.user_id = :userId`,
};

class AwsAuthError extends Error {}
class UsageError extends Error {}

function aws(args) {
  return JSON.parse(awsRaw([...args, '--output', 'json']));
}

function awsRaw(args) {
  try {
    return execFileSync('aws', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const stderr = String(e.stderr || e.message || '');
    if (MFA_SIGNATURES.test(stderr) || /no valid AWS MFA session|ExpiredToken/i.test(stderr)) throw new AwsAuthError(stderr.trim());
    throw new Error(stderr.trim() || String(e));
  }
}

function param(name, value) {
  if (value === null || value === undefined) return { name, value: { isNull: true } };
  if (typeof value === 'number') return { name, value: { longValue: value } };
  return { name, value: { stringValue: String(value) } };
}

function sql(statement, params = {}) {
  const res = aws([
    'rds-data', 'execute-statement',
    '--region', ENV.region,
    '--resource-arn', ENV.clusterArn,
    '--secret-arn', ENV.secretArn,
    '--database', ENV.database,
    '--sql', statement,
    '--parameters', JSON.stringify(Object.entries(params).map(([k, v]) => param(k, v))),
    '--format-records-as', 'JSON',
  ]);
  return JSON.parse(res.formattedRecords || '[]');
}

function contentSchema() {
  const override = arg('--schema');
  if (override) return { schema: checkSchemaName(override), source: 'flag' };
  const res = aws(['ssm', 'get-parameter', '--region', ENV.region, '--name', ENV.schemaVersionParam, '--with-decryption']);
  return { schema: contentSchemaFromVersion(res.Parameter?.Value), source: 'ssm' };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function numArg(name, { required = false } = {}) {
  const v = arg(name);
  if (v === undefined) {
    if (required) throw new UsageError(`${name} <number> is required`);
    return undefined;
  }
  if (!/^\d+$/.test(v)) throw new UsageError(`${name} must be a number`);
  return Number(v);
}

function lookupUser() {
  let identity;
  try {
    identity = parseIdentity({ email: arg('--email'), userId: arg('--user-id'), uuid: arg('--uuid') });
  } catch (e) {
    throw new UsageError(e.message);
  }
  const p = { userId: identity.userId ?? null, uuid: identity.uuid ?? null, email: identity.email ?? null };
  let rows = sql(USER_SQL, p);
  // No row for all identifiers together: look each up alone so the mismatch can be reported.
  if (rows.length === 0 && Object.keys(identity).length > 1) rows = sql(USER_ANY_SQL, p);
  const resolved = resolveUser(identity, rows);
  if (resolved.error) {
    emit({ ok: false, error: resolved.error, given: identity, users: resolved.users ?? [] });
    process.exit(1);
  }
  return resolved.user;
}

function lookupSession(user, assessmentId) {
  const row = sql(SESSION_SQL, { userId: user.id, assessmentId })[0];
  if (!row) {
    emit({ ok: false, error: 'SESSION_NOT_FOUND', user, assessmentId });
    process.exit(1);
  }
  return {
    umcaId: Number(row.umca_id),
    assessmentId: Number(row.assessment_id),
    title: row.title,
    status: row.status,
    startedAt: parseKst(row.started_at),
    endedAt: parseKst(row.ended_at),
  };
}

function loadTasks(schema, user, session) {
  return sql(tasksSql(schema), { umcaId: session.umcaId, userId: user.id }).map((r) => ({
    tmttId: Number(r.tmtt_id),
    taskId: Number(r.task_id),
    order: r.ord == null ? null : Number(r.ord),
    resultId: Number(r.result_id),
    type: r.task_type,
    submitCount: Number(r.submit_count),
    lastAt: parseKst(r.last_at),
  }));
}

function emit(obj) {
  console.log(JSON.stringify({ env: ENV.label, ...obj }, null, 2));
}

function cmdFinal() {
  const assessmentId = numArg('--assessment', { required: true });
  const user = lookupUser();
  const session = lookupSession(user, assessmentId);
  const { schema, source } = contentSchema();
  const tasks = loadTasks(schema, user, session);
  if (arg('--format') === 'chat') {
    console.log(buildFinalChat({ envLabel: ENV.label, user, session, tasks }));
    return;
  }
  emit({ ok: true, user, session, contentSchema: { name: schema, source }, summary: summarizeFinal(tasks), tasks });
}

// SQL timestamp literal in KST (formatKst drops the year, so it cannot be used here).
function kstText(epochMs) {
  return new Date(epochMs + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 23);
}

// Current files only (the bucket is versioned, but support needs the present state, not the history).
//   opt/custom_assessment/{assessmentId}/{uuid}/{taskId}/{folder}/...  folder = submit_answer | save | run_code
//     CODE → submit_answer/main.*; MULTI_FILE_CODE → all three (whole tree);
//     EMBED labs incl. opencode → run_code/ (workspace at lab start), submit_answer/ (workspace at submit)
//   opt/backup/{uuid}/{assessmentId}/{taskId}/{taskId}/...  → folder `backup`: the lab workspace the
//     file-server backs up about every 5 minutes. Siblings .opencode-data/ (the AI conversation) and
//     .ide-state/ (editor state) are deliberately not read.
function s3Sources(user, assessmentId, taskId) {
  return [
    { prefix: `opt/custom_assessment/${assessmentId}/${user.uuid}/${taskId}/`, folder: null },
    { prefix: `opt/backup/${user.uuid}/${assessmentId}/${taskId}/${taskId}/`, folder: 'backup' },
  ];
}

function s3Objects(user, assessmentId, taskId) {
  const objects = [];
  for (const { prefix, folder } of s3Sources(user, assessmentId, taskId)) {
    const res = aws(['s3api', 'list-objects-v2', '--bucket', ENV.submitBucket, '--prefix', prefix]);
    for (const o of res.Contents || []) {
      const parsed = folder ? { folder, relPath: o.Key.slice(prefix.length) } : parseS3Key(o.Key, prefix);
      // Keys ending in '/' are folder markers, not files.
      if (!parsed || !parsed.relPath || parsed.relPath.endsWith('/')) continue;
      const base = folder ? prefix : `${prefix}${parsed.folder}/`;
      objects.push({ ...parsed, key: o.Key, base, at: Date.parse(o.LastModified), size: o.Size });
    }
  }
  return objects;
}

function cmdHistory() {
  const assessmentId = numArg('--assessment', { required: true });
  const taskId = numArg('--task', { required: true });
  const minutes = numArg('--minutes') ?? 10;
  const minLines = numArg('--min-lines');
  const user = lookupUser();
  const session = lookupSession(user, assessmentId);
  const { schema, source } = contentSchema();
  const tasks = loadTasks(schema, user, session).filter((t) => t.taskId === taskId);
  if (tasks.length === 0) {
    emit({ ok: false, error: 'TASK_NOT_IN_ASSESSMENT', user, assessmentId, taskId });
    process.exit(1);
  }
  let beforeMs = null;
  if (arg('--before') !== undefined) {
    try {
      beforeMs = parseBefore(arg('--before'), session.startedAt ?? Date.now(), session.endedAt ?? Date.now());
    } catch (e) {
      throw new UsageError(e.message);
    }
  }
  const window = { beforeMs, minutes };

  const runs = [];
  const submits = [];
  for (const t of tasks) {
    runs.push(...sql(RUNS_SQL, { userId: user.id, resultId: t.resultId, tmttId: t.tmttId }));
    submits.push(...sql(SUBMITS_SQL, { userId: user.id, resultId: t.resultId, tmttId: t.tmttId }));
  }
  const saved = sql(SAVED_SQL, { userId: user.id, assessmentId, taskId })[0] ?? null;

  let coderuns = [];
  let coderunError = null;
  if (!process.argv.includes('--no-coderun') && session.startedAt != null) {
    const toMs = (session.endedAt ?? Date.now()) + 5 * 60 * 1000;
    try {
      coderuns = sql(CODERUNS_SQL, { userId: user.id, taskId, fromAt: kstText(session.startedAt - 5 * 60 * 1000), toAt: kstText(toMs) });
    } catch (e) {
      if (e instanceof AwsAuthError) throw e;
      coderunError = String(e.message).slice(0, 300);
    }
  }

  const versions = mergeVersions({ runs, submits, coderuns, saved });
  const s3 = { folders: summarizeS3(s3Objects(user, assessmentId, taskId)) };
  const task = { taskId, type: tasks[0].type };
  const linesCount = countsLines(task.type);

  if (arg('--format') === 'chat') {
    console.log(buildHistoryChat({ envLabel: ENV.label, user, session, task, versions, window, minLines, s3 }));
    return;
  }
  emit({
    ok: true,
    user,
    session,
    task,
    contentSchema: { name: schema, source },
    window: beforeMs == null ? null : { from: beforeMs - minutes * 60000, to: beforeMs, minutes },
    counts: { run: runs.length, coderun: coderuns.length, submit: submits.length, saved: saved ? 1 : 0 },
    coderunError,
    versions: versions.map((v) => ({
      ...v,
      inWindow: beforeMs == null ? null : inWindow(v.at, window),
      meetsMinLines: minLines == null || !linesCount ? null : meetsMinLines(v, minLines),
    })),
    s3,
  });
}

// Downloads one S3 folder as it is now.
function cmdCodeS3() {
  const assessmentId = numArg('--assessment', { required: true });
  const taskId = numArg('--task', { required: true });
  const folder = arg('--folder') ?? 'submit_answer';
  if (!S3_FOLDERS.includes(folder)) throw new UsageError(`--folder must be one of ${S3_FOLDERS.join(', ')}`);
  const user = lookupUser();
  lookupSession(user, assessmentId);
  const allFiles = process.argv.includes('--all-files');
  const listed = s3Objects(user, assessmentId, taskId).filter((o) => o.folder === folder);
  // Checked before anything is written: every key under the prefix, not only the ones downloaded.
  for (const o of listed) {
    const rel = normalize(o.relPath);
    if (isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`refusing unsafe S3 path: ${o.relPath}`);
  }
  const files = allFiles ? listed : listed.filter((o) => !isDependencyPath(o.relPath));
  const excluded = listed.length - files.length;
  if (files.length === 0) {
    emit({ ok: false, error: 'S3_NOT_FOUND', user, assessmentId, taskId, folder, excluded, message: 'no files in that folder' });
    process.exit(1);
  }
  // A fresh folder per run, so files the candidate has since deleted cannot linger from an earlier download.
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').replace('Z', '');
  const outDir = arg('--out') || join(tmpdir(), 'codepresso-candidate-code', `${user.id}-s3-${taskId}-${folder}-${stamp}`);
  if (existsSync(outDir) && (!statSync(outDir).isDirectory() || readdirSync(outDir).length > 0)) {
    throw new UsageError(`--out must be an empty or new folder: ${outDir}`);
  }
  // Owner-only: candidate code must not be readable by other users of a shared /tmp.
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  // One `aws s3 sync` for the whole folder; a lab backup can hold thousands of files.
  const excludes = allFiles ? [] : DEPENDENCY_DIRS.flatMap((d) => ['--exclude', `${d}/*`, '--exclude', `*/${d}/*`]);
  try {
    awsRaw(['s3', 'sync', `s3://${ENV.submitBucket}/${files[0].base}`, outDir, '--only-show-errors', ...excludes]);
  } catch (e) {
    if (e instanceof AwsAuthError) throw e;
    emit({ ok: false, error: 'S3_DOWNLOAD_FAILED', dir: outDir, message: String(e.message).slice(0, 1000) });
    process.exit(1);
  }
  emit({
    ok: true, user, assessmentId, taskId, source: 's3', folder, dir: outDir, fileCount: files.length, excludedDependencyFiles: excluded,
    files: files.map((o) => ({ path: o.relPath, size: o.size, uploadedAt: o.at })),
  });
}

function cmdCode() {
  const source = arg('--source');
  if (source === 's3') return cmdCodeS3();
  const id = numArg('--id', { required: true });
  if (!CODE_SQL[source]) throw new UsageError('--source must be run, submit, saved, coderun or s3');
  const user = lookupUser();
  const row = sql(CODE_SQL[source], { id, userId: user.id })[0];
  if (!row) {
    emit({ ok: false, error: 'CODE_NOT_FOUND', user, source, id, message: 'no such row for this user' });
    process.exit(1);
  }
  const code = row.code ?? '';
  const out = arg('--out') || join(tmpdir(), 'codepresso-candidate-code', `${user.id}-${source}-${id}.txt`);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, code, { encoding: 'utf-8', mode: 0o600 });
  emit({
    ok: true,
    user,
    source,
    id,
    savedAt: row.created_at,
    file: out,
    lines: code === '' ? 0 : code.split('\n').length,
    chars: code.length,
    sha256: createHash('sha256').update(code, 'utf8').digest('hex'),
  });
}

const handlers = { final: cmdFinal, history: cmdHistory, code: cmdCode };
const cmd = process.argv[2];
if (!handlers[cmd]) {
  console.error('Usage: final|history|code (--email <e> | --user-id <n> | --uuid <u>) ... — see the header of this file');
  process.exit(2);
}
try {
  handlers[cmd]();
} catch (e) {
  if (e instanceof UsageError) {
    emit({ ok: false, error: 'BAD_ARGS', message: e.message });
    process.exit(2);
  }
  if (e instanceof AwsAuthError) {
    emit({ ok: false, error: 'AWS_AUTH', message: 'AWS MFA session missing or expired — run /codepresso:aws-login, then retry.' });
    process.exit(1);
  }
  emit({ ok: false, error: 'FAILED', message: String(e.message || e).slice(0, 2000) });
  process.exit(1);
}
