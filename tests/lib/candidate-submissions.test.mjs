import { test } from 'node:test';
import assert from 'node:assert';
import { parseKst } from '../../scripts/lib/candidate-session.mjs';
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
  isDependencyPath,
  meetsMinLines,
} from '../../scripts/lib/candidate-submissions.mjs';

test('contentSchemaFromVersion builds the opt schema name from the SSM db-version value', () => {
  assert.strictEqual(contentSchemaFromVersion('20261203_1'), 'cp_codepresso_20261203_1');
  assert.strictEqual(contentSchemaFromVersion(' 20260325\n'), 'cp_codepresso_20260325');
});

test('contentSchemaFromVersion rejects values that are not safe to splice into SQL', () => {
  for (const bad of ['', null, '2026120', '20261203; drop table x', 'public', '20261203_']) {
    assert.throws(() => contentSchemaFromVersion(bad), /Unexpected db-version/);
  }
});

test('checkSchemaName accepts only cp_codepresso schema names', () => {
  assert.strictEqual(checkSchemaName('cp_codepresso'), 'cp_codepresso');
  assert.strictEqual(checkSchemaName('cp_codepresso_20261203_1'), 'cp_codepresso_20261203_1');
  assert.throws(() => checkSchemaName('main'));
  assert.throws(() => checkSchemaName('cp_codepresso_x; select 1'));
});

test('parseIdentity accepts any combination of email, user id and uuid', () => {
  assert.deepStrictEqual(parseIdentity({ userId: '24689' }), { userId: 24689 });
  assert.deepStrictEqual(
    parseIdentity({ email: 'a@b.com', uuid: '34D8BEE1-DD76-49CB-852A-0AF3126CE58E' }),
    { email: 'a@b.com', uuid: '34d8bee1-dd76-49cb-852a-0af3126ce58e' },
  );
});

test('parseIdentity rejects a missing or malformed identifier', () => {
  assert.throws(() => parseIdentity({}), /one of --email/);
  assert.throws(() => parseIdentity({ userId: '12a' }), /--user-id/);
  assert.throws(() => parseIdentity({ email: 'nope' }), /--email/);
  assert.throws(() => parseIdentity({ uuid: '1234' }), /--uuid/);
});

const ROW = { id: 24689, uuid: '34d8bee1-dd76-49cb-852a-0af3126ce58e', email: 'sh3023.kim@hd.com' };

test('resolveUser returns the user when every identifier points to it', () => {
  const r = resolveUser({ userId: 24689, email: 'SH3023.kim@hd.com', uuid: ROW.uuid }, [ROW]);
  assert.deepStrictEqual(r.user, ROW);
});

test('resolveUser reports a mismatch when identifiers name different users', () => {
  const other = { id: 23980, uuid: 'f42996b1-a4a3-40d4-8eaa-676228462947', email: 'x@hd.com' };
  assert.strictEqual(resolveUser({ userId: 24689, email: 'x@hd.com' }, [ROW, other]).error, 'IDENTITY_MISMATCH');
  assert.strictEqual(resolveUser({ userId: 24689, email: 'x@hd.com' }, [ROW]).error, 'IDENTITY_MISMATCH');
  assert.strictEqual(resolveUser({ userId: 1 }, []).error, 'USER_NOT_FOUND');
});

test('parseBefore takes the date from the session start for a bare time', () => {
  const start = parseKst('2026-12-04 10:31:19.209');
  assert.strictEqual(parseBefore('11:22', start), parseKst('2026-12-04 11:22:00'));
  assert.strictEqual(parseBefore('9:05:30', start), parseKst('2026-12-04 09:05:30'));
  assert.strictEqual(parseBefore('2026-12-03 23:59', start), parseKst('2026-12-03 23:59:00'));
  assert.throws(() => parseBefore('11시 22분', start), /--before/);
});

test('inWindow keeps versions from N minutes before the cut-off up to the cut-off', () => {
  const before = parseKst('2026-12-04 11:22:00');
  const w = { beforeMs: before, minutes: 10 };
  assert.ok(inWindow(parseKst('2026-12-04 11:17:39'), w));
  assert.ok(inWindow(parseKst('2026-12-04 11:12:00'), w));
  assert.ok(!inWindow(parseKst('2026-12-04 11:11:59'), w));
  assert.ok(!inWindow(parseKst('2026-12-04 11:23:02'), w));
  assert.ok(inWindow(parseKst('2026-12-04 08:00:00'), { beforeMs: null, minutes: 10 }));
});

test('mergeVersions orders every source by time', () => {
  const versions = mergeVersions({
    runs: [{ id: 212416, created_at: '2026-12-04 11:19:39.875', lines: 162, chars: 5051 }],
    coderuns: [{ id: 4390700, created_at: '2026-12-04 11:17:44.1', lines: 140, chars: 4700 }],
    submits: [{ id: 325641, created_at: '2026-12-04 11:51:56.6', lines: 153, chars: 4617 }],
    saved: { id: 59746, updated_at: '2026-12-04 11:25:09.8', lines: 175, chars: 5659 },
  });
  assert.deepStrictEqual(versions.map((v) => v.source), ['coderun', 'run', 'saved', 'submit']);
});

