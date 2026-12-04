// Pure helpers for the candidate-submissions skill: argument checks, opt content-schema naming,
// time-window filtering and the Google Chat reports. No I/O here.
import { parseKst, formatKst } from './candidate-session.mjs';

// opt rewrites `cp_codepresso` to `cp_codepresso_<db-version>` at runtime (backend/main HibernateConfig).
// The version comes from SSM and is spliced into SQL as an identifier, so it must match this shape exactly.
const SCHEMA_VERSION_RE = /^\d{8}(_\d+)?$/;
const SCHEMA_NAME_RE = /^cp_codepresso(_\d{8}(_\d+)?)?$/;

export function contentSchemaFromVersion(version) {
  const v = String(version ?? '').trim();
  if (!SCHEMA_VERSION_RE.test(v)) throw new Error(`Unexpected db-version value: ${JSON.stringify(v)}`);
  return `cp_codepresso_${v}`;
}

export function checkSchemaName(name) {
  if (!SCHEMA_NAME_RE.test(String(name ?? ''))) throw new Error(`--schema must look like cp_codepresso_YYYYMMDD[_N], got ${JSON.stringify(name)}`);
  return name;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^\d+$/;

// Exactly one identifier is not required: several may be given, and the CLI then checks they name the same user.
export function parseIdentity({ email, userId, uuid }) {
  const out = {};
  if (email !== undefined) {
    if (!EMAIL_RE.test(email)) throw new Error('--email must be an email address');
    out.email = email;
  }
  if (userId !== undefined) {
    if (!ID_RE.test(userId)) throw new Error('--user-id must be a number');
    out.userId = Number(userId);
  }
  if (uuid !== undefined) {
    if (!UUID_RE.test(uuid)) throw new Error('--uuid must be a UUID');
    out.uuid = uuid.toLowerCase();
  }
  if (Object.keys(out).length === 0) throw new Error('one of --email, --user-id, --uuid is required');
  return out;
}

// Returns the single user every given identifier points to, or an error code.
export function resolveUser(identity, rows) {
  const users = new Map(rows.map((r) => [Number(r.id), { id: Number(r.id), uuid: r.uuid, email: r.email }]));
  if (users.size === 0) return { error: 'USER_NOT_FOUND' };
  if (users.size > 1) return { error: 'IDENTITY_MISMATCH', users: [...users.values()] };
  const user = [...users.values()][0];
  const matches =
    (identity.userId === undefined || identity.userId === user.id) &&
    (identity.uuid === undefined || identity.uuid === String(user.uuid).toLowerCase()) &&
    (identity.email === undefined || identity.email.toLowerCase() === String(user.email).toLowerCase());
  return matches ? { user } : { error: 'IDENTITY_MISMATCH', users: [user] };
}

// --before accepts HH:MM, HH:MM:SS or a full KST timestamp. A bare time takes its date from `refEpochMs`.
export function parseBefore(text, refEpochMs) {
  const s = String(text ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) return parseKst(s.length === 16 ? `${s}:00` : s);
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m || refEpochMs == null) throw new Error('--before must be HH:MM[:SS] or YYYY-MM-DD HH:MM[:SS] (KST)');
  const day = formatKstDate(refEpochMs);
  return parseKst(`${day} ${m[1].padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}`);
}

