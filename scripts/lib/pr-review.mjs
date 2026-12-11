import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

// Pure helpers for the automatic PR reviewer (scripts/pr-review-cli.mjs).
// Everything here is side-effect free except the state file read/write helpers.

export const MARKER_PREFIX = 'codepresso:pr-review';
export const TASK_NAME = 'codepresso-pr-review';
const STATE_RETENTION_DAYS = 30;

/** `owner/repo#123` — the key used in the state file. */
export function prKey(repo, number) {
  return `${repo}#${number}`;
}

/** Parse a PR URL (`https://github.com/o/r/pull/12`) or `o/r#12` into { repo, number }. */
export function parsePrRef(ref) {
  const s = String(ref || '').trim();
  let m = s.match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
  if (m) return { repo: m[1], number: Number(m[2]) };
  m = s.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
  if (m) return { repo: m[1], number: Number(m[2]) };
  return null;
}

/** Hidden HTML marker appended to every posted review so any machine can tell a SHA was reviewed. */
export function buildMarker(sha) {
  return `<!-- ${MARKER_PREFIX} sha=${sha} -->`;
}

export function extractMarkerSha(body) {
  const m = String(body || '').match(new RegExp(`<!-- ${MARKER_PREFIX} sha=([0-9a-f]{7,40}) -->`));
  return m ? m[1] : null;
}

/** Polite request added when the PR branch is missing commits from its target branch. */
export function buildUpdateBranchLine(baseBranch, behindBy) {
  return `\`${baseBranch}\` 브랜치의 최신 커밋 ${behindBy}개가 이 PR에 반영되어 있지 않습니다. 해당 브랜치 최신화 부탁드립니다!`;
}

/**
 * Insert `line` right after the opening @-mention paragraph (or at the top when there is none),
 * unless the body already asks for a branch update.
 */
export function insertAfterMention(body, line) {
  if (/최신화/.test(body)) return body;
  if (body.startsWith('@')) {
    const cut = body.indexOf('\n\n');
    if (cut === -1) return `${body}\n\n${line}`;
    return `${body.slice(0, cut)}\n\n${line}${body.slice(cut)}`;
  }
  return `${line}\n\n${body}`;
}