test('summarizeFinal lists the tasks with no submission', () => {
  const tasks = [
    { taskId: 415250, submitCount: 1 },
    { taskId: 415251, submitCount: 0 },
    { taskId: 415252, submitCount: 2 },
  ];
  assert.deepStrictEqual(summarizeFinal(tasks), { total: 3, submitted: 2, missing: [415251] });
});

const USER = { id: 24689, uuid: ROW.uuid, email: ROW.email };
const SESSION = {
  assessmentId: 18878, title: '1교시', status: 'COMPLETED',
  startedAt: parseKst('2026-12-04 08:10:35'), endedAt: parseKst('2026-12-04 09:10:01'),
};

test('buildFinalChat names the missing task and the identity it looked up', () => {
  const text = buildFinalChat({
    user: USER,
    session: SESSION,
    tasks: [
      { taskId: 415250, type: 'MULTIPLE_CHOICE', submitCount: 1, lastAt: parseKst('2026-12-04 08:56:27') },
      { taskId: 415251, type: 'DESCRIPTIVE_QA', submitCount: 0, lastAt: null },
    ],
  });
  assert.match(text, /user_id 24689 · sh3023\.kim@hd\.com/);
  assert.match(text, /2문제 중 \*1문제\*/);
  assert.match(text, /미제출: `415251`/);
  assert.match(text, /`415251` \(서술형\) — \*제출 없음\*/);
  assert.match(text, /`415250` \(객관식\) — 08:56:27 제출$/m);
  assert.doesNotMatch(text, /점수|\d+점|정답|오답/);
});

test('buildHistoryChat shows only the window and marks versions over the line threshold', () => {
  const versions = mergeVersions({
    runs: [
      { id: 212115, created_at: '2026-12-04 10:56:37', lines: 137, chars: 1 },
      { id: 212393, created_at: '2026-12-04 11:17:39', lines: 140, chars: 1 },
      { id: 212400, created_at: '2026-12-04 11:18:00', lines: 100, chars: 1 },
    ],
  });
  const text = buildHistoryChat({
    user: USER,
    session: SESSION,
    task: { taskId: 415652, type: 'CODE' },
    versions,
    window: { beforeMs: parseKst('2026-12-04 11:22:00'), minutes: 10 },
    minLines: 129,
    s3: { folders: summarizeS3([]) },
  });
  assert.match(text, /구간: 11:12:00 ~ 11:22:00 \(10분\)/);
  assert.match(text, /129줄 이상: 1건/);
  assert.match(text, /11:17:39 실행 `212393` — 140줄 ✅/);
  assert.match(text, /11:18:00 실행 `212400` — 100줄$/m);
  assert.doesNotMatch(text, /212115/);
  assert.match(text, /S3 현재 상태\*\n• 제출: 없음\n• 저장: 없음\n• 실행·시작 파일: 없음\n• 실습 작업 공간 백업: 없음$/);
});

const PREFIX = 'opt/custom_assessment/18886/d01a48b7-8b35-4fd3-a7c1-7cfc6da769db/415649/';

test('parseS3Key splits folder and relative path under the task prefix', () => {
  assert.deepStrictEqual(parseS3Key(`${PREFIX}submit_answer/main.py`, PREFIX), { folder: 'submit_answer', relPath: 'main.py' });
  assert.deepStrictEqual(parseS3Key(`${PREFIX}run_code/data/a.txt`, PREFIX), { folder: 'run_code', relPath: 'data/a.txt' });
  assert.strictEqual(parseS3Key(`${PREFIX}submit_answer/`, PREFIX), null);
  assert.strictEqual(parseS3Key('opt/other/x', PREFIX), null);
});

const at = (t) => parseKst(`2026-12-04 ${t}`);

test('summarizeS3 reports each folder as it is now, including empty ones', () => {
  const folders = summarizeS3([
    { folder: 'submit_answer', relPath: 'main.py', at: at('11:52:05'), size: 4617 },
    { folder: 'backup', relPath: 'server.py', at: at('12:56:24'), size: 8250 },
    { folder: 'backup', relPath: 'NOTE.md', at: at('12:21:24'), size: 1167 },
  ]);
  assert.deepStrictEqual(folders, [
    { folder: 'submit_answer', files: 1, bytes: 4617, lastModified: at('11:52:05'), excluded: 0 },
    { folder: 'save', files: 0, bytes: 0, lastModified: null, excluded: 0 },
    { folder: 'run_code', files: 0, bytes: 0, lastModified: null, excluded: 0 },
    { folder: 'backup', files: 2, bytes: 9417, lastModified: at('12:56:24'), excluded: 0 },
  ]);
});

