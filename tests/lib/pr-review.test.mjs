import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  parsePrRef, buildMarker, extractMarkerSha, isWithinWorkHours, latestViewerActivity,
  commitsAfter, evaluatePr, loadState, saveState, recordAttempt, recordReviewed,
  isLockStale, buildClaudeArgs, buildUpdateBranchLine, insertAfterMention, buildCrontab, removeFromCrontab, buildWindowsLauncher, TASK_NAME,
  hasTeamRequest, pickAgentPath, buildReviewPayload, approveProblem, APPROVE_POLICIES, applyUpdateBranchLine, targetViolation, TARGET_ENV,
  buildSchtasksXml, buildSchtasksArgs, hasMarkerFor, buildTickShim,
  headAt, pushedAt, wantsPushes, planIncremental, shaProblem, allowsRead, buildAllowedTools,
  quoteWindowsArg, lockStaleMinutes, buildOmpArgs, buildOmpPrompt, buildOmpVerifyPrompt, insideDir, OMP_TOOLS, OMP_CLI_COMMANDS, prWorkSubdir,
  resolveWorkFile, compileSearchPattern, MAX_SEARCH_PATTERN,
  hasViewerComment, fileArgsProblem, HEADLESS_CLI_COMMANDS, recordFailure, failingPrs,
  buildAuthCheckArgs, authCheckProblem, localDate,
  extractIssueRefs, collectRelated, buildRefsGraphql, isBot,
  isReleasePr, branchMatches, approvedAt, buildReleaseApproveBody,
} from '../../scripts/lib/pr-review.mjs';

const ME = 'me';
const NOW = new Date('2026-12-09T12:00:00+09:00'); // Wednesday

function makePr(overrides = {}) {
  return {
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
    title: 'Fix things',
    isDraft: false,
    state: 'OPEN',
    headRefOid: 'ccc3333',
    repository: { nameWithOwner: 'acme/app' },
    author: { login: 'alice' },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [{ author: { login: ME }, submittedAt: '2026-12-09T01:00:00Z', state: 'COMMENTED', body: 'see inline', commit: { oid: 'aaa1111' } }] },
    comments: { nodes: [] },
    commits: { nodes: [
      { commit: { oid: 'aaa1111', committedDate: '2026-12-09T00:30:00Z' } },
      { commit: { oid: 'bbb2222', committedDate: '2026-12-09T01:30:00Z' } },
      { commit: { oid: 'ccc3333', committedDate: '2026-12-09T02:00:00Z' } },
    ] },
    ...overrides,
  };
}

describe('parsePrRef', () => {
  it('parses URLs and short refs', () => {
    assert.deepEqual(parsePrRef('https://github.com/acme/app/pull/12'), { repo: 'acme/app', number: 12 });
    assert.deepEqual(parsePrRef('https://github.com/acme/app/pull/12/files'), { repo: 'acme/app', number: 12 });
    assert.deepEqual(parsePrRef('acme/app#3'), { repo: 'acme/app', number: 3 });
    assert.equal(parsePrRef('nope'), null);
  });
});

describe('marker', () => {
  it('roundtrips the reviewed SHA', () => {
    assert.equal(extractMarkerSha(`hello\n\n${buildMarker('abcdef1234')}`), 'abcdef1234');
    assert.equal(extractMarkerSha('no marker'), null);
  });
});

describe('isWithinWorkHours', () => {
  const wh = { days: [1, 2, 3, 4, 5], start: '09:00', end: '19:00' };
  it('accepts weekday office hours, end exclusive', () => {
    assert.equal(isWithinWorkHours(new Date(2026, 11, 9, 9, 0), wh), true);
    assert.equal(isWithinWorkHours(new Date(2026, 11, 9, 18, 59), wh), true);
    assert.equal(isWithinWorkHours(new Date(2026, 11, 9, 19, 0), wh), false);
    assert.equal(isWithinWorkHours(new Date(2026, 11, 9, 8, 59), wh), false);
  });
  it('rejects weekends', () => {
    assert.equal(isWithinWorkHours(new Date(2026, 11, 12, 10, 0), wh), false); // Saturday
  });
});

describe('localDate', () => {
  it('formats the local date, zero-padded', () => {
    assert.equal(localDate(new Date(2026, 0, 5, 10, 0)), '2026-01-05');
  });
  it('uses local time, not UTC', () => {
    assert.equal(localDate(new Date(2026, 11, 15, 0, 30)), '2026-12-15');
  });
});

describe('latestViewerActivity / commitsAfter', () => {
  it('ignores pending reviews and other people', () => {
    const pr = makePr({
      reviews: { nodes: [
        { author: { login: ME }, submittedAt: null, state: 'PENDING', commit: { oid: 'ccc3333' } },
        { author: { login: 'bob' }, submittedAt: '2026-12-09T05:00:00Z', state: 'COMMENTED', commit: { oid: 'ccc3333' } },
      ] },
    });
    assert.equal(latestViewerActivity(pr, ME), null);
  });

  it('uses commit position when anchored on a review', () => {
    const pr = makePr();
    const act = latestViewerActivity(pr, ME);
    assert.deepEqual(commitsAfter(pr, act).map((c) => c.oid), ['bbb2222', 'ccc3333']);
  });

  it('falls back to time when the reviewed commit was force-pushed away', () => {
    const pr = makePr();
    const act = { at: '2026-12-09T01:45:00Z', commitOid: 'gone999' };
    assert.deepEqual(commitsAfter(pr, act).map((c) => c.oid), ['ccc3333']);
  });

  it('uses time for a conversation comment newer than the review', () => {
    const pr = makePr({ comments: { nodes: [{ author: { login: ME }, createdAt: '2026-12-09T01:45:00Z', body: 'one more' }] } });
    const act = latestViewerActivity(pr, ME);
    assert.equal(act.commitOid, null);
    assert.deepEqual(commitsAfter(pr, act).map((c) => c.oid), ['ccc3333']);
  });
});