function toMinutes(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/**
 * True when `now` (local time) falls inside the configured work window.
 * `end` is exclusive, so 09:00–19:00 stops polling at 19:00.
 */
export function isWithinWorkHours(now, workHours) {
  const days = workHours?.days ?? [1, 2, 3, 4, 5];
  if (!days.includes(now.getDay())) return false;
  const start = toMinutes(workHours?.start ?? '09:00');
  const end = toMinutes(workHours?.end ?? '19:00');
  if (start === null || end === null) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  return cur >= start && cur < end;
}

/**
 * The viewer's latest comment-like activity on a PR: a submitted review
 * (inline comments ride on a review) or a conversation comment.
 * Returns { at, commitOid } or null when the viewer never commented.
 */
export function latestViewerActivity(pr, viewer) {
  const items = [];
  for (const r of pr.reviews?.nodes ?? []) {
    if (r?.author?.login !== viewer || !r.submittedAt || r.state === 'PENDING') continue;
    items.push({ at: r.submittedAt, commitOid: r.commit?.oid ?? null, body: r.body ?? '' });
  }
  for (const c of pr.comments?.nodes ?? []) {
    if (c?.author?.login !== viewer || !c.createdAt) continue;
    items.push({ at: c.createdAt, commitOid: null, body: c.body ?? '' });
  }
  if (items.length === 0) return null;
  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return items[items.length - 1];
}

/** True when the viewer already posted an automatic review for `sha` (marker in any of their bodies). */
export function hasMarkerFor(pr, viewer, sha) {
  const bodies = [
    ...(pr.reviews?.nodes ?? []).filter((r) => r?.author?.login === viewer).map((r) => r.body),
    ...(pr.comments?.nodes ?? []).filter((c) => c?.author?.login === viewer).map((c) => c.body),
  ];
  return bodies.some((b) => extractMarkerSha(b) === sha);
}

/**
 * Commits pushed after the viewer's latest activity.
 * - Anchored on a review: commits after the reviewed commit (position in the list).
 *   Falls back to time when that commit is gone (force-push).
 * - Anchored on a conversation comment: commits whose committedDate is later.
 */
export function commitsAfter(pr, activity) {
  const commits = (pr.commits?.nodes ?? []).map((n) => n.commit).filter(Boolean);
  if (activity.commitOid) {
    const idx = commits.findIndex((c) => c.oid === activity.commitOid);
    if (idx !== -1) return commits.slice(idx + 1);
  }
  const t = Date.parse(activity.at);
  return commits.filter((c) => Date.parse(c.committedDate) > t);
}

/**
 * Decide whether a PR needs an automatic review now.
 * @returns {{ eligible: boolean, reason: string, key: string, headSha?: string, baseSha?: string|null, newCommits?: object[] }}
 */
export function evaluatePr(pr, viewer, state, now, opts = {}) {
  const repo = pr.repository?.nameWithOwner;
  const key = prKey(repo, pr.number);
  const skip = (reason) => ({ eligible: false, reason, key });

  if (pr.state && pr.state !== 'OPEN') return skip('not-open');
  if (pr.isDraft) return skip('draft');
  if (pr.author?.login === viewer) return skip('own-pr');
  if (opts.repos?.length && !opts.repos.includes(repo)) return skip('repo-not-allowed');

  // A team request counts when I am on that team (`opts.viewerTeams` = combinedSlug list).
  const requested = (pr.reviewRequests?.nodes ?? []).some((n) => {
    const r = n?.requestedReviewer;
    return r?.login === viewer || (r?.combinedSlug && (opts.viewerTeams ?? []).includes(r.combinedSlug));
  });
  const reviewed = (pr.reviews?.nodes ?? []).some((r) => r?.author?.login === viewer);
  if (!requested && !reviewed) return skip('not-reviewer');

  const activity = latestViewerActivity(pr, viewer);
  if (!activity) return skip('no-comment');

  const newCommits = commitsAfter(pr, activity);
  if (newCommits.length === 0) return skip('no-new-commits');

  const headSha = pr.headRefOid;
  const entry = state?.prs?.[key];
  if (entry?.reviewedSha === headSha || hasMarkerFor(pr, viewer, headSha)) return skip('already-reviewed');
  // `context` runs inside an attempt `tick` already counted, so it must not count it against itself.
  if (!opts.ignoreAttempts && (entry?.attempts?.[headSha] ?? 0) >= (opts.maxAttempts ?? 2)) return skip('gave-up');

  const newest = Math.max(...newCommits.map((c) => Date.parse(c.committedDate) || 0));
  // Set at install time so the first tick does not flood old PRs with reviews.
  if (opts.activeSince && newest < Date.parse(opts.activeSince)) return skip('before-active-since');

  // Authors often push several fix commits in a row. Wait until the branch is quiet.
  const settleMs = (opts.settleMinutes ?? 10) * 60_000;
  if (now.getTime() - newest < settleMs) return skip('settling');

  return {
    eligible: true,
    reason: 'new-commits-after-comment',
    key,
    repo,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    headSha,
    baseSha: activity.commitOid,
    sinceAt: activity.at,
    newCommits: newCommits.map((c) => ({ oid: c.oid, committedDate: c.committedDate })),
  };
}

/** Search queries: PRs where I'm a pending reviewer, plus PRs I already reviewed (GitHub drops the request once I review). */
export function buildSearchQueries() {
  const base = 'is:pr is:open draft:false archived:false -author:@me';
  return [`${base} review-requested:@me`, `${base} reviewed-by:@me`];
}

const PR_FIELDS = `
  number url title isDraft state headRefOid
  repository { nameWithOwner }
  author { login }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { combinedSlug } } } }
  reviews(last: 50) { nodes { author { login } submittedAt state body commit { oid } } }
  comments(last: 50) { nodes { author { login } createdAt body } }
  commits(last: 100) { nodes { commit { oid committedDate } } }`;

export const SEARCH_GRAPHQL = `
query($q: String!) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 30) {
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

export const PR_GRAPHQL = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${PR_FIELDS} } }
}`;

/** Teams I belong to, as `org/slug` (matches `Team.combinedSlug` in review requests). Needs `read:org`. */
export const VIEWER_TEAMS_GRAPHQL = `
query($login: String!) {
  viewer { organizations(first: 100) { nodes { teams(first: 100, userLogins: [$login]) { nodes { combinedSlug } } } } }
}`;

/** True when any PR asks a team (not a person) for review, so team membership must be looked up. */
export function hasTeamRequest(prs) {
  return prs.some((pr) => (pr?.reviewRequests?.nodes ?? []).some((n) => n?.requestedReviewer?.combinedSlug));
}

// --- State file -----------------------------------------------------------

export function loadState(path) {
  try {
    const s = JSON.parse(readFileSync(path, 'utf-8'));
    return { prs: {}, ...s };
  } catch {
    return { prs: {} };
  }
}

export function saveState(path, state, now = new Date()) {
  const cutoff = now.getTime() - STATE_RETENTION_DAYS * 86_400_000;
  const prs = {};
  for (const [k, v] of Object.entries(state.prs ?? {})) {
    const t = Date.parse(v.updatedAt ?? v.reviewedAt ?? 0);
    if (t >= cutoff) prs[k] = v;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...state, prs }, null, 2), 'utf-8');
  renameSync(tmp, path);
}

