#!/usr/bin/env node
/**
 * Makes the one cherry-pick to main that `.github/workflows/cherry-pick-prompt.yml` opens for a GitHub native
 * stack of PRs merged to a release branch, in place of one cherry-pick PR per PR.
 *
 * Usage:
 *   node scripts/cherry-pick-stack.mjs mode <pr-number>
 *   node scripts/cherry-pick-stack.mjs plan <stack-number> [--pull-requests <numbers>] [--wait <seconds>]
 *   node scripts/cherry-pick-stack.mjs apply <plan.json> [--base <ref>]
 *   node scripts/cherry-pick-stack.mjs render <pull-request|issue> <result.json> <default-branch> <branch>
 *   node scripts/cherry-pick-stack.mjs pick <commit...>
 *
 * `mode` prints `mode=`, `stack=` and `top=` lines for $GITHUB_OUTPUT. The mode is `single` for a PR in no stack
 * of two or more PRs (it gets its own cherry-pick), `stack-top` for the stack's top PR, whose run makes the stack's
 * cherry-pick, `stack-member` for the PRs below it, and `skip` for a stack that is not on a release/* or next/*
 * branch.
 *
 * `plan` prints the stack's merged PRs as JSON, bottom to top, each with the commits that hold its change
 * (scripts/cherry-pick-commits.mjs). `--pull-requests` keeps only those PRs; `--wait` first waits up to that many
 * seconds for the stack's open PRs to merge. It only reads, so it is also the dry run.
 *
 * `apply` cherry-picks the plan onto HEAD, one commit per PR, and stops at the first conflict. It skips a PR HEAD
 * already has: a commit says "Cherry-picked from #<number>", or picking it changes nothing. A PR whose commit is in
 * `--base..HEAD`, picked by an earlier run or resolved by Codex, counts as picked. It refuses to start on a
 * working tree with changes, which a conflict would reset. It prints the result as JSON and never pushes. `render`
 * prints the title and body of the cherry-pick PR, or of the issue for a conflict, as JSON.
 *
 * `pick` applies the commits of one PR to the index and the working tree, as `apply` does for each PR, and exits 1 at a
 * conflict. A submodule the PR moves is set to the PR's commit, whichever one the target branch has: it is no conflict.
 *
 *   node scripts/cherry-pick-stack.mjs branch <pr-number> <branch> <base>
 *
 * `branch` says, as JSON, what the single-PR job does with its cherry-pick branch when origin has it already (see
 * `decideExistingBranch`): it never deletes a branch an open PR uses or is based on, and prints the comment for a
 * branch it leaves alone. `<base>` is the branch the pick is made onto, fetched as origin/<base>.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { cherryPickCommits } from './cherry-pick-commits.mjs';

const RELEASE_BRANCH = /^(release|next)\//;
const POLL_INTERVAL_MS = 10_000;
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_RETRY_MS = 5_000;
const WORKFLOW_NAME = 'Cherry-pick to main';

function run(command, args, options = {}) {
  const res = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (res.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function parseNumber(text = '') {
  const match = /^#?(\d+)$/.exec(text.trim());
  if (!match) throw new Error(`Expected a stack or pull request number, got "${text}"`);
  return Number(match[1]);
}

export function parsePullRequestList(text = '') {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(parseNumber);
}

function isClosedUnmerged(pullRequest) {
  return pullRequest.state === 'closed' && !pullRequest.merged_at;
}

export function stackMode(stacks, prNumber) {
  const stack = stacks.find((candidate) => candidate.pull_requests.some((entry) => entry.number === prNumber));
  if (!stack || stack.pull_requests.length < 2) return { mode: 'single' };
  if (!RELEASE_BRANCH.test(stack.base.ref)) return { mode: 'skip', stack: stack.number };
  const mergeable = stack.pull_requests.filter((entry) => entry.number === prNumber || !isClosedUnmerged(entry));
  const top = mergeable[mergeable.length - 1].number;
  return { mode: top === prNumber ? 'stack-top' : 'stack-member', stack: stack.number, top };
}

export function planStack(stack, selected = []) {
  if (!RELEASE_BRANCH.test(stack.base.ref)) {
    throw new Error(`Stack #${stack.number} merges into ${stack.base.ref}, not a release/* or next/* branch`);
  }
  const outside = selected.filter((number) => !stack.pull_requests.some((entry) => entry.number === number));
  if (outside.length > 0) throw new Error(`Not in stack #${stack.number}: #${outside.join(', #')}`);

  const chosen = stack.pull_requests.filter((entry) => selected.length === 0 || selected.includes(entry.number));
  return {
    stack: stack.number,
    releaseBranch: stack.base.ref,
    pullRequests: chosen
      .filter((entry) => entry.merged_at)
      .map(({ number, title, user }) => ({ number, title, author: user.login, authorId: user.id })),
    open: chosen.filter((entry) => entry.state === 'open').map((entry) => entry.number),
    closed: chosen.filter(isClosedUnmerged).map((entry) => entry.number),
  };
}

function fetchStack(stackNumber) {
  return JSON.parse(run('gh', ['api', `repos/{owner}/{repo}/stacks/${stackNumber}`]));
}

function hasCommit(sha) {
  return spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`]).status === 0;
}

function mergeCommitOf(prNumber) {
  return run('gh', ['api', `repos/{owner}/{repo}/pulls/${prNumber}`, '--jq', '.merge_commit_sha']);
}

async function planWithCommits(stackNumber, selected, waitSeconds) {
  const deadline = Date.now() + waitSeconds * 1000;
  let plan = planStack(fetchStack(stackNumber), selected);
  while (plan.open.length > 0 && Date.now() < deadline) {
    console.error(`Waiting for #${plan.open.join(', #')} to merge`);
    await sleep(POLL_INTERVAL_MS);
    plan = planStack(fetchStack(stackNumber), selected);
  }
  if (plan.pullRequests.length === 0) throw new Error(`Stack #${stackNumber} has no merged PR to cherry-pick`);

  // A PR that merged during the wait has a merge commit the checkout does not have yet
  const merges = plan.pullRequests.map((pullRequest) => mergeCommitOf(pullRequest.number));
  if (merges.some((sha) => !hasCommit(sha))) run('git', ['fetch', '--quiet', 'origin', plan.releaseBranch]);
  const pullRequests = plan.pullRequests.map((pullRequest, index) => ({
    ...pullRequest,
    commits: cherryPickCommits(merges[index], pullRequest.number),
  }));
  return { ...plan, pullRequests };
}

async function printMode(prNumber) {
  // A failed lookup says nothing about the stack: taking it for "no stack" would cherry-pick a member on
  // its own while the top cherry-picks the whole stack. It is retried, then the run fails.
  let stacks;
  for (let attempt = 1; stacks === undefined; attempt++) {
    try {
      stacks = JSON.parse(run('gh', ['api', `repos/{owner}/{repo}/stacks?pull_request=${prNumber}`]));
    } catch (err) {
      if (attempt >= LOOKUP_ATTEMPTS) {
        throw new Error(`Could not read the stack of #${prNumber}; re-run the workflow: ${err.message}`);
      }
      console.error(`Could not read the stack of #${prNumber} (attempt ${attempt}), retrying: ${err.message}`);
      await sleep(LOOKUP_RETRY_MS);
    }
  }
  const { mode, stack = '', top = '' } = stackMode(stacks, prNumber);
  console.log(`mode=${mode}\nstack=${stack}\ntop=${top}`);
}

function isMergeCommit(sha) {
  return run('git', ['rev-list', '--parents', '-n1', sha]).split(/\s+/).length > 2;
}

/** The line of a commit message that records a PR as cherry-picked (see `hasCherryPickOf`). */
function markerOf(pullRequest, releaseBranch) {
  return `Cherry-picked from #${pullRequest.number} (merged to ${releaseBranch})`;
}