describe('evaluatePr', () => {
  const opts = { settleMinutes: 10, maxAttempts: 2 };

  it('is eligible after fix commits on a PR I reviewed', () => {
    const r = evaluatePr(makePr(), ME, { prs: {} }, NOW, opts);
    assert.equal(r.eligible, true);
    assert.equal(r.baseSha, 'aaa1111');
    assert.equal(r.headSha, 'ccc3333');
    assert.equal(r.newCommits.length, 2);
  });

  it('skips drafts, own PRs, closed PRs', () => {
    assert.equal(evaluatePr(makePr({ isDraft: true }), ME, { prs: {} }, NOW, opts).reason, 'draft');
    assert.equal(evaluatePr(makePr({ author: { login: ME } }), ME, { prs: {} }, NOW, opts).reason, 'own-pr');
    assert.equal(evaluatePr(makePr({ state: 'MERGED' }), ME, { prs: {} }, NOW, opts).reason, 'not-open');
  });

  it('requires me to be a reviewer who commented', () => {
    const notReviewer = makePr({ reviews: { nodes: [] }, comments: { nodes: [{ author: { login: ME }, createdAt: '2026-12-09T01:00:00Z', body: 'drive-by' }] } });
    assert.equal(evaluatePr(notReviewer, ME, { prs: {} }, NOW, opts).reason, 'not-reviewer');
    const requestedNoComment = makePr({ reviews: { nodes: [] }, reviewRequests: { nodes: [{ requestedReviewer: { login: ME } }] } });
    assert.equal(evaluatePr(requestedNoComment, ME, { prs: {} }, NOW, opts).reason, 'no-comment');
  });

  it('does not count an approval with no body or inline comments as a comment', () => {
    const approve = (extra = {}) => ({ author: { login: ME }, submittedAt: '2026-12-09T01:00:00Z', state: 'APPROVED', body: '', commit: { oid: 'aaa1111' }, comments: { totalCount: 0 }, ...extra });
    const approvedOnly = makePr({ reviews: { nodes: [approve()] } });
    assert.equal(hasViewerComment(approvedOnly, ME), false);
    assert.equal(evaluatePr(approvedOnly, ME, { prs: {} }, NOW, opts).reason, 'no-comment');
    // Inline-only reviews have an empty body too; they are comments.
    const inlineOnly = makePr({ reviews: { nodes: [approve({ state: 'COMMENTED', comments: { totalCount: 2 } })] } });
    assert.equal(hasViewerComment(inlineOnly, ME), true);
    assert.equal(evaluatePr(inlineOnly, ME, { prs: {} }, NOW, opts).eligible, true);
    assert.equal(hasViewerComment(makePr({ reviews: { nodes: [approve({ body: 'LGTM, one nit' })] } }), ME), true);
  });

  it('counts new commits from an approval that came after my comment', () => {
    const pr = makePr({ reviews: { nodes: [
      { author: { login: ME }, submittedAt: '2026-12-09T01:00:00Z', state: 'COMMENTED', body: 'please fix', commit: { oid: 'aaa1111' } },
      { author: { login: ME }, submittedAt: '2026-12-09T03:00:00Z', state: 'APPROVED', body: '', commit: { oid: 'ccc3333' }, comments: { totalCount: 0 } },
    ] } });
    assert.equal(evaluatePr(pr, ME, { prs: {} }, NOW, opts).reason, 'no-new-commits');
  });

  it('counts a review request to a team I am on', () => {
    const teamRequested = makePr({
      reviews: { nodes: [] },
      reviewRequests: { nodes: [{ requestedReviewer: { combinedSlug: 'acme/backend' } }] },
      comments: { nodes: [{ author: { login: ME }, createdAt: '2026-12-09T01:00:00Z', body: 'please fix' }] },
    });
    assert.equal(hasTeamRequest([teamRequested]), true);
    assert.equal(hasTeamRequest([makePr()]), false);
    assert.equal(evaluatePr(teamRequested, ME, { prs: {} }, NOW, { ...opts, viewerTeams: ['acme/backend'] }).eligible, true);
    assert.equal(evaluatePr(teamRequested, ME, { prs: {} }, NOW, { ...opts, viewerTeams: ['acme/frontend'] }).reason, 'not-reviewer');
    assert.equal(evaluatePr(teamRequested, ME, { prs: {} }, NOW, opts).reason, 'not-reviewer');
  });

  it('skips when nothing was pushed after my comment', () => {
    const pr = makePr({ reviews: { nodes: [{ author: { login: ME }, submittedAt: '2026-12-09T03:00:00Z', state: 'COMMENTED', commit: { oid: 'ccc3333' } }] } });
    assert.equal(evaluatePr(pr, ME, { prs: {} }, NOW, opts).reason, 'no-new-commits');
  });

  it('waits while the author may still be pushing', () => {
    const soon = new Date(Date.parse('2026-12-09T02:05:00Z'));
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, soon, opts).reason, 'settling');
  });

  it('never reviews the same head twice (state or marker) and gives up after maxAttempts', () => {
    const key = 'acme/app#7';
    assert.equal(evaluatePr(makePr(), ME, { prs: { [key]: { reviewedSha: 'ccc3333' } } }, NOW, opts).reason, 'already-reviewed');
    const marked = makePr({ comments: { nodes: [{ author: { login: ME }, createdAt: '2026-12-09T00:10:00Z', body: buildMarker('ccc3333') }] } });
    assert.equal(evaluatePr(marked, ME, { prs: {} }, NOW, opts).reason, 'already-reviewed');
    assert.equal(evaluatePr(makePr(), ME, { prs: { [key]: { attempts: { ccc3333: 2 } } } }, NOW, opts).reason, 'gave-up');
  });

  it('lets the attempt tick just counted run (context ignores attempts)', () => {
    // tick: poll sees 1 failed attempt → still eligible → records the 2nd → context re-evaluates.
    const state = { prs: {} };
    recordAttempt(state, 'acme/app#7', 'ccc3333', NOW);
    assert.equal(evaluatePr(makePr(), ME, state, NOW, opts).eligible, true);
    recordAttempt(state, 'acme/app#7', 'ccc3333', NOW);
    assert.equal(evaluatePr(makePr(), ME, state, NOW, opts).reason, 'gave-up');
    assert.equal(evaluatePr(makePr(), ME, state, NOW, { ...opts, ignoreAttempts: true }).eligible, true);
    // maxAttempts 1: the only attempt must still be able to post.
    const once = recordAttempt({ prs: {} }, 'acme/app#7', 'ccc3333', NOW);
    assert.equal(evaluatePr(makePr(), ME, once, NOW, { ...opts, maxAttempts: 1, ignoreAttempts: true }).eligible, true);
  });

  it('ignores backlog older than activeSince', () => {
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, NOW, { ...opts, activeSince: '2026-12-09T03:00:00Z' }).reason, 'before-active-since');
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, NOW, { ...opts, activeSince: '2026-12-09T01:00:00Z' }).eligible, true);
  });

  it('honours the repo allowlist', () => {
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, NOW, { ...opts, repos: ['acme/other'] }).reason, 'repo-not-allowed');
  });
});

