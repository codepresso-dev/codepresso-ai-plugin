#!/usr/bin/env node
// Automatic PR reviewer — deterministic side (polling, context, posting, scheduling).
// The review itself is done by Claude following skills/pr-review/SKILL.md.
//
//   poll                         Which PRs need a review now (JSON, no LLM)
//   context <pr>                 Incremental diff + my previous comments → files (JSON)
//   file <owner/repo> <ref> <path>  Print one file at a ref (for surrounding code)
//   post <pr> --sha <sha> --body-file <f> [--approve] [--dry-run] | --no-comment   Post review (comment or approval) + mark reviewed
//   tick                         Scheduler entry: work-hours guard → poll → headless claude/omp per PR
//   install-schedule [--agent claude|omp] [--interval N] [--review-timeout N] / uninstall-schedule / status
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { loadConfig } from './lib/config.mjs';
import {
  parsePrRef, prKey, buildMarker, extractMarkerSha, isWithinWorkHours, evaluatePr,
  latestViewerActivity, commitsAfter, wantsPushes, planIncremental, shaProblem, allowsRead,
  buildSearchQueries, SEARCH_GRAPHQL, PR_GRAPHQL, RELATED_GRAPHQL, buildRefsGraphql, extractIssueRefs, collectRelated, isBot, loadState, saveState, recordAttempt,
  recordReviewed, isLockStale, lockStaleMinutes, DEFAULT_REVIEW_TIMEOUT_MINUTES, buildClaudeArgs, quoteWindowsArg,
  buildWindowsLauncher, buildSchtasksXml, buildSchtasksArgs,
  buildCrontab, removeFromCrontab, buildTickShim, TASK_NAME, applyUpdateBranchLine,
  VIEWER_TEAMS_GRAPHQL, hasTeamRequest, pickAgentPath, buildReviewPayload, TARGET_ENV, targetViolation,
  buildOmpArgs, buildOmpPrompt, OMP_ENV, insideDir, prWorkSubdir,
  HEADLESS_CLI_COMMANDS, fileArgsProblem, recordFailure, failingPrs, buildAuthCheckArgs, authCheckProblem,
  approveProblem, localDate, buildReleaseApproveBody,
} from './lib/pr-review.mjs';

const CLI_PATH = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = join(dirname(CLI_PATH), '..');
const HOME_DIR = join(homedir(), '.codepresso');
const WORK_ROOT = join(HOME_DIR, 'pr-review');
const STATE_FILE = join(HOME_DIR, 'pr-review-state.json');
const LOCK_FILE = join(HOME_DIR, 'pr-review.lock');
const GLOBAL_CONFIG = join(HOME_DIR, 'config.json');
const BIN_DIR = join(HOME_DIR, 'bin');
const SHIM_PATH = join(BIN_DIR, 'pr-review-tick.mjs');
const VBS_PATH = join(BIN_DIR, 'pr-review-tick.vbs');
const TASK_XML_PATH = join(BIN_DIR, 'pr-review-task.xml');
const IS_WINDOWS = platform() === 'win32';
const OMP_EXTENSION = join(PLUGIN_ROOT, 'omp', 'pr-review-tools.ts');

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function fail(msg, code = 1) {
  process.stderr.write(`pr-review-cli: ${msg}\n`);
  process.exit(code);
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
}