/** A shell word that holds `text` as it is. */
function shellQuote(text) {
  return `'${String(text).replaceAll("'", "'\\''")}'`;
}

export function commitMessage(pullRequest, releaseBranch, notes = []) {
  return [
    `Cherry-pick: ${pullRequest.title}`,
    '',
    markerOf(pullRequest, releaseBranch),
    `Original commit: ${pullRequest.commits.join(' ')}`,
    ...notes,
    '',
    `Co-Authored-By: ${pullRequest.author} <${pullRequest.authorId}+${pullRequest.author}@users.noreply.github.com>`,
  ].join('\n');
}

function hasCherryPickOf(prNumber, revisions = 'HEAD') {
  const grep = `--grep=Cherry-picked from #${prNumber} (`;
  return run('git', ['log', '-n1', '--format=%H', '--fixed-strings', grep, revisions]) !== '';
}

/** The submodules `to` has at another commit than `from`, or `from` has not: { path, before, after }. */
function movedSubmodules(from, to) {
  const raw = run('git', ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', from, to]);
  const fields = raw.split('\0').filter(Boolean);
  const moved = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, newMode, before, after] = fields[i].slice(1).split(' ');
    if (newMode !== '160000' || (oldMode !== '160000' && oldMode !== '000000')) continue;
    moved.push({ path: fields[i + 1], before: oldMode === '160000' ? before : '', after });
  }
  return moved;
}