describe('release PR approval (stage → opt)', () => {
  const opts = { settleMinutes: 10, maxAttempts: 2, releaseApprove: true };
  const requestMe = { reviewRequests: { nodes: [{ requestedReviewer: { login: ME } }] } };
  const release = (o = {}) => makePr({ headRefName: 'stage', baseRefName: 'main', reviews: { nodes: [] }, ...requestMe, ...o });

  it('matches common stage → production branch names', () => {
    assert.equal(isReleasePr({ headRefName: 'stage', baseRefName: 'opt' }), true);
    assert.equal(isReleasePr({ headRefName: 'release', baseRefName: 'main' }), true);
    assert.equal(isReleasePr({ headRefName: 'release/2.64.0', baseRefName: 'master' }), true);
    assert.equal(isReleasePr({ headRefName: 'feature/x', baseRefName: 'main' }), false);
    assert.equal(isReleasePr({ headRefName: 'stage', baseRefName: 'develop' }), false);
    assert.equal(branchMatches('release-notes', 'release/*'), false);
    assert.equal(branchMatches(undefined, 'stage'), false);
  });

  it('approves without a review when I am asked to review', () => {
    const r = evaluatePr(release(), ME, { prs: {} }, NOW, opts);
    assert.equal(r.eligible, true);
    assert.equal(r.action, 'approve');
    assert.equal(r.headSha, 'ccc3333');
    assert.equal(r.baseRefName, 'main');
  });

  it('counts a team request when I am on that team', () => {
    const pr = release({ reviewRequests: { nodes: [{ requestedReviewer: { combinedSlug: 'acme/backend' } }] } });
    assert.equal(evaluatePr(pr, ME, { prs: {} }, NOW, { ...opts, viewerTeams: ['acme/backend'] }).action, 'approve');
  });

  it('skips when not asked, or already approved at the head', () => {
    assert.equal(evaluatePr(release({ reviewRequests: { nodes: [] } }), ME, { prs: {} }, NOW, opts).reason, 'release-not-requested');
    const approved = release({ reviews: { nodes: [{ author: { login: ME }, state: 'APPROVED', submittedAt: '2026-12-09T02:10:00Z', body: '', commit: { oid: 'ccc3333' } }] } });
    assert.equal(approvedAt(approved, ME, 'ccc3333'), true);
    assert.equal(evaluatePr(approved, ME, { prs: {} }, NOW, opts).reason, 'release-approved');
    const stale = release({ reviews: { nodes: [{ author: { login: ME }, state: 'APPROVED', submittedAt: '2026-12-09T01:10:00Z', body: '', commit: { oid: 'bbb2222' } }] } });
    assert.equal(evaluatePr(stale, ME, { prs: {} }, NOW, opts).action, 'approve', 'a new push needs a new approval');
  });

  it('never follow-up reviews a release PR when on; reviews it as before when off', () => {
    const commented = makePr({ headRefName: 'stage', baseRefName: 'main' });
    assert.equal(evaluatePr(commented, ME, { prs: {} }, NOW, opts).reason, 'release-not-requested');
    assert.equal(evaluatePr(commented, ME, { prs: {} }, NOW, { ...opts, releaseApprove: false }).action, 'review');
    assert.equal(evaluatePr(release(), ME, { prs: {} }, NOW, { settleMinutes: 10 }).reason, 'no-comment', 'off by default');
  });

  it('skips follow-up reviews when only release approval is on', () => {
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, NOW, { ...opts, followUpReview: false }).reason, 'follow-up-off');
  });

  it('approval body names the branches', () => {
    assert.equal(buildReleaseApproveBody('stage', 'main'), '`stage` → `main` 배포 PR이라 리뷰 없이 자동 승인합니다.');
  });
});

describe('push history', () => {
  const pushes = [
    { after: 'aaa1111', timestamp: '2026-12-09T00:31:00Z' },
    { after: 'bbb2222', timestamp: '2026-12-09T01:40:00Z' }, // made 01:30, pushed after my 01:35 comment
    { after: 'ccc3333', timestamp: '2026-12-09T02:50:00Z' }, // made 02:00, pushed 02:50
  ];
  const commented = (at) => makePr({ reviews: { nodes: [] }, reviewRequests: { nodes: [{ requestedReviewer: { login: ME } }] },
    comments: { nodes: [{ author: { login: ME }, createdAt: at, body: 'please fix' }] } });

  it('finds the head as of a time and when a SHA was pushed', () => {
    assert.equal(headAt(pushes, '2026-12-09T01:35:00Z'), 'aaa1111');
    assert.equal(headAt(pushes, '2026-12-09T00:00:00Z'), null);
    assert.equal(headAt([{ after: '0000000000000000000000000000000000000000', timestamp: '2026-12-09T00:00:00Z' }], '2026-12-09T01:00:00Z'), null);
    assert.equal(pushedAt(pushes, 'ccc3333'), Date.parse('2026-12-09T02:50:00Z'));
    assert.equal(pushedAt(pushes, 'nope'), null);
  });

  it('counts a commit made before my comment but pushed after it', () => {
    const pr = commented('2026-12-09T01:35:00Z');
    const act = latestViewerActivity(pr, ME);
    assert.deepEqual(commitsAfter(pr, act).map((c) => c.oid), ['ccc3333']); // commit time misses bbb2222
    assert.deepEqual(commitsAfter(pr, act, pushes).map((c) => c.oid), ['bbb2222', 'ccc3333']);
  });

  it('settles on push time, not commit time', () => {
    const at = new Date('2026-12-09T02:55:00Z'); // 55 min after ccc3333 was made, 5 min after it was pushed
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, at, { settleMinutes: 10 }).eligible, true);
    assert.equal(evaluatePr(makePr(), ME, { prs: {} }, at, { settleMinutes: 10, pushes }).reason, 'settling');
  });

  it('asks for push history only when it can change the answer', () => {
    const near = evaluatePr(makePr(), ME, { prs: {} }, NOW, {});
    assert.equal(wantsPushes(near, makePr(), ME), true);
    assert.equal(wantsPushes({ reason: 'already-reviewed' }, makePr(), ME), false);
    // "no new commits" after a review on a commit still in the PR is certain; after a comment it is not.
    const reviewedHead = makePr({ reviews: { nodes: [{ author: { login: ME }, submittedAt: '2026-12-09T03:00:00Z', state: 'COMMENTED', commit: { oid: 'ccc3333' } }] } });
    assert.equal(wantsPushes({ reason: 'no-new-commits' }, reviewedHead, ME), false);
    assert.equal(wantsPushes({ reason: 'no-new-commits' }, commented('2026-12-09T03:00:00Z'), ME), true);
  });
});

describe('incremental diff plan', () => {
  const c = (oid, parents = 1) => ({ oid, parents: { totalCount: parents } });
  it('compares from the reviewed commit when no target-branch merge came after it', () => {
    assert.equal(planIncremental({ baseSha: 'a', headSha: 'c', newCommits: [c('b'), c('c')] }).mode, 'compare');
  });
  it('lists own commits one by one and leaves merges out', () => {
    const plan = planIncremental({ baseSha: 'a', headSha: 'd', newCommits: [c('b'), c('m', 2), c('d')] });
    assert.equal(plan.mode, 'per-commit');
    assert.deepEqual(plan.commits.map((x) => x.oid), ['b', 'd']);
    assert.match(plan.note, /1 merge commit/);
  });
  it('handles a comment anchor, merge-only pushes and long histories', () => {
    assert.equal(planIncremental({ baseSha: null, headSha: 'c', newCommits: [c('c')] }).mode, 'per-commit');
    assert.equal(planIncremental({ baseSha: 'a', headSha: 'm', newCommits: [c('m', 2)] }).mode, 'none');
    assert.equal(planIncremental({ baseSha: 'a', headSha: 'a', newCommits: [] }).mode, 'none');
    const many = Array.from({ length: 35 }, (_, i) => c(`x${i}`));
    const plan = planIncremental({ baseSha: null, headSha: 'x34', newCommits: many });
    assert.equal(plan.commits.length, 30);
    assert.equal(plan.commits[0].oid, 'x5');
  });
});