test('buildHistoryChat shows the current S3 state per folder', () => {
  const text = buildHistoryChat({
    user: USER,
    session: SESSION,
    task: { taskId: 415415, type: 'EMBED' },
    versions: [],
    window: { beforeMs: null, minutes: 10 },
    s3: { folders: summarizeS3([
      { folder: 'submit_answer', relPath: 'a.py', at: at('12:28:06'), size: 8318 },
      { folder: 'backup', relPath: 'a.py', at: at('12:56:24'), size: 12000 },
    ]) },
  });
  assert.match(text, /• 제출: 파일 1개, 8,318바이트, 마지막 12:28:06/);
  assert.match(text, /• 저장: 없음/);
  assert.match(text, /• 실습 작업 공간 백업: 파일 1개, 12,000바이트, 마지막 12:56:24/);
  assert.doesNotMatch(text, /`S\d+`/);
});

test('buildHistoryChat leaves out line counts for lab tasks', () => {
  const text = buildHistoryChat({
    user: USER,
    session: SESSION,
    task: { taskId: 415415, type: 'EMBED' },
    versions: mergeVersions({ submits: [{ id: 325527, created_at: '2026-12-04 10:34:44', lines: 2, chars: 10 }] }),
    window: { beforeMs: null, minutes: 10 },
  });
  assert.match(text, /10:34:44 제출 `325527`$/m);
  assert.doesNotMatch(text, /줄|정답|오답/);
});

test('parseBefore moves a bare time to the next day only when the session ran past midnight', () => {
  const start = parseKst('2026-12-04 23:50:00');
  const end = parseKst('2026-12-05 00:50:00');
  assert.strictEqual(parseBefore('00:10', start, end), parseKst('2026-12-05 00:10:00'));
  assert.strictEqual(parseBefore('23:55', start, end), parseKst('2026-12-04 23:55:00'));
  assert.strictEqual(parseBefore('2026-12-04 00:10', start, end), parseKst('2026-12-04 00:10:00'));
  const sameDayEnd = parseKst('2026-12-04 23:59:00');
  assert.strictEqual(parseBefore('00:10', start, sameDayEnd), parseKst('2026-12-04 00:10:00'));
});

test('meetsMinLines never counts a version without a line count', () => {
  assert.strictEqual(meetsMinLines({ lines: null }, 0), false);
  assert.strictEqual(meetsMinLines({ lines: 0 }, 0), true);
  assert.strictEqual(meetsMinLines({ lines: 128 }, 129), false);
  assert.strictEqual(meetsMinLines({ lines: 129 }, 129), true);
  assert.strictEqual(meetsMinLines({ lines: 500 }, undefined), false);
});

test('buildHistoryChat gives no line-threshold count or mark for lab tasks', () => {
  const text = buildHistoryChat({
    user: USER,
    session: SESSION,
    task: { taskId: 415415, type: 'EMBED' },
    versions: mergeVersions({ submits: [{ id: 325527, created_at: '2026-12-04 10:34:44', lines: 300, chars: 10 }] }),
    window: { beforeMs: null, minutes: 10 },
    minLines: 129,
  });
  assert.match(text, /10:34:44 제출 `325527`$/m);
  assert.doesNotMatch(text, /줄 이상|✅/);
});

test('buildHistoryChat count and marks agree when some versions have no line count', () => {
  const text = buildHistoryChat({
    user: USER,
    session: SESSION,
    task: { taskId: 415652, type: 'CODE' },
    versions: mergeVersions({
      runs: [{ id: 1, created_at: '2026-12-04 11:00:00', lines: null, chars: null }, { id: 2, created_at: '2026-12-04 11:01:00', lines: 3, chars: 9 }],
    }),
    window: { beforeMs: null, minutes: 10 },
    minLines: 0,
  });
  assert.match(text, /0줄 이상: 1건/);
  assert.strictEqual((text.match(/✅/g) || []).length, 1);
  assert.match(text, /실행 `1` — -줄$/m);
});

test('isDependencyPath matches installed-dependency folders at any depth only', () => {
  assert.ok(isDependencyPath('node_modules/a/index.js'));
  assert.ok(isDependencyPath('app/.venv/lib/x.py'));
  assert.ok(isDependencyPath('src/__pycache__/m.cpython-311.pyc'));
  assert.ok(!isDependencyPath('src/node_modules_notes.md'));
  assert.ok(!isDependencyPath('server.py'));
});

test('summarizeS3 leaves dependency files out and reports how many', () => {
  const [, , , backup] = summarizeS3([
    { folder: 'backup', relPath: 'server.py', at: at('12:56:24'), size: 100 },
    { folder: 'backup', relPath: 'node_modules/a/index.js', at: at('12:57:00'), size: 5000 },
    { folder: 'backup', relPath: '.venv/lib/b.py', at: at('12:57:00'), size: 5000 },
  ]);
  assert.deepStrictEqual(backup, { folder: 'backup', files: 1, bytes: 100, lastModified: at('12:56:24'), excluded: 2 });
  const text = buildHistoryChat({
    user: USER, session: SESSION, task: { taskId: 415415, type: 'EMBED' }, versions: [],
    window: { beforeMs: null, minutes: 10 }, s3: { folders: [backup] },
  });
  assert.match(text, /• 실습 작업 공간 백업: 파일 1개, 100바이트, 마지막 12:56:24 \(의존성 파일 2개 제외\)$/m);
});