/** The submodules a PR moves, as { path, commit } with the commit it leaves them at. */
export function submodulesOf(commits) {
  const moved = movedSubmodules(`${commits[0]}^1`, commits[commits.length - 1]);
  return moved.map((entry) => ({ path: entry.path, commit: entry.after }));
}

function setSubmodule({ path: file, commit }, options = {}) {
  const change = commit ? ['--add', '--cacheinfo', `160000,${commit},${file}`] : ['--force-remove', '--', file];
  run('git', ['update-index', ...change], options);
}

/** The tree of a commit with these submodules at these commits (none for ''). It touches no index or file. */
export function treeWithSubmodules(commit, submodules) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cherry-pick-index-'));
  const options = { env: { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') } };
  try {
    run('git', ['read-tree', `${commit}^{tree}`], options);
    for (const submodule of submodules) setSubmodule(submodule, options);
    return run('git', ['write-tree'], options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A commit with the change of `commit` to its first parent, without the submodules it moves. */
function withoutSubmodules(commit) {
  const moved = movedSubmodules(`${commit}^1`, commit);
  if (moved.length === 0 && !isMergeCommit(commit)) return commit;
  const before = moved.map((entry) => ({ path: entry.path, commit: entry.before }));
  const message = `The change of ${commit} without its submodules`;
  return run('git', ['commit-tree', treeWithSubmodules(commit, before), '-p', `${commit}^1`, '-m', message]);
}

/**
 * Applies the commits of a PR to the index and the working tree. Git cannot merge submodules: one that is at another
 * commit on HEAD would be a conflict. So they are left out, and then set to the commits the PR leaves them at. `status`
 * is not 0 at a conflict, which stays in the working tree.
 */
export function applyCommits(commits, config = []) {
  const changes = commits.map(withoutSubmodules);
  const pick = spawnSync('git', [...config, 'cherry-pick', '--no-commit', ...changes], { encoding: 'utf8' });
  for (const submodule of submodulesOf(commits)) {
    setSubmodule(submodule);
    // (`git add --all` takes a submodule without a directory for a deleted one)
    mkdirSync(submodule.path, { recursive: true });
  }
  return { status: pick.status, message: (pick.stderr || pick.stdout || '').trim() };
}

export function applyPlan(plan, base = '') {
  // A conflict is undone with a hard reset, which would take a change of the working tree with it
  const changes = run('git', ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all']);
  if (changes !== '') {
    throw new Error(`The working tree has changes; commit or stash them before applying the plan:\n${changes}`);
  }
  const picked = [];
  const alreadyApplied = [];
  for (const [index, pullRequest] of plan.pullRequests.entries()) {
    if (base && hasCherryPickOf(pullRequest.number, `${base}..HEAD`)) {
      console.error(`#${pullRequest.number} was cherry-picked on this branch already`);
      picked.push(pullRequest);
      continue;
    }
    if (hasCherryPickOf(pullRequest.number)) {
      console.error(`#${pullRequest.number} was cherry-picked already`);
      alreadyApplied.push(pullRequest);
      continue;
    }
    const pick = applyCommits(pullRequest.commits);
    if (pick.status !== 0) {
      console.error(`#${pullRequest.number} conflicts: ${pick.message}`);
      spawnSync('git', ['cherry-pick', '--abort']);
      run('git', ['reset', '--hard', '--quiet', 'HEAD']);
      return { ...plan, picked, alreadyApplied, conflict: pullRequest, remaining: plan.pullRequests.slice(index) };
    }
    if (spawnSync('git', ['diff', '--cached', '--quiet']).status === 0) {
      console.error(`#${pullRequest.number} is already applied`);
      alreadyApplied.push(pullRequest);
      continue;
    }
    run('git', ['commit', '--quiet', '--message', commitMessage(pullRequest, plan.releaseBranch)]);
    console.error(`#${pullRequest.number} picked`);
    picked.push(pullRequest);
  }
  return { ...plan, picked, alreadyApplied, conflict: null, remaining: [] };
}

function pullRequestRange(pullRequests) {
  const first = pullRequests[0].number;
  const last = pullRequests[pullRequests.length - 1].number;
  return first === last ? `#${first}` : `#${first}–#${last}`;
}

function pullRequestTitle(result) {
  return `Cherry-pick: stack #${result.stack} (${pullRequestRange(result.pullRequests)})`;
}

function listOf(pullRequests) {
  return pullRequests.map((pullRequest) => `- #${pullRequest.number} ${pullRequest.title} (@${pullRequest.author})`);
}

function rerunHint(stack) {
  return `run the **${WORKFLOW_NAME}** workflow by hand with \`stack: ${stack}\``;
}

export function renderPullRequest(result, defaultBranch) {
  const notMerged = [...result.open, ...result.closed];
  const body = [
    `## Cherry-pick to ${defaultBranch}`,
    '',
    `This PR cherry-picks stack #${result.stack}, merged to \`${result.releaseBranch}\`: one commit per PR, bottom to top.`,
    '',
    '### Pull requests',
    ...listOf(result.picked),
  ];
  if (result.alreadyApplied.length > 0) {
    body.push('', '### Already applied, skipped', ...listOf(result.alreadyApplied));
  }
  if (notMerged.length > 0) {
    body.push(
      '',
      '### Not merged when this ran, left out',
      ...notMerged.map((number) => `- #${number}`),
      '',
      `To cherry-pick them once they merge, ${rerunHint(result.stack)}.`,
    );
  }
  body.push(
    '',
    '### Action Required',
    `Please review this cherry-pick to ensure it applies correctly to \`${defaultBranch}\`.`,
    '',
    `If the changes are NOT needed in \`${defaultBranch}\`, close this PR.`,
    '',
    '---',
    '_This PR was automatically created by the cherry-pick workflow._',
  );
  return { title: pullRequestTitle(result), body: body.join('\n') };
}

export function renderIssue(result, defaultBranch, branch) {
  const { conflict } = result;
  const pickedSoFar = result.picked.map((pullRequest) => `#${pullRequest.number}`).join(', ') || 'none';
  const body = [
    '## Manual Cherry-pick Required',
    '',
    `The automatic cherry-pick of stack #${result.stack} to \`${defaultBranch}\` stopped at a merge conflict on #${conflict.number}.`,
    '',
    '### Stack',
    `- **Stack:** #${result.stack}, merged to \`${result.releaseBranch}\``,
    `- **Conflict:** #${conflict.number} ${conflict.title} (@${conflict.author})`,
    `- **Picked so far:** ${pickedSoFar}, on the branch \`${branch}\`, with no PR opened`,
  ];
  if (result.alreadyApplied.length > 0) {
    const skipped = result.alreadyApplied.map((pullRequest) => `#${pullRequest.number}`).join(', ');
    body.push(`- **Already applied, skipped:** ${skipped}`);
  }
  body.push(
    '',
    '### Manual Cherry-pick Instructions',
    '',
    '```bash',
    '# Start from what was picked so far',
    'git fetch origin',
    `git checkout -b ${branch} origin/${branch}`,
    '',
    '# Cherry-pick the remaining PRs in order, one commit per PR (use -m 1 for a merge commit). For each',
    '# PR: pick its commits; at a conflict resolve it, `git add` the files and `git cherry-pick --continue`',
    '# until every commit of the PR is applied. Then make them one commit whose message records the PR',
    '# as cherry-picked: a later run of the workflow reads it to skip the PR.',
    ...result.remaining.flatMap((pullRequest) => [
      'START=$(git rev-parse HEAD)',
      `git cherry-pick ${pullRequest.commits.join(' ')}  # #${pullRequest.number}`,
      `git reset --soft "$START" && git commit -m ${shellQuote(`Cherry-pick: ${pullRequest.title}`)} -m ${shellQuote(markerOf(pullRequest, result.releaseBranch))}`,
    ]),
    '',
    '# Push and create PR',
    `git push origin ${branch}`,
    `gh pr create --base ${defaultBranch} --title "${pullRequestTitle(result)}"`,
    '```',
    '',
    `Or fix the conflict on \`${defaultBranch}\`, then ${rerunHint(result.stack)}: it continues from \`${branch}\`, keeping what was pushed there, and skips the PRs already applied.`,
    '',
    '### Decision Required',
    '- [ ] Cherry-pick is needed - resolve conflicts and apply',
    '- [ ] Cherry-pick is NOT needed - close this issue',
    '',
    '---',
    '_This issue was automatically created by the cherry-pick workflow._',
  );
  const range = pullRequestRange(result.pullRequests);
  return { title: `Manual cherry-pick needed: stack #${result.stack} (${range})`, body: body.join('\n') };
}

// The single-PR job's cherry-pick branch on origin, before it picks: `branch`.

/** The committer of the workflow's own commits (its "Configure git user" steps). */
export const WORKFLOW_COMMITTER = 'github-actions[bot]@users.noreply.github.com';

/**
 * What the single-PR job does with its cherry-pick branch when origin may have it already. `sha` is the branch's
 * head on origin ('' for none), `pullRequests` the PRs from it, `basedOnBranch` the open PRs onto it (`gh pr list
 * --json url,state,headRefOid`) and `committers` the committer emails of its commits the base lacks.
 *
 * `create`: no such branch. `keep`: an open PR uses it (a cherry-pick opened by hand, or by an earlier run) or is
 * stacked on it, so the run leaves it and that PR alone. `replace`: nothing on it would be lost, as the base has its
 * commits, its merged PR carried them, or they are all the workflow's own leftover picks, so the run deletes it and
 * starts over, as it always did. `leave`: it holds someone else's commits and no open PR, so the run leaves it alone
 * too.
 */
export function decideExistingBranch({ sha = '', pullRequests = [], basedOnBranch = [], committers = [] }) {
  if (!sha) return { action: 'create' };
  const open = pullRequests.find((pullRequest) => pullRequest.state === 'OPEN');
  if (open) return { action: 'keep', reason: 'open-pull-request', pullRequest: open.url };
  if (basedOnBranch.length > 0) {
    return { action: 'keep', reason: 'base-of-pull-request', pullRequest: basedOnBranch[0].url };
  }
  if (committers.length === 0) return { action: 'replace', reason: 'on-base' };
  if (pullRequests.some((pullRequest) => pullRequest.state === 'MERGED' && pullRequest.headRefOid === sha)) {
    return { action: 'replace', reason: 'merged' };
  }
  if (committers.every((email) => email === WORKFLOW_COMMITTER)) return { action: 'replace', reason: 'leftover' };
  return { action: 'leave', reason: 'other-commits' };
}

/** The comment a run that left the branch alone posts on the merged PR. */
export function renderBranchLeftAlone({ action, reason, pullRequest = null }, { number, branch, base }) {
  const rerun = `re-run the **${WORKFLOW_NAME}** run of #${number}`;
  if (reason === 'base-of-pull-request') {
    return [
      '## Cherry-pick branch left as it is',
      '',
      `${pullRequest} is open against \`${branch}\`, and deleting that branch would close it, so this run left the branch alone: it did not cherry-pick #${number}, push, or open an issue.`,
      '',
      `If \`${base}\` still needs #${number}, merge or close that PR first, or give it another base, then ${rerun}.`,
    ].join('\n');
  }
  if (action === 'keep') {
    return [
      '## Cherry-pick PR already open',
      '',
      `${pullRequest} already uses \`${branch}\`, so this run left that branch and its PR as they are: it did not cherry-pick #${number} again, push, or open an issue.`,
      '',
      `If that PR is missing changes of #${number}, merge or close it first, then ${rerun}.`,
    ].join('\n');
  }
  return [
    '## Cherry-pick branch left as it is',
    '',
    `\`${branch}\` is already on origin with commits this workflow did not make, and no open PR uses it, so this run left it alone: it did not cherry-pick #${number}, push, or open an issue.`,
    '',
    `If it holds the cherry-pick, open its PR against \`${base}\`. If nothing on it is needed, delete it (\`git push origin --delete ${branch}\`), then ${rerun}.`,
  ].join('\n');
}

/** The head of `branch` on origin, or '' when origin has no such branch. */
function remoteHead(branch) {
  const ref = `refs/heads/${branch}`;
  const line = run('git', ['ls-remote', 'origin', ref])
    .split('\n')
    .find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0] : '';
}

/** The PRs from a branch (`--head`) or onto it (`--base`) in one state, the newest 100. */
function listPullRequests(side, branch, state) {
  const fields = 'url,state,headRefOid';
  const listed = run('gh', ['pr', 'list', side, branch, '--state', state, '--limit', '100', '--json', fields]);
  return JSON.parse(listed || '[]');
}

/** What `decideExistingBranch` needs, read from origin and GitHub. Any failure stops the run before it deletes. */
function existingBranchFacts(branch, base) {
  const sha = remoteHead(branch);
  if (!sha) return { sha };
  run('git', ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const committers = run('git', ['log', '--format=%ce', `origin/${base}..${sha}`])
    .split('\n')
    .filter(Boolean);
  return {
    sha,
    committers,
    // The open ones are asked for on their own: a page of every PR ever made from the branch may lack one of them
    pullRequests: [...listPullRequests('--head', branch, 'open'), ...listPullRequests('--head', branch, 'all')],
    basedOnBranch: listPullRequests('--base', branch, 'open'),
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'pull-requests': { type: 'string', default: '' },
      wait: { type: 'string', default: '0' },
      base: { type: 'string', default: '' },
    },
  });
  const [command, ...args] = positionals;
  if (command === 'mode') {
    await printMode(parseNumber(args[0]));
  } else if (command === 'plan') {
    const selected = parsePullRequestList(values['pull-requests']);
    print(await planWithCommits(parseNumber(args[0]), selected, parseNumber(values.wait)));
  } else if (command === 'apply') {
    print(applyPlan(readJson(args[0]), values.base));
  } else if (command === 'pick' && args.length > 0) {
    const pick = applyCommits(args);
    if (pick.message) console.error(pick.message);
    if (pick.status !== 0) process.exit(1);
  } else if (command === 'render' && (args[0] === 'pull-request' || args[0] === 'issue')) {
    const [kind, resultFile, defaultBranch, branch] = args;
    const result = readJson(resultFile);
    print(kind === 'issue' ? renderIssue(result, defaultBranch, branch) : renderPullRequest(result, defaultBranch));
  } else if (command === 'branch' && args.length === 3) {
    const [number, branch, base] = args;
    const facts = existingBranchFacts(branch, base);
    const decision = decideExistingBranch(facts);
    const left = decision.action === 'keep' || decision.action === 'leave';
    const context = { number: parseNumber(number), branch, base };
    print({ ...decision, sha: facts.sha, comment: left ? renderBranchLeftAlone(decision, context) : '' });
  } else {
    console.error(
      'Usage: node scripts/cherry-pick-stack.mjs <mode|plan|apply|pick|render|branch> ... (see the file header)',
    );
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