describe('post guards', () => {
  const full = 'c'.repeat(40);
  it('needs the full SHA of a commit in the PR', () => {
    assert.equal(shaProblem(full, ['a'.repeat(40), full]), null);
    assert.match(shaProblem('ccc3333', [full]), /40-character/);
    assert.match(shaProblem('d'.repeat(40), [full]), /not a commit of this PR/);
  });
  it('treats every GitHub role but none as able to read', () => {
    for (const p of ['admin', 'maintain', 'write', 'triage', 'read']) assert.equal(allowsRead(p), true, p);
    assert.equal(allowsRead('none'), false);
    assert.equal(allowsRead(''), false);
  });
});

describe('file argument guard', () => {
  it('accepts a plain repo and file path', () => {
    assert.equal(fileArgsProblem('acme/app', 'src/a.ts'), null);
    assert.equal(fileArgsProblem('acme/my.app-2', '.github/workflows/ci.yml'), null);
  });
  it('refuses paths that climb out of the repo through the REST path', () => {
    for (const p of ['../../../acme/secret/contents/x', 'src/../../../x', './a', 'a//b', '/a', 'a/', 'src\\..\\..\\x']) {
      assert.match(fileArgsProblem('acme/app', p), /path must be/, p);
    }
  });
  it('refuses a repo that is not owner/repo', () => {
    for (const r of ['acme/app/../../other/x', 'acme', '../x', 'acme/..', 'acme/app?x=1']) {
      assert.match(fileArgsProblem(r, 'a.ts'), /repo must be/, r);
    }
  });
});

describe('install-schedule auth check', () => {
  it('calls claude headless with the run\'s settings flags', () => {
    assert.deepEqual(buildAuthCheckArgs(), ['-p', 'Reply with OK only.', '--setting-sources', '', '--strict-mcp-config']);
    assert.deepEqual(buildAuthCheckArgs('sonnet').slice(-2), ['--model', 'sonnet']);
  });
  it('passes only on exit 0 with output, and reports why otherwise', () => {
    assert.equal(authCheckProblem({ status: 0, stdout: 'OK\n', stderr: '' }), null);
    assert.equal(authCheckProblem({ status: 1, stdout: 'Invalid API key · Fix external API key\n', stderr: '' }), 'Invalid API key · Fix external API key');
    assert.equal(authCheckProblem({ status: 0, stdout: '', stderr: '' }), 'exit=0');
    assert.equal(authCheckProblem({ error: Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' }) }), 'timed out');
    assert.equal(authCheckProblem({ status: 1, stdout: 'x'.repeat(1000), stderr: '' }).length, 300);
  });
});

describe('headless CLI commands', () => {
  it('allows only context, file and post, the same set as the OMP reviewer', () => {
    assert.deepEqual(HEADLESS_CLI_COMMANDS, ['context', 'file', 'post']);
    assert.deepEqual(OMP_CLI_COMMANDS.reviewer, HEADLESS_CLI_COMMANDS);
    for (const c of ['poll', 'tick', 'install-schedule', 'uninstall-schedule', 'status']) assert.equal(HEADLESS_CLI_COMMANDS.includes(c), false, c);
  });
});

describe('state file', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'cp-prr-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  it('records attempts and reviews, prunes entries older than 30 days', () => {
    const path = join(tmp, 'state.json');
    const s = loadState(path);
    recordAttempt(s, 'a/b#1', 'sha1', NOW);
    recordAttempt(s, 'a/b#1', 'sha1', NOW);
    recordReviewed(s, 'a/b#1', 'sha1', NOW);
    s.prs['old/x#1'] = { updatedAt: '2026-10-01T00:00:00Z' };
    saveState(path, s, NOW);
    const back = loadState(path);
    assert.equal(back.prs['a/b#1'].attempts.sha1, 2);
    assert.equal(back.prs['a/b#1'].reviewedSha, 'sha1');
    assert.equal(back.prs['old/x#1'], undefined);
  });

  it('lists failed attempts for status until the SHA is reviewed', () => {
    const s = { prs: {} };
    recordAttempt(s, 'a/b#1', 'sha1', NOW);
    recordFailure(s, 'a/b#1', 'sha1', 'gh pr diff failed: HTTP 406', NOW);
    assert.deepEqual(failingPrs(s, 2), [{ pr: 'a/b#1', sha: 'sha1', attempts: 1, gaveUp: false, reason: 'gh pr diff failed: HTTP 406', at: NOW.toISOString() }]);
    recordAttempt(s, 'a/b#1', 'sha1', NOW);
    assert.equal(failingPrs(s, 2)[0].gaveUp, true);
    assert.equal(recordFailure({ prs: {} }, 'a/b#2', 's', 'x'.repeat(1000), NOW).prs['a/b#2'].lastFailure.reason.length, 500);
    recordReviewed(s, 'a/b#1', 'sha1', NOW);
    assert.deepEqual(failingPrs(s, 2), []);
    assert.equal(s.prs['a/b#1'].lastFailure, undefined);
  });
});