export function recordAttempt(state, key, sha, now = new Date()) {
  const entry = state.prs[key] ?? { attempts: {} };
  entry.attempts = { ...(entry.attempts ?? {}), [sha]: (entry.attempts?.[sha] ?? 0) + 1 };
  entry.updatedAt = now.toISOString();
  state.prs[key] = entry;
  return state;
}

export function recordReviewed(state, key, sha, now = new Date()) {
  const entry = state.prs[key] ?? { attempts: {} };
  entry.reviewedSha = sha;
  entry.reviewedAt = now.toISOString();
  entry.updatedAt = entry.reviewedAt;
  state.prs[key] = entry;
  return state;
}

// --- Lock -----------------------------------------------------------------

/** A lock older than `staleMinutes` is treated as left behind by a crashed run. */
export function isLockStale(lock, now, staleMinutes = 60) {
  const t = Date.parse(lock?.at ?? 0);
  return !t || now.getTime() - t > staleMinutes * 60_000;
}

// --- Headless Claude invocation --------------------------------------------

/** Tools the headless reviewer may use. Posting goes through the CLI, so no raw `gh` is allowed. */
export function buildAllowedTools(mode) {
  const tools = [
    'Bash(node *pr-review-cli.mjs*)',
    'Read',
    'Grep',
    'Glob',
    'Write(~/.codepresso/pr-review/**)',
    'Agent',
  ];
  if (mode === 'workflow') tools.push('Workflow');
  return tools;
}

export function buildClaudeArgs(url, { mode = 'simple', model = null } = {}) {
  const args = ['-p', `/codepresso:pr-review ${url} --auto`, '--allowedTools', ...buildAllowedTools(mode)];
  if (model) args.push('--model', model);
  return args;
}

/**
 * Pick the claude binary from `where`/`which` output. On Windows npm installs list an
 * extensionless sh script first (`...\npm\claude`), which spawnSync cannot start (ENOENT),
 * so prefer .exe, then .cmd, and never return an extensionless path.
 */
export function pickClaudePath(found, isWindows) {
  if (!isWindows) return found[0] ?? null;
  return found.find((p) => /\.exe$/i.test(p)) ?? found.find((p) => /\.cmd$/i.test(p)) ?? null;
}

/** REST payload for a COMMENT review pinned to the reviewed SHA (not whatever the head is at post time). */
export function buildReviewPayload(sha, body) {
  return { commit_id: sha, event: 'COMMENT', body };
}

// --- OS scheduler ----------------------------------------------------------

/** Windows: a .vbs launcher runs node with a hidden window so no console flashes every tick. */
export function buildWindowsLauncher(nodePath, shimPath) {
  const q = (s) => s.replace(/"/g, '""');
  return `CreateObject("WScript.Shell").Run """${q(nodePath)}"" ""${q(shimPath)}"" tick", 0, False\r\n`;
}

export function buildSchtasksArgs(vbsPath, intervalMinutes) {
  return ['/Create', '/F', '/TN', TASK_NAME, '/SC', 'MINUTE', '/MO', String(intervalMinutes),
    '/TR', `wscript.exe "${vbsPath}"`];
}

/** POSIX: replace any previous codepresso line and append a fresh one. Work hours are enforced by `tick` itself. */
export function buildCrontab(existing, { nodePath, shimPath, logPath, pathEnv, intervalMinutes }) {
  const kept = String(existing || '')
    .split('\n')
    .filter((l) => l.trim() && !l.includes(`# ${TASK_NAME}`));
  const line = `*/${intervalMinutes} * * * * PATH="${pathEnv}" "${nodePath}" "${shimPath}" tick >> "${logPath}" 2>&1 # ${TASK_NAME}`;
  return [...kept, line].join('\n') + '\n';
}

export function removeFromCrontab(existing) {
  const kept = String(existing || '').split('\n').filter((l) => l.trim() && !l.includes(`# ${TASK_NAME}`));
  return kept.length ? kept.join('\n') + '\n' : '';
}

/**
 * Stable entry for the OS scheduler. Plugin updates install into a new
 * versioned dir and delete the old one, so the shim looks up the current
 * install on every tick and falls back to the path known at install time.
 */
export function buildTickShim(fallbackRoot) {
  return `// Generated by codepresso pr-review install-schedule. Safe to delete with uninstall-schedule.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const FALLBACK_ROOT = ${JSON.stringify(fallbackRoot)};

function currentRoot() {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const installed = JSON.parse(readFileSync(join(dir, 'plugins', 'installed_plugins.json'), 'utf-8'));
    for (const [name, entries] of Object.entries(installed.plugins || {})) {
      if (!name.startsWith('codepresso@')) continue;
      const p = entries?.[0]?.installPath;
      if (p && existsSync(join(p, 'scripts', 'pr-review-cli.mjs'))) return p;
    }
  } catch {}
  return FALLBACK_ROOT;
}

await import(pathToFileURL(join(currentRoot(), 'scripts', 'pr-review-cli.mjs')).href);
`;
}