function formatKstDate(epochMs) {
  return new Date(epochMs + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export function inWindow(epochMs, { beforeMs, minutes }) {
  if (beforeMs == null) return true;
  return epochMs <= beforeMs && epochMs >= beforeMs - minutes * 60 * 1000;
}

// Rows from every source become one time-ordered list of versions.
export function mergeVersions({ runs = [], submits = [], coderuns = [], saved = null }) {
  const all = [
    ...runs.map((r) => ({ source: 'run', id: Number(r.id), at: parseKst(r.created_at), lines: num(r.lines), chars: num(r.chars) })),
    ...coderuns.map((r) => ({ source: 'coderun', id: Number(r.id), at: parseKst(r.created_at), lines: num(r.lines), chars: num(r.chars) })),
    ...submits.map((r) => ({ source: 'submit', id: Number(r.id), at: parseKst(r.created_at), lines: num(r.lines), chars: num(r.chars) })),
  ];
  if (saved) all.push({ source: 'saved', id: Number(saved.id), at: parseKst(saved.updated_at), lines: num(saved.lines), chars: num(saved.chars) });
  return all.sort((a, b) => a.at - b.at || a.id - b.id);
}

function num(v) {
  return v == null ? null : Number(v);
}

export function summarizeFinal(tasks) {
  const submitted = tasks.filter((t) => t.submitCount > 0);
  return { total: tasks.length, submitted: submitted.length, missing: tasks.filter((t) => t.submitCount === 0).map((t) => t.taskId) };
}

const SOURCE_KO = { run: '실행', coderun: '실행 요청', submit: '제출', saved: '자동 저장' };

const TYPE_KO = {
  CODE: '코드', CODE_WITHOUT_RUN: '코드', MULTI_FILE_CODE: '코드(멀티 파일)', EMBED: '실습',
  MULTIPLE_CHOICE: '객관식', SHORT_QA: '단답형', DESCRIPTIVE_QA: '서술형',
  INSTRUCTION_MULTIPLE_CHOICE: '객관식', INSTRUCTION_SHORT_QA: '단답형', INSTRUCTION_DESCRIPTIVE_QA: '서술형',
};

export function taskTypeText(code) {
  return code ? TYPE_KO[code] ?? code : '';
}

export function sourceText(code) {
  return SOURCE_KO[code] ?? code;
}

function userLine(user) {
  return `user_id ${user.id} · ${user.email} · uuid ${user.uuid}`;
}

export function buildFinalChat({ envLabel = 'Live', user, session, tasks }) {
  const s = summarizeFinal(tasks);
  const lines = [
    `*[${envLabel}] 최종 제출 내역 확인*`,
    userLine(user),
    '',
    `*${session.title}* (평가 ${session.assessmentId})`,
    `• 응시: ${formatKst(session.startedAt)} → ${session.endedAt ? formatKst(session.endedAt) : '진행 중'} (${session.status})`,
    `• 제출: ${s.total}문제 중 *${s.submitted}문제*`,
  ];
  if (s.missing.length) lines.push(`• 미제출: ${s.missing.map((id) => `\`${id}\``).join(', ')}`);
  lines.push('', '*문제별*');
  tasks.forEach((t, i) => {
    const head = `${i + 1}. \`${t.taskId}\`${t.type ? ` (${taskTypeText(t.type)})` : ''}`;
    if (t.submitCount === 0) lines.push(`${head} — *제출 없음*`);
    else lines.push(`${head} — ${formatKst(t.lastAt, { date: false })} 제출${t.submitCount > 1 ? ` (${t.submitCount}회)` : ''}`);
  });
  return lines.join('\n');
}

export function buildHistoryChat({ envLabel = 'Live', user, session, task, versions, window, minLines, s3 }) {
  const lines = [
    `*[${envLabel}] 코드 이력 확인*`,
    userLine(user),
    '',
    `*${session.title}* (평가 ${session.assessmentId}) · 문제 \`${task.taskId}\`${task.type ? ` (${taskTypeText(task.type)})` : ''}`,
  ];
  if (window.beforeMs != null) lines.push(`• 구간: ${formatKst(window.beforeMs - window.minutes * 60000, { date: false })} ~ ${formatKst(window.beforeMs, { date: false })} (${window.minutes}분)`);
  const shown = versions.filter((v) => inWindow(v.at, window));
  if (shown.length === 0) {
    lines.push('• 해당 구간의 기록이 없습니다');
  } else {
    if (minLines != null) {
      const hits = shown.filter((v) => v.lines != null && v.lines >= minLines);
      lines.push(`• ${minLines}줄 이상: ${hits.length}건`);
    }
    lines.push('');
    // Line counts mean something only for single-file code; lab and multi-file answers live in S3.
    const showLines = SINGLE_FILE_CODE.has(task.type);
    for (const v of shown) {
      const mark = minLines != null && v.lines >= minLines ? ' ✅' : '';
      const size = showLines ? ` — ${v.lines ?? '-'}줄` : '';
      lines.push(`• ${formatKst(v.at, { date: false })} ${sourceText(v.source)} \`${v.id}\`${size}${mark}`);
    }
  }
  if (s3) {
    lines.push('', '*S3 현재 상태*');
    for (const f of s3.folders) {
      lines.push(f.files === 0
        ? `• ${folderText(f.folder)}: 없음`
        : `• ${folderText(f.folder)}: 파일 ${f.files}개, ${f.bytes.toLocaleString('en-US')}바이트, 마지막 ${formatKst(f.lastModified, { date: false })}`);
    }
  }
  return lines.join('\n');
}

const SINGLE_FILE_CODE = new Set(['CODE', 'CODE_WITHOUT_RUN', 'ACTIVITY_CODE']);

// Folders shown in the S3 summary, in this order. `backup` is the lab workspace backup
// (opt/backup/{uuid}/{assessmentId}/{taskId}/{taskId}/), refreshed about every 5 minutes during a lab.
export const S3_FOLDERS = ['submit_answer', 'save', 'run_code', 'backup'];
const FOLDER_KO = { submit_answer: '제출', save: '저장', run_code: '실행·시작 파일', backup: '실습 작업 공간 백업' };

export function folderText(folder) {
  return FOLDER_KO[folder] ?? folder;
}

// Key layout: {prefix}{folder}/{relPath}
export function parseS3Key(key, prefix) {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { folder: rest.slice(0, slash), relPath: rest.slice(slash + 1) };
}

// Current files per folder: count, total bytes, newest upload time.
export function summarizeS3(objects, folders = S3_FOLDERS) {
  return folders.map((folder) => {
    const list = objects.filter((o) => o.folder === folder);
    return {
      folder,
      files: list.length,
      bytes: list.reduce((sum, o) => sum + (o.size || 0), 0),
      lastModified: list.length ? Math.max(...list.map((o) => o.at)) : null,
    };
  });
}