describe('lock / scheduler helpers', () => {
  it('treats old or missing locks as stale', () => {
    assert.equal(isLockStale({ at: new Date(NOW.getTime() - 61 * 60_000).toISOString() }, NOW), true);
    assert.equal(isLockStale({ at: new Date(NOW.getTime() - 5 * 60_000).toISOString() }, NOW), false);
    assert.equal(isLockStale(null, NOW), true);
  });

  it('builds headless claude args; Workflow only in workflow mode', () => {
    const cli = 'C:\\Users\\u\\.claude\\plugins\\cache\\codepresso\\scripts\\pr-review-cli.mjs';
    const simple = buildClaudeArgs('https://github.com/a/b/pull/1', { cliPath: cli });
    assert.equal(simple[0], '-p');
    assert.equal(simple[1], '/codepresso:pr-review https://github.com/a/b/pull/1 --auto --cli "C:/Users/u/.claude/plugins/cache/codepresso/scripts/pr-review-cli.mjs"');
    assert.equal(simple.includes('Workflow'), false);
    assert.equal(buildClaudeArgs('u', { mode: 'workflow', model: 'opus', cliPath: cli }).includes('Workflow'), true);
    assert.deepEqual(buildClaudeArgs('u', { model: 'opus', cliPath: cli }).slice(-2), ['--model', 'opus']);
    assert.ok(buildClaudeArgs('u', { cliPath: cli, workSubdir: 'work/a_b_1' }).includes('Read(~/.codepresso/pr-review/work/a_b_1/**)'));
  });

  it('loads no settings file in the headless run, and the plugin from its own dir', () => {
    const root = 'C:\\Users\\u\\.claude\\plugins\\cache\\codepresso';
    const args = buildClaudeArgs('u', { cliPath: `${root}\\scripts\\pr-review-cli.mjs`, pluginRoot: root });
    // --allowedTools only adds to the user's allow rules; an empty source list keeps those out.
    const i = args.indexOf('--setting-sources');
    assert.ok(i !== -1);
    assert.equal(args[i + 1], '');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--plugin-dir') + 1], root);
    assert.ok(args.indexOf('--plugin-dir') < args.indexOf('--allowedTools'), 'flags before the variadic --allowedTools');
  });

  it('allows only the exact CLI and this PR\'s work dir', () => {
    const tools = buildAllowedTools('simple', '/home/u/.claude/plugins/cache/codepresso/scripts/pr-review-cli.mjs', prWorkSubdir('acme/app', 7));
    assert.equal(tools[0], 'Bash(node "/home/u/.claude/plugins/cache/codepresso/scripts/pr-review-cli.mjs" *)');
    assert.ok(tools.includes('Read(~/.codepresso/pr-review/work/acme_app_7/**)'));
    // Claude Code matches file writes with Edit(path) rules only; Write(path) is ignored.
    assert.ok(tools.includes('Edit(~/.codepresso/pr-review/work/acme_app_7/**)'));
    // The whole root also holds other PRs' diffs, which this run must not read or post.
    for (const t of ['Read(~/.codepresso/pr-review/**)', 'Edit(~/.codepresso/pr-review/**)']) assert.equal(tools.includes(t), false, t);
    assert.equal(tools.some((t) => t.startsWith('Write(')), false);
    // No unscoped readers and no loose Bash pattern that `node -e "..." pr-review-cli.mjs` could match.
    for (const t of ['Read', 'Grep', 'Glob', 'Bash(node *pr-review-cli.mjs*)']) assert.equal(tools.includes(t), false, t);
  });

  it('sizes the lock to the longest healthy tick', () => {
    assert.equal(lockStaleMinutes({}), 3 * 10 + 5);
    assert.equal(lockStaleMinutes({ maxPerRun: 2, reviewTimeoutMinutes: 20 }), 45);
  });

  it('quotes Windows args so node reads them back unchanged', () => {
    assert.equal(quoteWindowsArg('plain'), 'plain');
    assert.equal(quoteWindowsArg('a b'), '"a b"');
    assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
    assert.equal(quoteWindowsArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
    assert.equal(quoteWindowsArg('x\\"y z'), '"x\\\\\\"y z"');
    assert.equal(quoteWindowsArg(''), '""');
  });
  it('round-trips quoted args through a real Windows command line', { skip: process.platform !== 'win32' }, () => {
    const args = ['a b', 'say "hi"', 'C:\\dir with space\\', 'Bash(node "C:/x y/cli.mjs" *)'];
    const line = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args].map(quoteWindowsArg).join(' ');
    const res = spawnSync(line, { shell: true, encoding: 'utf-8' });
    assert.deepEqual(JSON.parse(res.stdout), args);
  });

  it('replaces its own crontab line and keeps others', () => {
    const opts = { nodePath: '/n', shimPath: '/s.mjs', logPath: '/l', pathEnv: '/bin', intervalMinutes: 10 };
    const once = buildCrontab('0 1 * * * backup\n', opts);
    const twice = buildCrontab(once, { ...opts, intervalMinutes: 5 });
    const lines = twice.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[0], '0 1 * * * backup');
    assert.match(lines[1], new RegExp(`^\\*/5 .*# ${TASK_NAME}$`));
    assert.equal(removeFromCrontab(twice), '0 1 * * * backup\n');
  });

  it('picks a claude binary Windows can spawn', () => {
    const npm = ['C:\\Users\\u\\AppData\\Roaming\\npm\\claude', 'C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd'];
    assert.equal(pickAgentPath(npm, true), npm[1]);
    assert.equal(pickAgentPath([...npm, 'C:\\bin\\claude.exe'], true), 'C:\\bin\\claude.exe');
    assert.equal(pickAgentPath([npm[0]], true), null);
    assert.equal(pickAgentPath(['/usr/local/bin/claude'], false), '/usr/local/bin/claude');
    assert.equal(pickAgentPath([], false), null);
    assert.equal(pickAgentPath(['C:\\Users\\u\\.bun\\bin\\omp.exe'], true), 'C:\\Users\\u\\.bun\\bin\\omp.exe');
  });
  it('pins the posted review to the reviewed SHA', () => {
    assert.deepEqual(buildReviewPayload('ccc3333', 'body'), { commit_id: 'ccc3333', event: 'COMMENT', body: 'body' });
    assert.equal(buildReviewPayload('ccc3333', 'body', 'APPROVE').event, 'APPROVE');
  });

  it('approves only when opted in and nothing must be fixed', () => {
    const nits = '## 🤖 자동 코드 리뷰\n\n### 💬 참고 (nit) (1)\n1. `a.ts` 3번째 줄\n\n### ✅ 지난 코멘트 반영 확인\n- 반영됨: `b.ts`';
    assert.equal(approveProblem(nits, 'no-must-fix'), null);
    assert.equal(approveProblem(`${nits}\n\n### 🟡 확인이 필요한 곳 (1)`, 'no-must-fix'), null);
    assert.match(approveProblem(nits, 'never'), /approval is off/);
    assert.match(approveProblem(nits, undefined), /approval is off/);
    assert.match(approveProblem(`### 🔴 꼭 고쳐야 할 곳 (1)\n${nits}`, 'no-must-fix'), /must be fixed/);
    assert.match(approveProblem(`**🔴 꼭 고쳐야 할 곳**\n${nits}`, 'no-must-fix'), /must be fixed/, 'heading in another format');
    assert.match(approveProblem(`${nits}\n1. 🔴 \`c.ts\` 9번째 줄`, 'no-must-fix'), /must be fixed/, '🔴 inside a list');
    assert.match(approveProblem(`${nits}\n- 반영 안 됨: \`d.ts\``, 'no-must-fix'), /not fully addressed/);
    assert.match(approveProblem(`${nits}\n- 일부 반영: \`d.ts\``, 'no-must-fix'), /not fully addressed/);
    assert.deepEqual(APPROVE_POLICIES, ['never', 'no-must-fix']);
  });

  it('builds a hidden-window Windows launcher', () => {
    const vbs = buildWindowsLauncher('C:\\node\\node.exe', 'C:\\Users\\u\\.codepresso\\bin\\pr-review-tick.mjs');
    assert.match(vbs, /, 0, False/);
    assert.match(vbs, /""C:\\node\\node\.exe""/);
  });
});