function log(line) {
  try {
    mkdirSync(join(HOME_DIR, 'logs'), { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    appendFileSync(join(HOME_DIR, 'logs', `pr-review-${day}.log`), `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* logging is best-effort */ }
}

// Global config only: tick runs from the scheduler, not from a project dir.
function reviewConfig() {
  return loadConfig(homedir()).prReview ?? {};
}

function gh(args, opts = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf-8',
    timeout: opts.timeout ?? 60_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function graphql(query, vars) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    args.push(typeof v === 'number' || typeof v === 'boolean' ? '-F' : '-f', `${k}=${v}`);
  }
  return JSON.parse(gh(args)).data;
}

/** Every page of a REST list. Plain page loop: `gh api --slurp` needs a recent gh. */
function ghList(path, maxPages = 30) {
  const all = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page++) {
    const batch = JSON.parse(gh(['api', `${path}${sep}per_page=100&page=${page}`]));
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

/** Pushes to the PR branch ({ after, timestamp }, newest 100), or null when GitHub won't say (deleted fork, no access). */
function fetchPushes(pr) {
  const repo = pr.headRepository?.nameWithOwner;
  if (!repo || !pr.headRefName) return null;
  try {
    const ref = encodeURIComponent(`refs/heads/${pr.headRefName}`);
    return JSON.parse(gh(['api', `repos/${repo}/activity?ref=${ref}&per_page=100`]))
      .map((a) => ({ after: a.after, timestamp: a.timestamp }));
  } catch (err) {
    log(`push history unavailable for ${repo}:${pr.headRefName}: ${err.message}`);
    return null;
  }
}

function block(why) {
  log(`blocked: ${why}`);
  fail(`blocked: ${why}`, 4);
}

/** Headless runs only: refuse a repo/PR other than the one `tick` started this run for. */
function guardTarget(repo, number) {
  const why = targetViolation(process.env[TARGET_ENV], { repo, number });
  if (why) block(why);
}

/**
 * Headless `file`: the target repo, or another repo the PR author can read (a service the PR
 * calls, a shared library). Public repos are fine; for private ones GitHub only answers the
 * permission question when I have push access there, so anything it won't confirm is refused.
 * The review is read by everyone who can read the target repo, not only the PR author: when the
 * target is public, a private repo is refused even if the author can read it.
 */
function guardFileRepo(repo) {
  const target = process.env[TARGET_ENV];
  const why = targetViolation(target, { repo });
  if (!why) return;
  const t = parsePrRef(target);
  if (!t) block(why);
  try {
    if (gh(['api', `repos/${repo}`, '--jq', '.private']).trim() === 'false') return;
    if (gh(['api', `repos/${t.repo}`, '--jq', '.private']).trim() !== 'true') {
      block(`${why} (${t.repo} is public, so a private repo's code would be posted publicly)`);
    }
    const author = gh(['api', `repos/${t.repo}/pulls/${t.number}`, '--jq', '.user.login']).trim();
    const perm = gh(['api', `repos/${repo}/collaborators/${author}/permission`, '--jq', '.permission']).trim();
    if (allowsRead(perm)) return;
    block(`${why} (PR author ${author} has "${perm}" on ${repo})`);
  } catch {
    block(`${why} (could not confirm the PR author can read ${repo})`);
  }
}

/** All work files of one PR. A headless run may read and write only this dir (see buildAllowedTools). */
function prDir(repo, number) {
  return join(WORK_ROOT, ...prWorkSubdir(repo, number).split('/'));
}

function workDir(repo, number, sha) {
  const dir = join(prDir(repo, number), sha.slice(0, 12));
  mkdirSync(dir, { recursive: true });
  return dir;
}

// --- poll ------------------------------------------------------------------

/** My teams, looked up only when some PR asks a team for review (keeps a normal tick at 2 calls). */
function viewerTeams(prs, viewer) {
  if (!hasTeamRequest(prs)) return [];
  try {
    const data = graphql(VIEWER_TEAMS_GRAPHQL, { login: viewer });
    return (data.viewer.organizations?.nodes ?? []).flatMap((o) => (o?.teams?.nodes ?? []).map((t) => t.combinedSlug));
  } catch (err) {
    log(`team lookup failed (needs read:org): ${err.message}`);
    return [];
  }
}

function pollCandidates(cfg, now = new Date()) {
  const state = loadState(STATE_FILE);
  const seen = new Map();
  let viewer = null;
  for (const q of buildSearchQueries()) {
    const data = graphql(SEARCH_GRAPHQL, { q });
    viewer = data.viewer.login;
    for (const pr of data.search.nodes) {
      if (pr?.number) seen.set(prKey(pr.repository.nameWithOwner, pr.number), pr);
    }
  }
  const prs = [...seen.values()];
  const teams = viewerTeams(prs, viewer);
  const results = prs.map((pr) => {
    const opts = { ...cfg, viewerTeams: teams };
    const first = evaluatePr(pr, viewer, state, now, opts);
    // One more call only for PRs close to a review, or whose "no new commits" rests on commit time.
    if (!wantsPushes(first, pr, viewer)) return first;
    const pushes = fetchPushes(pr);
    return pushes ? evaluatePr(pr, viewer, state, now, { ...opts, pushes }) : first;
  });
  return { viewer, results };
}

function cmdPoll() {
  const { viewer, results } = pollCandidates(reviewConfig());
  out({
    viewer,
    eligible: results.filter((r) => r.eligible),
    skipped: results.filter((r) => !r.eligible).map(({ key, reason }) => ({ key, reason })),
  });
}

// --- context -----------------------------------------------------------------

/** How many target-branch commits the PR head is missing. null when GitHub can't compare. */
function behindBy(repo, baseBranch, headSha) {
  try {
    return Number(gh(['api', `repos/${repo}/compare/${baseBranch}...${headSha}`, '--jq', '.behind_by']).trim());
  } catch {
    return null;
  }
}

function fetchPr(ref) {
  const [owner, name] = ref.repo.split('/');
  const data = graphql(PR_GRAPHQL, { owner, name, number: ref.number });
  return { viewer: data.viewer.login, pr: data.repository.pullRequest };
}

function cmdContext(args) {
  const ref = parsePrRef(args[0]);
  if (!ref) fail('usage: context <pr-url | owner/repo#N>', 2);
  guardTarget(ref.repo, ref.number);
  const cfg = reviewConfig();
  const { viewer, pr } = fetchPr(ref);
  const headSha = pr.headRefOid;
  // Manual runs may target any PR, so the base is derived directly instead of via evaluatePr's gates.
  const activity = latestViewerActivity(pr, viewer);
  const commitOids = (pr.commits?.nodes ?? []).map((n) => n.commit?.oid);
  const anchoredOnCommit = activity?.commitOid && commitOids.includes(activity.commitOid);
  const pushes = activity && !anchoredOnCommit ? fetchPushes(pr) : null;
  const ev = evaluatePr(pr, viewer, loadState(STATE_FILE), new Date(),
    { ...cfg, viewerTeams: viewerTeams([pr], viewer), ignoreAttempts: true, pushes });
  ev.baseSha = anchoredOnCommit ? activity.commitOid : null;
  ev.newCommits = activity ? commitsAfter(pr, activity, pushes) : (pr.commits?.nodes ?? []).map((n) => n.commit);
  const dir = workDir(ref.repo, ref.number, headSha);

  // The whole PR is what gets reviewed: a fix that looks right on its own can be wrong
  // next to the rest of the PR. Never truncated; the skill reads it per file when large.
  let fullDiff;
  try {
    fullDiff = gh(['pr', 'diff', String(ref.number), '-R', ref.repo]);
  } catch (err) {
    // GitHub refuses very large diffs. Record why, so `status` shows it instead of a silent give-up.
    const state = loadState(STATE_FILE);
    recordFailure(state, prKey(ref.repo, ref.number), headSha, `gh pr diff failed: ${String(err.stderr || err.message).trim()}`);
    saveState(STATE_FILE, state);
    throw err;
  }
  writeFileSync(join(dir, 'full.diff'), fullDiff);

  // What is new since my last review. A merge of the target branch must not show up as new code.
  const plan = planIncremental({ baseSha: ev.baseSha, headSha, newCommits: ev.newCommits });
  const diffAccept = ['-H', 'Accept: application/vnd.github.diff'];
  let incremental = null;
  if (plan.mode === 'compare') {
    incremental = gh(['api', `repos/${ref.repo}/compare/${ev.baseSha}...${headSha}`, ...diffAccept]);
  } else if (plan.mode === 'per-commit') {
    incremental = plan.commits
      .map((c) => `# commit ${c.oid.slice(0, 12)}\n${gh(['api', `repos/${ref.repo}/commits/${c.oid}`, ...diffAccept])}`)
      .join('\n');
  }
  const incrementalNote = activity ? plan.note : 'I have not commented on this PR yet; incremental.diff lists every commit separately.';
  if (incremental !== null) writeFileSync(join(dir, 'incremental.diff'), incremental);

  // My earlier remarks, so the review can check whether each one was addressed.
  const allInline = ghList(`repos/${ref.repo}/pulls/${ref.number}/comments`);
  const inline = allInline
    .filter((c) => c.user?.login === viewer)
    .map((c) => ({ kind: 'inline', id: c.id, path: c.path, line: c.line ?? c.original_line, body: c.body, at: c.created_at }));
  const strip = (b) => String(b || '').replace(/<!-- codepresso:pr-review[^>]*-->/g, '').trim();
  const reviews = (pr.reviews?.nodes ?? [])
    .filter((r) => r.author?.login === viewer && r.body?.trim())
    .map((r) => ({ kind: extractMarkerSha(r.body) ? 'auto-review' : 'review', body: strip(r.body), at: r.submittedAt }));
  const comments = (pr.comments?.nodes ?? [])
    .filter((c) => c.author?.login === viewer)
    .map((c) => ({ kind: 'comment', body: strip(c.body), at: c.createdAt }));
  const previous = [...inline, ...reviews, ...comments].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-40);

  // The author's own explanations: a finding already answered here must not be posted again.
  const author = pr.author?.login;
  const clip = (b, max = 4000) => (String(b || '').length > max ? `${String(b).slice(0, max)}…(잘림)` : String(b || ''));
  const authorReplies = [
    ...allInline.filter((c) => c.user?.login === author)
      .map((c) => ({ kind: 'inline', path: c.path, line: c.line ?? c.original_line, inReplyTo: c.in_reply_to_id ?? null, body: clip(c.body), at: c.created_at })),
    ...(pr.reviews?.nodes ?? []).filter((r) => r.author?.login === author && r.body?.trim())
      .map((r) => ({ kind: 'review', body: clip(r.body), at: r.submittedAt })),
    ...(pr.comments?.nodes ?? []).filter((c) => c.author?.login === author)
      .map((c) => ({ kind: 'comment', body: clip(c.body), at: c.createdAt })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-60);

  // Other people (not me, not the author, no bots): another reviewer may have settled a point already,
  // e.g. agreed it is out of scope or that it is handled in a follow-up PR.
  const isOther = (u) => u?.login && u.login !== viewer && u.login !== author && !isBot(u);
  const otherComments = [
    ...allInline.filter((c) => isOther(c.user))
      .map((c) => ({ kind: 'inline', by: c.user.login, id: c.id, path: c.path, line: c.line ?? c.original_line, inReplyTo: c.in_reply_to_id ?? null, body: clip(c.body), at: c.created_at })),
    // A teammate's automatic review is another model's judgement, not a person settling a point.
    ...(pr.reviews?.nodes ?? []).filter((r) => isOther(r.author) && r.body?.trim())
      .map((r) => ({ kind: extractMarkerSha(r.body) ? 'auto-review' : 'review', by: r.author.login, body: clip(strip(r.body)), at: r.submittedAt })),
    ...(pr.comments?.nodes ?? []).filter((c) => isOther(c.author))
      .map((c) => ({ kind: extractMarkerSha(c.body) ? 'auto-review' : 'comment', by: c.author.login, body: clip(strip(c.body)), at: c.createdAt })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-60);

  const view = JSON.parse(gh(['pr', 'view', String(ref.number), '-R', ref.repo, '--json', 'commits,body,baseRefName,files']));
  const behind = behindBy(ref.repo, view.baseRefName, headSha);
  const commitsMeta = view.commits ?? [];
  const newOids = new Set((ev.newCommits ?? []).map((c) => c.oid));
  const newCommits = commitsMeta.filter((c) => newOids.has(c.oid))
    .map((c) => ({ oid: c.oid.slice(0, 12), message: c.messageHeadline, at: c.committedDate }));
  const discussion = [view.body, ...previous, ...authorReplies, ...otherComments].map((c) => (typeof c === 'string' ? c : c.body));
  const relatedItems = related(ref, pr, discussion);

  const context = {
    pr: { repo: ref.repo, number: ref.number, url: pr.url, title: pr.title, isDraft: pr.isDraft, headSha },
    today: localDate(),
    viewer,
    eligibleNow: ev.eligible,
    reason: ev.reason,
    baseSha: ev.baseSha ?? null,
    newCommits,
    previousComments: previous,
    prAuthor: author,
    baseBranch: view.baseRefName,
    behindBy: behind,
    prDescription: clip(view.body, 20000),
    authorReplies,
    otherComments,
    relatedItems,
    files: {
      fullDiff: join(dir, 'full.diff'),
      incrementalDiff: incremental !== null ? join(dir, 'incremental.diff') : null,
      reviewBody: join(dir, 'review.md'),
    },
    fullDiffChars: fullDiff.length,
    changedFiles: (view.files ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    note: incrementalNote,
    mode: cfg.mode ?? 'simple',
    postWhenClean: cfg.postWhenClean !== false,
    criteria: cfg.criteria ?? null,
    approve: cfg.approve ?? 'never',
  };
  writeFileSync(join(dir, 'context.json'), JSON.stringify(context, null, 2));
  out(context);
}

/**
 * Follow-up PRs and tickets in this repo: ones that link to this PR, PRs stacked on its branch,
 * and `#N` the discussion names. Best-effort — the review still runs without them.
 */
function related(ref, pr, texts) {
  const [owner, name] = ref.repo.split('/');
  let crossRefs = [];
  let stacked = [];
  let mentioned = [];
  try {
    const sameRepo = pr.headRepository?.nameWithOwner?.toLowerCase() === ref.repo.toLowerCase();
    const data = graphql(RELATED_GRAPHQL, { owner, name, number: ref.number, head: pr.headRefName ?? '', stacked: sameRepo });
    crossRefs = (data.repository.pullRequest?.timelineItems?.nodes ?? []).map((n) => n?.source);
    stacked = data.repository.stacked?.nodes ?? [];
  } catch (err) {
    log(`related lookup failed for ${prKey(ref.repo, ref.number)}: ${String(err.stderr || err.message).trim()}`);
  }
  const numbers = extractIssueRefs(texts, ref.repo, { exclude: ref.number });
  if (numbers.length) {
    let data = null;
    try {
      data = graphql(buildRefsGraphql(numbers), { owner, name });
    } catch (err) {
      // A number that is neither an issue nor a PR makes gh exit non-zero, but the others still come back.
      try { data = JSON.parse(err.stdout).data; } catch { /* nothing usable */ }
      if (!data) log(`mentioned lookup failed for ${prKey(ref.repo, ref.number)}: ${String(err.stderr || err.message).trim()}`);
    }
    mentioned = numbers.map((n) => data?.repository?.[`r${n}`]);
  }
  return collectRelated({ repo: ref.repo, number: ref.number, crossRefs, stacked, mentioned });
}

// --- file ------------------------------------------------------------------

function cmdFile(args) {
  const [repo, ref, path] = args;
  if (!repo || !ref || !path) fail('usage: file <owner/repo> <ref> <path>', 2);
  const badArgs = fileArgsProblem(repo, path);
  if (badArgs) block(badArgs);
  guardFileRepo(repo);
  const safe = path.split('/').map(encodeURIComponent).join('/');
  process.stdout.write(gh(['api', `repos/${repo}/contents/${safe}?ref=${encodeURIComponent(ref)}`,
    '-H', 'Accept: application/vnd.github.raw']));
}

// --- post ------------------------------------------------------------------

function cmdPost(args) {
  const ref = parsePrRef(args[0]);
  const sha = flag(args, '--sha');
  const bodyFile = flag(args, '--body-file');
  if (!ref || !sha) fail('usage: post <pr> --sha <headSha> (--body-file <file> [--approve] [--dry-run] | --no-comment)', 2);
  guardTarget(ref.repo, ref.number);
  const key = prKey(ref.repo, ref.number);

  // The SHA is both the de-dup key and the review's commit_id: a short or foreign SHA would let
  // the same commit be reviewed again, or pin the review to the wrong commit.
  const view = JSON.parse(gh(['pr', 'view', String(ref.number), '-R', ref.repo, '--json', 'author,baseRefName,commits']));
  const badSha = shaProblem(sha, (view.commits ?? []).map((c) => c.oid));
  if (badSha) fail(badSha, 2);

  // Nothing worth posting: only remember the SHA so the next tick does not review it again.
  if (args.includes('--no-comment')) {
    const state = loadState(STATE_FILE);
    recordReviewed(state, key, sha);
    saveState(STATE_FILE, state);
    log(`marked ${key} @ ${sha.slice(0, 12)} (no comment)`);
    out({ posted: false, marked: true, pr: key, sha });
    return;
  }
  if (!bodyFile) fail('--body-file is required unless --no-comment', 2);
  // Headless: the body is whatever file the reviewer names, so text planted in a diff could name
  // ~/.aws/credentials, or another PR's diff, and have it posted. Only this PR's dir holds its body.
  // guardTarget above already tied `ref` to the run's target.
  const ownDir = prDir(ref.repo, ref.number);
  if (process.env[TARGET_ENV] && !insideDir(ownDir, bodyFile)) block(`--body-file outside ${ownDir}: ${bodyFile}`);
  const body = readFileSync(bodyFile, 'utf-8').trim();
  if (!body) fail('review body is empty', 2);
  // Approval is opt-in (prReview.approve) and re-checked against the body, whatever the reviewer asked for.
  const approve = args.includes('--approve');
  if (approve) {
    const why = approveProblem(body, reviewConfig().approve);
    if (why) block(`--approve refused: ${why}`);
  }

  // The comment must open by tagging the PR author; add a polite request when the model left it out.
  const author = view.author?.login;
  const opening = approve
    ? '수정 커밋 확인하고 승인합니다. 남긴 의견은 참고 부탁드립니다!'
    : '수정 커밋 리뷰 코멘트 남겨 드립니다. 확인 부탁드립니다!';
  let tagged = author && !body.startsWith(`@${author}`)
    ? `@${author} 님, ${opening}\n\n${body}`
    : body;
  // The branch-update request is owned here, with the count at post time: the target branch may have moved.
  tagged = applyUpdateBranchLine(tagged, view.baseRefName, behindBy(ref.repo, view.baseRefName, sha));
  const final = `${tagged}\n\n${buildMarker(sha)}\n`;
  if (args.includes('--dry-run')) {
    out({ posted: false, dryRun: true, event: approve ? 'APPROVE' : 'COMMENT', body: final });
    return;
  }
  // REST with commit_id, not `gh pr review`: that pins the review to the head at post time, so a
  // commit pushed while the review ran would count as reviewed and the next tick would skip it.
  const tmp = `${bodyFile}.final.json`;
  writeFileSync(tmp, JSON.stringify(buildReviewPayload(sha, final, approve ? 'APPROVE' : 'COMMENT')));
  gh(['api', '-X', 'POST', `repos/${ref.repo}/pulls/${ref.number}/reviews`, '--input', tmp]);

  const state = loadState(STATE_FILE);
  recordReviewed(state, key, sha);
  saveState(STATE_FILE, state);
  log(`posted ${key} @ ${sha.slice(0, 12)}${approve ? ' (approved)' : ''}`);
  out({ posted: true, approved: approve, pr: key, sha });
}

// --- tick (scheduler entry) ------------------------------------------------

/**
 * stage → opt PR (`prReview.releaseApprove`): approve the head without a review. Pinned to the
 * evaluated SHA like a review. A failure is only logged; the next tick sees no approval and tries again.
 */
function approveReleasePr(cand) {
  const tmp = join(prDir(cand.repo, cand.number), 'release-approve.json');
  try {
    mkdirSync(dirname(tmp), { recursive: true });
    writeFileSync(tmp, JSON.stringify(buildReviewPayload(cand.headSha, buildReleaseApproveBody(cand.headRefName, cand.baseRefName), 'APPROVE')));
    gh(['api', '-X', 'POST', `repos/${cand.repo}/pulls/${cand.number}/reviews`, '--input', tmp]);
    log(`approved ${cand.key} @ ${cand.headSha.slice(0, 12)} (${cand.headRefName} → ${cand.baseRefName}, no review)`);
  } catch (err) {
    log(`${cand.key} @ ${cand.headSha.slice(0, 12)}: release approval failed: ${err.message}`);
  }
}

/** Create-only write, so two ticks starting together cannot both take the lock. */
function acquireLock(now, staleMinutes) {
  mkdirSync(HOME_DIR, { recursive: true });
  const take = () => {
    try {
      writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, at: now.toISOString() }), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  if (take()) return true;
  let lock = null;
  try { lock = JSON.parse(readFileSync(LOCK_FILE, 'utf-8')); } catch { /* unreadable → stale */ }
  if (!isLockStale(lock, now, staleMinutes)) return false;
  rmSync(LOCK_FILE, { force: true });
  return take();
}

/** Kill the reviewer and everything it started (claude.cmd → node → subagents; omp → verifier omp). */
function killTree(pid) {
  try {
    if (IS_WINDOWS) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'pipe' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* already gone */ }
}

/** How to start one headless review: the binary, its args, and extra env for the run. */
function headlessCommand(cand, cfg, dir) {
  if (cfg.agent === 'omp') {
    // The prompt (tool mapping + skill) goes in a file: too long for a command line through cmd.exe.
    const promptFile = join(WORK_ROOT, 'prompts', `${cand.key.replace(/[/#]/g, '_')}.md`);
    mkdirSync(dirname(promptFile), { recursive: true });
    const skillText = readFileSync(join(PLUGIN_ROOT, 'skills', 'pr-review', 'SKILL.md'), 'utf-8');
    writeFileSync(promptFile, buildOmpPrompt({ url: cand.url, skillText, workRoot: dir }));
    const bin = cfg.ompPath || 'omp';
    return {
      bin,
      args: buildOmpArgs({ promptFile, extensionPath: OMP_EXTENSION, model: cfg.ompModel }),
      env: { [OMP_ENV.role]: 'reviewer', [OMP_ENV.node]: process.execPath, [OMP_ENV.omp]: bin, [OMP_ENV.model]: cfg.ompModel ?? '' },
    };
  }
  return {
    bin: cfg.claudePath || 'claude',
    args: buildClaudeArgs(cand.url, {
      mode: cfg.mode, model: cfg.model, cliPath: CLI_PATH, pluginRoot: PLUGIN_ROOT,
      workSubdir: prWorkSubdir(cand.repo, cand.number),
    }),
    env: {},
  };
}

/** One headless review, stopped after `reviewTimeoutMinutes` (default 10). */
function runHeadlessReview(cand, cfg) {
  const agent = cfg.agent === 'omp' ? 'omp' : 'claude';
  // The run's cwd is this PR's dir, so Grep/Glob (Claude) cannot reach other PRs' work files.
  const dir = prDir(cand.repo, cand.number);
  mkdirSync(dir, { recursive: true });
  const { bin, args, env } = headlessCommand(cand, cfg, dir);
  const viaCmd = IS_WINDOWS && /\.(cmd|bat)$/i.test(bin);
  const timeoutMs = (cfg.reviewTimeoutMinutes ?? DEFAULT_REVIEW_TIMEOUT_MINUTES) * 60_000;
  // Every CLI call the reviewer makes inherits this and is held to this one PR (see guardTarget).
  // detached on POSIX makes the child a process-group leader, so killTree can take its children too.
  const opts = { cwd: dir, windowsHide: true, detached: !IS_WINDOWS, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env, [TARGET_ENV]: cand.key } };
  return new Promise((resolve) => {
    let child;
    try {
      child = viaCmd
        ? spawn([bin, ...args].map(quoteWindowsArg).join(' '), { ...opts, shell: true })
        : spawn(bin, args, opts);
    } catch (err) {
      log(`${agent} spawn failed ${cand.key}: ${err.message}`);
      resolve(`spawn failed: ${err.message}`);
      return;
    }
    const keep = (s, d) => (s + d).slice(-2000);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError = null;
    child.stdout.setEncoding('utf-8').on('data', (d) => { stdout = keep(stdout, d); });
    child.stderr.setEncoding('utf-8').on('data', (d) => { stderr = keep(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.on('error', (err) => { spawnError = err; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const status = timedOut ? `timeout after ${timeoutMs / 60_000} min` : `exit=${code}`;
      log(`${agent} ${status} ${cand.key}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}${spawnError ? `\nerror: ${spawnError.message}` : ''}`);
      // Short reason for `status` when nothing was posted; the full output stays in the log.
      const tail = (spawnError?.message || stderr.trim() || stdout.trim()).slice(-300);
      resolve(`${agent} ${status}${tail ? `: ${tail}` : ''}`);
    });
  });
}

async function cmdTick() {
  const cfg = reviewConfig();
  const now = new Date();
  if (cfg.enabled !== true) return;
  if (!isWithinWorkHours(now, cfg.workHours)) return;
  if (!acquireLock(now, lockStaleMinutes(cfg))) { log('tick skipped: previous run still active'); return; }
  try {
    const { results } = pollCandidates(cfg, now);
    // Approvals are one API call each, so they do not use up maxPerRun.
    const approvals = results.filter((r) => r.eligible && r.action === 'approve');
    const eligible = results.filter((r) => r.eligible && r.action === 'review').slice(0, cfg.maxPerRun ?? 3);
    log(`tick: ${results.length} PRs checked, ${approvals.length} to approve, ${eligible.length} to review`);
    for (const cand of approvals) approveReleasePr(cand);
    for (const cand of eligible) {
      const state = loadState(STATE_FILE);
      recordAttempt(state, cand.key, cand.headSha);
      saveState(STATE_FILE, state);
      const startedAt = Date.now();
      const outcome = await runHeadlessReview(cand, cfg);
      const afterState = loadState(STATE_FILE);
      const after = afterState.prs[cand.key];
      const reviewed = after?.reviewedSha === cand.headSha;
      // Keep a more specific reason `context` recorded during this run (e.g. a diff too large for GitHub).
      const contextFailed = after?.lastFailure?.sha === cand.headSha && Date.parse(after.lastFailure.at) >= startedAt;
      if (!reviewed && !contextFailed) {
        recordFailure(afterState, cand.key, cand.headSha, outcome);
        saveState(STATE_FILE, afterState);
      }
      log(`${cand.key} @ ${cand.headSha.slice(0, 12)}: ${reviewed ? 'reviewed' : 'not posted (will retry until maxAttempts)'}`);
    }
    const s = loadState(STATE_FILE);
    s.lastTickAt = now.toISOString();
    saveState(STATE_FILE, s);
  } catch (err) {
    log(`tick error: ${err.message}`);
  } finally {
    rmSync(LOCK_FILE, { force: true });
  }
}

// --- schedule --------------------------------------------------------------

function updateGlobalPrReview(patch) {
  let cfg = {};
  if (existsSync(GLOBAL_CONFIG)) {
    // A file that exists but does not parse holds the user's other settings: never overwrite it.
    try { cfg = JSON.parse(readFileSync(GLOBAL_CONFIG, 'utf-8')); } catch (err) {
      fail(`${GLOBAL_CONFIG} is not valid JSON (${err.message}). Fix it and run again; nothing was changed.`, 3);
    }
  }
  cfg.prReview = { ...(cfg.prReview ?? {}), ...patch };
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(GLOBAL_CONFIG, JSON.stringify(cfg, null, 2));
}

function resolveAgentPath(name) {
  try {
    const found = execFileSync(IS_WINDOWS ? 'where' : 'which', [name], { encoding: 'utf-8' })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return pickAgentPath(found, IS_WINDOWS);
  } catch {
    return null;
  }
}

/**
 * One tiny `claude -p` with the auth the scheduled run will use, before anything is registered.
 * A stale ANTHROPIC_API_KEY in the user's environment wins over the claude.ai login; every tick
 * would then fail with "Invalid API key" and give up after maxAttempts.
 */
function checkClaudeAuth(bin, model) {
  const args = buildAuthCheckArgs(model);
  const opts = { encoding: 'utf-8', timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  const res = IS_WINDOWS && /\.(cmd|bat)$/i.test(bin)
    ? spawnSync([bin, ...args].map(quoteWindowsArg).join(' '), { ...opts, shell: true })
    : spawnSync(bin, args, opts);
  return authCheckProblem(res);
}

function cmdInstallSchedule(args) {
  const cfg = reviewConfig();
  const interval = Number(flag(args, '--interval') ?? cfg.intervalMinutes ?? 10);
  if (!Number.isInteger(interval) || interval < 1 || interval > 59) fail('--interval must be 1..59 minutes', 2);
  const reviewTimeout = Number(flag(args, '--review-timeout') ?? cfg.reviewTimeoutMinutes ?? DEFAULT_REVIEW_TIMEOUT_MINUTES);
  if (!Number.isInteger(reviewTimeout) || reviewTimeout < 1 || reviewTimeout > 60) fail('--review-timeout must be 1..60 minutes', 2);

  mkdirSync(BIN_DIR, { recursive: true });
  writeFileSync(SHIM_PATH, buildTickShim(PLUGIN_ROOT, join(HOME_DIR, 'logs')));

  const agent = flag(args, '--agent') ?? cfg.agent ?? 'claude';
  if (!['claude', 'omp'].includes(agent)) fail('--agent must be claude or omp', 2);
  const pathKey = agent === 'omp' ? 'ompPath' : 'claudePath';
  const agentPath = cfg[pathKey] || resolveAgentPath(agent);
  if (!agentPath) fail(`${agent} CLI not found on PATH. Install it or set prReview.${pathKey}.`, 3);
  // Release approval alone never runs claude, so only a follow-up review needs the auth check.
  if (agent === 'claude' && cfg.followUpReview !== false) {
    const why = checkClaudeAuth(agentPath, cfg.model);
    if (why) {
      const hint = process.env.ANTHROPIC_API_KEY
        ? 'ANTHROPIC_API_KEY is set and is used before the claude.ai login: replace it with a valid key, or remove it from the user environment.'
        : 'Log in once with `claude`, or set a valid ANTHROPIC_API_KEY.';
      fail(`headless claude failed the auth check, nothing was installed: ${why}\n${hint} Then run install-schedule again.`, 5);
    }
  }
  updateGlobalPrReview({
    enabled: true, agent, intervalMinutes: interval, reviewTimeoutMinutes: reviewTimeout, [pathKey]: agentPath,
    activeSince: cfg.activeSince || new Date().toISOString(),
  });

  if (IS_WINDOWS) {
    writeFileSync(VBS_PATH, buildWindowsLauncher(process.execPath, SHIM_PATH));
    // StartBoundary is local wall-clock time without a zone, as Task Scheduler writes it.
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const start = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`;
    writeFileSync(TASK_XML_PATH, `﻿${buildSchtasksXml(VBS_PATH, interval, start)}`, 'utf16le');
    execFileSync('schtasks', buildSchtasksArgs(TASK_XML_PATH), { stdio: 'pipe' });
  } else {
    let existing = '';
    try { existing = execFileSync('crontab', ['-l'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }); } catch { /* no crontab yet */ }
    const next = buildCrontab(existing, {
      nodePath: process.execPath,
      shimPath: SHIM_PATH,
      logPath: join(HOME_DIR, 'logs', 'pr-review-cron.log'),
      pathEnv: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      intervalMinutes: interval,
    });
    mkdirSync(join(HOME_DIR, 'logs'), { recursive: true });
    execFileSync('crontab', ['-'], { input: next });
  }
  out({ installed: true, scheduler: IS_WINDOWS ? 'schtasks' : 'crontab', agent, intervalMinutes: interval, reviewTimeoutMinutes: reviewTimeout, shim: SHIM_PATH, [pathKey]: agentPath });
}

function cmdUninstallSchedule() {
  if (IS_WINDOWS) {
    try { execFileSync('schtasks', ['/Delete', '/F', '/TN', TASK_NAME], { stdio: 'pipe' }); } catch { /* not installed */ }
    rmSync(VBS_PATH, { force: true });
    rmSync(TASK_XML_PATH, { force: true });
  } else {
    let existing = '';
    try { existing = execFileSync('crontab', ['-l'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }); } catch { /* none */ }
    execFileSync('crontab', ['-'], { input: removeFromCrontab(existing) });
  }
  rmSync(SHIM_PATH, { force: true });
  updateGlobalPrReview({ enabled: false });
  out({ uninstalled: true });
}

function cmdStatus() {
  const cfg = reviewConfig();
  let scheduled = false;
  try {
    if (IS_WINDOWS) {
      execFileSync('schtasks', ['/Query', '/TN', TASK_NAME], { stdio: 'pipe' });
      scheduled = true;
    } else {
      scheduled = execFileSync('crontab', ['-l'], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).includes(`# ${TASK_NAME}`);
    }
  } catch { /* not scheduled */ }
  const state = loadState(STATE_FILE);
  out({
    config: cfg,
    scheduled,
    withinWorkHoursNow: isWithinWorkHours(new Date(), cfg.workHours),
    lastTickAt: state.lastTickAt ?? null,
    trackedPrs: Object.keys(state.prs).length,
    failing: failingPrs(state, cfg.maxAttempts ?? 2),
    locked: existsSync(LOCK_FILE),
  });
}

const [cmd, ...rest] = process.argv.slice(2);
// A headless run reaches the CLI through `Bash(node "<cli>" *)`, which allows every command.
if (process.env[TARGET_ENV] && !HEADLESS_CLI_COMMANDS.includes(cmd)) block(`${cmd} is not available in a headless review run`);
try {
  switch (cmd) {
    case 'poll': cmdPoll(); break;
    case 'context': cmdContext(rest); break;
    case 'file': cmdFile(rest); break;
    case 'post': cmdPost(rest); break;
    case 'tick': await cmdTick(); break;
    case 'install-schedule': cmdInstallSchedule(rest); break;
    case 'uninstall-schedule': cmdUninstallSchedule(); break;
    case 'status': cmdStatus(); break;
    default: fail('commands: poll | context | file | post | tick | install-schedule | uninstall-schedule | status', 2);
  }
} catch (err) {
  if (cmd === 'tick') log(`tick fatal: ${err.message}`);
  else fail(String(err.stderr || err.message).trim());
}