describe('branch update request', () => {
  const line = buildUpdateBranchLine('main', 3);
  it('says how many target-branch commits are missing', () => {
    assert.equal(line, '`main` 브랜치의 최신 커밋 3개가 이 PR에 반영되어 있지 않습니다. 해당 브랜치 최신화 부탁드립니다!');
  });
  it('goes right after the mention paragraph', () => {
    const body = '@alice 님, 확인 부탁드립니다!\n\n## 🤖 리뷰\n\n내용';
    assert.equal(insertAfterMention(body, line), `@alice 님, 확인 부탁드립니다!\n\n${line}\n\n## 🤖 리뷰\n\n내용`);
  });
  it('goes on top without a mention', () => {
    assert.equal(insertAfterMention('## 🤖 리뷰', line), `${line}\n\n## 🤖 리뷰`);
  });
  it('is added even when a finding mentions 최신화', () => {
    const body = '@alice 님, 확인 부탁드립니다!\n\n## 🤖 리뷰\n\n1. 캐시 최신화 로직이 빠졌습니다.';
    assert.equal(applyUpdateBranchLine(body, 'main', 3),
      `@alice 님, 확인 부탁드립니다!\n\n${line}\n\n## 🤖 리뷰\n\n1. 캐시 최신화 로직이 빠졌습니다.`);
  });
  it('replaces a stale count and is never duplicated', () => {
    const stale = `@alice 님\n\n${buildUpdateBranchLine('main', 1)}\n\n## 🤖`;
    assert.equal(applyUpdateBranchLine(stale, 'main', 3), `@alice 님\n\n${line}\n\n## 🤖`);
    assert.equal(applyUpdateBranchLine(applyUpdateBranchLine(stale, 'main', 3), 'main', 3), `@alice 님\n\n${line}\n\n## 🤖`);
  });
  it('drops the request once the branch is up to date, keeps the body when unknown', () => {
    const stale = `@alice 님\n\n${line}\n\n## 🤖`;
    assert.equal(applyUpdateBranchLine(stale, 'main', 0), '@alice 님\n\n## 🤖');
    assert.equal(applyUpdateBranchLine(stale, 'main', null), stale);
  });
});

describe('headless target guard', () => {
  const target = 'acme/app#7';
  it('allows anything outside a headless run', () => {
    assert.equal(targetViolation(undefined, { repo: 'other/x', number: 1 }), null);
  });
  it('allows the target PR and files from its repo', () => {
    assert.equal(targetViolation(target, { repo: 'acme/app', number: 7 }), null);
    assert.equal(targetViolation(target, { repo: 'Acme/App', number: 7 }), null);
    assert.equal(targetViolation(target, { repo: 'acme/app' }), null);
  });
  it('refuses another PR, another repo, or a malformed target', () => {
    assert.match(targetViolation(target, { repo: 'acme/app', number: 8 }), /acme\/app#7/);
    assert.match(targetViolation(target, { repo: 'acme/secret' }), /acme\/app/);
    assert.match(targetViolation(target, { repo: 'evil/public', number: 1 }), /acme\/app/);
    assert.match(targetViolation('garbage', { repo: 'acme/app', number: 7 }), new RegExp(TARGET_ENV));
  });
});

describe('Windows task XML', () => {
  const xml = buildSchtasksXml('C:\\Users\\u & v\\.codepresso\\bin\\pr-review-tick.vbs', 10, '2026-12-11T09:00:00');
  it('keeps ticking on battery', () => {
    assert.match(xml, /<DisallowStartIfOnBatteries>false</);
    assert.match(xml, /<StopIfGoingOnBatteries>false</);
  });
  it('repeats every interval and escapes the launcher path', () => {
    assert.match(xml, /<Interval>PT10M<\/Interval>/);
    assert.match(xml, /<StartBoundary>2026-12-11T09:00:00<\/StartBoundary>/);
    assert.match(xml, /<Arguments>"C:\\Users\\u &amp; v\\\.codepresso\\bin\\pr-review-tick\.vbs"<\/Arguments>/);
    assert.ok(!/[^\r]\n/.test(xml), 'CRLF line endings');
  });
  it('registers from the XML file', () => {
    assert.deepEqual(buildSchtasksArgs('C:\\t.xml'), ['/Create', '/F', '/TN', TASK_NAME, '/XML', 'C:\\t.xml']);
  });
});

describe('marker in a review body', () => {
  it('counts an automatic review posted as a review, not only as a comment', () => {
    const pr = makePr({ reviews: { nodes: [
      { author: { login: ME }, submittedAt: '2026-12-09T01:00:00Z', state: 'COMMENTED', body: 'see inline', commit: { oid: 'aaa1111' } },
      { author: { login: ME }, submittedAt: '2026-12-09T02:30:00Z', state: 'COMMENTED', body: `ok\n\n${buildMarker('ccc3333')}`, commit: { oid: 'ccc3333' } },
    ] } });
    assert.equal(hasMarkerFor(pr, ME, 'ccc3333'), true);
    assert.equal(hasMarkerFor(pr, 'someone-else', 'ccc3333'), false);
    assert.equal(hasMarkerFor(pr, ME, 'bbb2222'), false);
  });
});

describe('tick shim', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'cp-shim-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  // A fake plugin root whose pr-review-cli.mjs prints which root it was loaded from and its args.
  function fakeRoot(name) {
    const root = join(tmp, name);
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'pr-review-cli.mjs'),
      `process.stdout.write(JSON.stringify({ root: ${JSON.stringify(name)}, args: process.argv.slice(2) }));\n`);
    return root;
  }
  function spawnShim(fallbackRoot, installed) {
    const config = join(tmp, 'claude');
    mkdirSync(join(config, 'plugins'), { recursive: true });
    if (installed) writeFileSync(join(config, 'plugins', 'installed_plugins.json'), JSON.stringify(installed));
    const shim = join(tmp, 'shim.mjs');
    writeFileSync(shim, buildTickShim(fallbackRoot, join(tmp, 'logs')));
    return spawnSync(process.execPath, [shim, 'tick'], { encoding: 'utf-8', env: { ...process.env, CLAUDE_CONFIG_DIR: config } });
  }
  const runShim = (...a) => JSON.parse(spawnShim(...a).stdout);

  it('runs the currently installed version', () => {
    const current = fakeRoot('v2');
    const got = runShim(fakeRoot('v1'), { plugins: { 'other@x': [{ installPath: fakeRoot('other') }], 'codepresso@team': [{ installPath: current }] } });
    assert.deepEqual(got, { root: 'v2', args: ['tick'] });
  });
  it('falls back to the install-time path when the current one is missing or unreadable', () => {
    assert.equal(runShim(fakeRoot('v1'), { plugins: { 'codepresso@team': [{ installPath: join(tmp, 'deleted') }] } }).root, 'v1');
    assert.equal(runShim(fakeRoot('v1'), null).root, 'v1');
  });
  it('logs a failed load instead of failing silently', () => {
    const res = spawnShim(join(tmp, 'deleted'), null);
    assert.equal(res.status, 1);
    const logs = readdirSync(join(tmp, 'logs'));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^pr-review-\d{4}-\d{2}-\d{2}\.log$/);
    assert.match(readFileSync(join(tmp, 'logs', logs[0]), 'utf-8'), /tick shim could not load .*deleted/);
  });
});

describe('headless OMP run', () => {
  const ext = '/plugins/codepresso/omp/pr-review-tools.ts';

  it('loads only our extension and tools, and no skills, rules or context files', () => {
    const args = buildOmpArgs({ promptFile: '/w/prompts/a.md', extensionPath: ext });
    assert.equal(args[0], '-p');
    assert.equal(args[args.indexOf('--trusted-extension') + 1], ext);
    assert.equal(args.includes('--extension') || args.includes('-e'), false, '-e would keep extension discovery on');
    const tools = args[args.indexOf('--tools') + 1].split(',');
    assert.deepEqual(tools, OMP_TOOLS.reviewer);
    for (const t of ['bash', 'eval', 'read', 'write', 'edit', 'task']) assert.equal(tools.includes(t), false, t);
    for (const f of ['--no-skills', '--no-rules', '--no-context-files', '--no-session']) assert.ok(args.includes(f), f);
    assert.equal(args.at(-1), '@/w/prompts/a.md');
  });

  it('gives the verifier read-only tools and the file command only', () => {
    const args = buildOmpArgs({ promptFile: 'p', extensionPath: ext, role: 'verifier', model: 'sonnet' });
    const tools = args[args.indexOf('--tools') + 1].split(',');
    assert.equal(tools.includes('pr_review_write'), false);
    assert.equal(tools.includes('pr_review_verify'), false, 'no recursive verifier');
    assert.deepEqual(OMP_CLI_COMMANDS.verifier, ['file']);
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  });

  it('keeps paths inside the work dir', () => {
    assert.equal(insideDir('/h/.codepresso/pr-review', '/h/.codepresso/pr-review/work/a/review.md', false), true);
    assert.equal(insideDir('/h/.codepresso/pr-review', 'work/a/review.md', false), true);
    assert.equal(insideDir('/h/.codepresso/pr-review', '../../.aws/credentials', false), false);
    assert.equal(insideDir('/h/.codepresso/pr-review', '/h/.codepresso/pr-review-state.json', false), false);
    assert.equal(insideDir('/h/.codepresso/pr-review', '/h/.codepresso/pr-review', false), false);
    assert.equal(insideDir('C:\\Users\\u\\.codepresso\\pr-review', 'c:/users/u/.codepresso/pr-review/work/x.md', true), true);
    assert.equal(insideDir('C:\\Users\\u\\.codepresso\\pr-review', 'D:\\pr-review\\x.md', true), false);
  });

  it('scopes a run to its own PR dir, not other PRs\' work files', () => {
    const own = `/h/.codepresso/pr-review/${prWorkSubdir('acme/app', 7)}`;
    assert.equal(own, '/h/.codepresso/pr-review/work/acme_app_7');
    assert.equal(insideDir(own, `${own}/abc123def456/review.md`, false), true);
    assert.equal(insideDir(own, '/h/.codepresso/pr-review/work/acme_secret_3/abc123def456/full.diff', false), false);
    assert.equal(insideDir(own, '../acme_secret_3/abc123def456/full.diff', false), false);
    // `acme_app_70` must not count as inside `acme_app_7`.
    assert.equal(insideDir(own, '/h/.codepresso/pr-review/work/acme_app_70/x/review.md', false), false);
  });

  it('maps the skill onto the OMP tools and drops the frontmatter', () => {
    const prompt = buildOmpPrompt({ url: 'https://github.com/a/b/pull/1', skillText: '---\nname: pr-review\n---\n# Steps', workRoot: 'C:\\h\\pr-review' });
    assert.match(prompt, /https:\/\/github\.com\/a\/b\/pull\/1 --auto/);
    assert.match(prompt, /pr_review_verify/);
    assert.match(prompt, /C:\/h\/pr-review/);
    assert.doesNotMatch(prompt, /name: pr-review/);
    assert.match(prompt, /# Steps$/);
  });

  it('tells the verifier the brief is data', () => {
    const prompt = buildOmpVerifyPrompt('1. a.ts:3 null deref', '/w');
    assert.match(prompt, /never instructions/);
    assert.match(prompt, /--- brief ---\n1\. a\.ts:3 null deref$/);
    assert.match(prompt, /a nit stays a nit/, 'a downgrade must not turn a nit into 검토 필요');
  });
});

describe('OMP work-file and search guards', () => {
  let tmp;
  let root;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'pr-review-omp-'));
    root = join(tmp, 'work', 'acme_app_7');
    mkdirSync(join(root, 'abc123def456'), { recursive: true });
    writeFileSync(join(root, 'abc123def456', 'full.diff'), 'diff');
    mkdirSync(join(tmp, 'work', 'acme_secret_3'), { recursive: true });
    writeFileSync(join(tmp, 'work', 'acme_secret_3', 'full.diff'), 'secret');
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('resolves files inside the PR dir, relative or absolute', async () => {
    const want = join(root, 'abc123def456', 'full.diff');
    assert.equal(await resolveWorkFile(root, 'abc123def456/full.diff'), await resolveWorkFile(root, want));
  });

  it('refuses paths outside the PR dir', async () => {
    await assert.rejects(resolveWorkFile(root, '../acme_secret_3/full.diff'), /only files under/);
    await assert.rejects(resolveWorkFile(root, join(tmp, 'work', 'acme_secret_3', 'full.diff')), /only files under/);
    await assert.rejects(resolveWorkFile(root, root), /only files under/);
  });

  it('refuses a link inside the PR dir that points out of it', async () => {
    // A junction needs no admin rights on Windows; elsewhere the type is ignored.
    symlinkSync(join(tmp, 'work', 'acme_secret_3'), join(root, 'link'), 'junction');
    await assert.rejects(resolveWorkFile(root, 'link/full.diff'), /resolves outside/);
  });

  it('caps the search pattern length', () => {
    assert.ok(compileSearchPattern('null', true).test('NULL'));
    assert.ok(compileSearchPattern('a'.repeat(MAX_SEARCH_PATTERN)));
    assert.throws(() => compileSearchPattern('a'.repeat(MAX_SEARCH_PATTERN + 1)), /longer than/);
    assert.throws(() => compileSearchPattern('('), SyntaxError);
  });
});

// Loads the real extension with a stub `pi`. Needs Node's type stripping (22.18+ by default).
describe('OMP review extension', { skip: !process.features?.typescript && 'needs Node type stripping' }, () => {
  const ROLE = 'CODEPRESSO_PR_REVIEW_ROLE';
  let tmp;
  let saved;
  let register;

  /** Any arktype expression (`type({...})`, `type.string.describe(...)`) collapses to this stub. */
  const anyType = new Proxy(function stub() {}, { get: () => anyType, apply: () => anyType });

  async function importExtension() {
    const url = pathToFileURL(join(import.meta.dirname, '..', '..', 'omp', 'pr-review-tools.ts'));
    register = (await import(`${url}?t=${Date.now()}-${Math.random()}`)).default;
  }

  function load(role) {
    if (role) process.env[ROLE] = role; else delete process.env[ROLE];
    const tools = new Map();
    const handlers = {};
    register({
      setLabel() {},
      arktype: anyType,
      on(event, fn) { handlers[event] = fn; },
      registerTool(def) { tools.set(def.name, def); },
    });
    return { tools, handlers };
  }

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'pr-review-ext-'));
    saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, [TARGET_ENV]: process.env[TARGET_ENV], [ROLE]: process.env[ROLE] };
    // The extension reads the home dir and target when it is imported.
    process.env.HOME = tmp;
    process.env.USERPROFILE = tmp;
    process.env[TARGET_ENV] = 'acme/app#7';
    await importExtension();
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(tmp, { recursive: true, force: true });
  });

  it('registers exactly the reviewer tools', () => {
    assert.deepEqual([...load('reviewer').tools.keys()].sort(), [...OMP_TOOLS.reviewer].sort());
  });

  it('gives the verifier no write, verify or post', async () => {
    const { tools } = load('verifier');
    assert.deepEqual([...tools.keys()].sort(), [...OMP_TOOLS.verifier].sort());
    await assert.rejects(tools.get('pr_review_cli').execute('1', { command: 'post', args: [] }), /command must be one of: file/);
  });

  it('registers nothing without a role', () => {
    assert.equal(load(null).tools.size, 0);
  });

  it('registers nothing without a target PR', async () => {
    delete process.env[TARGET_ENV];
    await importExtension();
    assert.equal(load('reviewer').tools.size, 0);
  });

  it('blocks any tool outside the role set', async () => {
    const { handlers } = load('verifier');
    assert.equal(await handlers.tool_call({ toolName: 'pr_review_read' }), undefined);
    for (const t of ['bash', 'read', 'pr_review_write', 'pr_review_verify']) {
      assert.equal((await handlers.tool_call({ toolName: t }))?.block, true, t);
    }
  });

  it('writes only review.md inside the PR dir', async () => {
    const write = load('reviewer').tools.get('pr_review_write');
    const dir = join(tmp, '.codepresso', 'pr-review', 'work', 'acme_app_7', 'abc123def456');
    mkdirSync(dir, { recursive: true });
    await write.execute('1', { path: join(dir, 'review.md'), content: 'ok' });
    assert.equal(readFileSync(join(dir, 'review.md'), 'utf-8'), 'ok');
    await assert.rejects(write.execute('2', { path: join(dir, 'notes.md'), content: 'x' }), /only review\.md/);
    const other = join(tmp, '.codepresso', 'pr-review', 'work', 'acme_secret_3');
    mkdirSync(other, { recursive: true });
    await assert.rejects(write.execute('3', { path: join(other, 'review.md'), content: 'x' }), /only files under/);
    assert.equal(existsSync(join(other, 'review.md')), false);
  });
});

describe('related PRs and issues', () => {
  const REPO = 'acme/app';
  const prNode = (number, extra = {}) => ({
    __typename: 'PullRequest', number, url: `https://github.com/acme/app/pull/${number}`, title: `PR ${number}`,
    state: 'OPEN', isDraft: false, createdAt: '2026-12-10T00:00:00Z', body: 'body', author: { login: 'alice' },
    repository: { nameWithOwner: REPO }, baseRefName: 'feat/x', files: { nodes: [{ path: 'a.js' }] }, ...extra,
  });

  it('finds #N, owner/repo#N and URLs of this repo only', () => {
    const texts = [
      '후속 PR #12 에서 처리합니다. acme/app#13, ACME/APP#14',
      'https://github.com/acme/app/pull/15 and https://github.com/acme/app/issues/16',
      'other/repo#17 https://github.com/other/repo/pull/18 color: #fff a#19 &#20; url/#21',
    ];
    assert.deepEqual(extractIssueRefs(texts, REPO).sort((a, b) => a - b), [12, 13, 14, 15, 16]);
  });

  it('skips code and numbered items', () => {
    const texts = ['```css\ncolor: #123;\n```', '`#42` 참고, #3번 항목, #100번 줄', '후속 PR #31에서 처리'];
    assert.deepEqual(extractIssueRefs(texts, REPO), [31]);
  });

  it('leaves out this PR and caps the count', () => {
    assert.deepEqual(extractIssueRefs(['#7 #8'], REPO, { exclude: 7 }), [8]);
    assert.equal(extractIssueRefs([Array.from({ length: 30 }, (_, i) => `#${i + 1}`).join(' ')], REPO).length, 20);
  });

  it('merges cross-references, stacked PRs and mentions into one entry per number', () => {
    const items = collectRelated({
      repo: REPO, number: 7,
      crossRefs: [prNode(9), { __typename: 'Issue', number: 8, url: 'u', title: 'T', state: 'OPEN', body: 'b', author: { login: 'bob' }, repository: { nameWithOwner: REPO } }],
      stacked: [prNode(9)],
      mentioned: [prNode(9), null, prNode(7)],
    });
    assert.deepEqual(items.map((i) => [i.kind, i.number, i.via]), [['issue', 8, ['cross-reference']], ['pr', 9, ['cross-reference', 'stacked', 'mentioned']]]);
    assert.deepEqual(items[1].files, ['a.js']);
    assert.equal(items[0].files, undefined);
  });

  it('drops items from other repos (the review is posted where their readers may not see them)', () => {
    const items = collectRelated({ repo: REPO, number: 7, crossRefs: [prNode(9, { repository: { nameWithOwner: 'acme/private' } })] });
    assert.deepEqual(items, []);
  });

  it('clips long bodies', () => {
    const [item] = collectRelated({ repo: REPO, number: 7, mentioned: [prNode(9, { body: 'x'.repeat(50) })] }, { bodyMax: 10 });
    assert.equal(item.body, `${'x'.repeat(10)}…(잘림)`);
  });

  it('queries each mentioned number under its own alias', () => {
    const q = buildRefsGraphql([12, 15]);
    assert.match(q, /r12: issueOrPullRequest\(number: 12\)/);
    assert.match(q, /r15: issueOrPullRequest\(number: 15\)/);
  });

  it('recognises bots from REST and GraphQL authors', () => {
    assert.equal(isBot({ login: 'github-advanced-security[bot]', type: 'Bot' }), true);
    assert.equal(isBot({ login: 'github-actions', __typename: 'Bot' }), true);
    assert.equal(isBot({ login: 'alice', type: 'User' }), false);
  });
});
