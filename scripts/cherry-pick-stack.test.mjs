import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  decideExistingBranch,
  parsePullRequestList,
  planStack,
  renderBranchLeftAlone,
  renderIssue,
  renderPullRequest,
  stackMode,
  WORKFLOW_COMMITTER,
} from './cherry-pick-stack.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'cherry-pick-stack.mjs');
const workflowPath = path.join(__dirname, '..', '.github', 'workflows', 'cherry-pick-prompt.yml');

function entry(number, state = 'merged') {
  return {
    number,
    title: `fix(sdk): change ${number}`,
    state: state === 'open' ? 'open' : 'closed',
    merged_at: state === 'merged' ? '2026-11-04T23:22:41Z' : null,
    user: { login: 'octocat', id: 583231 },
  };
}

function stackOf(entries, baseRef = 'release/1.11.x') {
  return { number: 1084, base: { ref: baseRef }, open: false, pull_requests: entries };
}

describe('stackMode', () => {
  test('a PR in no stack, or in a stack of one, gets its own cherry-pick', () => {
    assert.deepEqual(stackMode([], 1069), { mode: 'single' });
    assert.deepEqual(stackMode([stackOf([entry(1069)])], 1069), { mode: 'single' });
  });

  test("the stack's top PR is the one that acts", () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104)])];
    assert.deepEqual(stackMode(stacks, 1104), { mode: 'stack-top', stack: 1084, top: 1104 });
  });

  test('a PR below the top only names the stack and its top', () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104)])];
    assert.deepEqual(stackMode(stacks, 1073), { mode: 'stack-member', stack: 1084, top: 1104 });
  });

  test('a top PR closed without merging leaves the PR below it as the top', () => {
    const stacks = [stackOf([entry(1072), entry(1073), entry(1104, 'closed')])];
    assert.equal(stackMode(stacks, 1073).mode, 'stack-top');
  });

  test('a stack that is not on a release or next branch is skipped', () => {
    const stacks = [stackOf([entry(1072), entry(1073)], 'main')];
    assert.deepEqual(stackMode(stacks, 1073), { mode: 'skip', stack: 1084 });
    assert.equal(stackMode([stackOf([entry(1), entry(2)], 'next/2.0')], 2).mode, 'stack-top');
  });
});

describe('planStack', () => {
  test('includes the merged PRs bottom to top, with their authors', () => {
    const plan = planStack(stackOf([entry(1072), entry(1083), entry(1078)]));
    assert.equal(plan.releaseBranch, 'release/1.11.x');
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1083, 1078],
    );
    assert.deepEqual(plan.pullRequests[0], {
      number: 1072,
      title: 'fix(sdk): change 1072',
      author: 'octocat',
      authorId: 583231,
    });
  });

  test('a partly merged stack lists the open and the closed PRs apart', () => {
    const plan = planStack(stackOf([entry(1072), entry(1073, 'closed'), entry(1074), entry(1075, 'open')]));
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1074],
    );
    assert.deepEqual(plan.open, [1075]);
    assert.deepEqual(plan.closed, [1073]);
  });

  test('a list of PRs keeps those, in stack order', () => {
    const plan = planStack(stackOf([entry(1072), entry(1073), entry(1074), entry(1075, 'open')]), [1074, 1072, 1075]);
    assert.deepEqual(
      plan.pullRequests.map((pullRequest) => pullRequest.number),
      [1072, 1074],
    );
    assert.deepEqual(plan.open, [1075]);
  });

  test('refuses a PR that is not in the stack, and a stack that is not on a release branch', () => {
    assert.throws(() => planStack(stackOf([entry(1072)]), [1072, 999]), /Not in stack #1084: #999/);
    assert.throws(() => planStack(stackOf([entry(1072)], 'main')), /merges into main/);
  });
});

describe('parsePullRequestList', () => {
  test('reads numbers separated by commas or spaces, with or without #', () => {
    assert.deepEqual(parsePullRequestList('1072, #1073 1074,,'), [1072, 1073, 1074]);
    assert.deepEqual(parsePullRequestList(''), []);
    assert.deepEqual(parsePullRequestList(), []);
  });

  test('refuses anything else', () => {
    assert.throws(() => parsePullRequestList('1072, 10x3'), /Expected a stack or pull request number, got "10x3"/);
  });
});

describe('apply', () => {
  let repo;
  let scratch;
  const shas = {};

  function git(...args) {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }

  async function commit(subject, file, content) {
    await fs.writeFile(path.join(repo, file), content);
    git('add', '-A');
    git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD');
  }

  async function apply(pullRequests, ...options) {
    const planPath = path.join(scratch, 'plan.json');
    const plan = { stack: 1084, releaseBranch: 'release/1.11.x', open: [], closed: [], pullRequests };
    await fs.writeFile(planPath, JSON.stringify(plan));
    const res = spawnSync(process.execPath, [scriptPath, 'apply', planPath, ...options], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }

  function pullRequest(number, ...commits) {
    return { ...planStack(stackOf([entry(number)])).pullRequests[0], commits };
  }

  before(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-stack-'));
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-stack-plan-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    await commit('chore: start', 'shared.txt', 'shared\n');

    git('checkout', '-q', '-b', 'release');
    shas.first = await commit('fix(sdk): first (#11)', 'first.txt', 'first\n');
    shas.second = await commit('fix(sdk): second (#12)', 'second.txt', 'second\n');
    shas.third = await commit('fix(sdk): third (#13)', 'shared.txt', 'shared, from the release branch\n');
    shas.fourth = await commit('fix(sdk): fourth (#14)', 'fourth.txt', 'fourth\n');
    git('checkout', '-q', '-b', 'topic');
    await commit('feat: topic work', 'topic.txt', 'topic\n');
    git('checkout', '-q', 'release');
    git('merge', '-q', '--no-ff', '-m', 'Merge pull request #15 from topic', 'topic');
    shas.merge = git('rev-parse', 'HEAD');

    git('checkout', '-q', 'main');
    shas.main = await commit('fix(sdk): second, on main', 'second.txt', 'second\n');
    git('checkout', '-q', '-b', 'other');
    shas.other = await commit('fix(sdk): another text', 'shared.txt', 'shared, another text\n');
    git('checkout', '-q', 'main');
  });

  after(async () => {
    await fs.rm(repo, { recursive: true, force: true });
    await fs.rm(scratch, { recursive: true, force: true });
  });

  test('sets a submodule to the commit of the last PR that moves it, whatever main has', async () => {
    const pins = { start: '1'.repeat(40), first: '2'.repeat(40), second: '3'.repeat(40), main: '4'.repeat(40) };
    const setPin = (pin) => git('update-index', '--add', '--cacheinfo', `160000,${pin},module`);
    const pinned = async (pin, file) => {
      if (file) await fs.writeFile(path.join(repo, file), `${file}\n`);
      git('add', '-A');
      setPin(pin);
      git('commit', '-q', '-m', `fix(sdk): the submodule at ${pin.slice(0, 4)}`);
      return git('rev-parse', 'HEAD');
    };
    git('checkout', '-q', '-B', 'pins', shas.main);
    await fs.mkdir(path.join(repo, 'module'), { recursive: true });
    const start = await pinned(pins.start);
    const first = await pinned(pins.first, 'pin-first.txt');
    const second = await pinned(pins.second, 'pin-second.txt');
    const third = await commit('fix(sdk): no submodule', 'pin-third.txt', 'third\n');

    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', start);
    const base = await pinned(pins.main);
    const result = await apply([pullRequest(11, first), pullRequest(12, second), pullRequest(13, third)]);
    assert.equal(result.conflict, null);
    assert.equal(result.picked.length, 3);
    const history = git('log', '--reverse', '--format=%H', `${base}..HEAD`).split('\n');
    assert.deepEqual(
      history.map((sha) => git('rev-parse', `${sha}:module`)),
      [pins.first, pins.second, pins.second],
    );

    // Alone, a PR that does not move the submodule leaves the commit main has
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', base);
    assert.equal((await apply([pullRequest(13, third)])).conflict, null);
    assert.equal(git('rev-parse', 'HEAD:module'), pins.main);

    // `pick` does the same to the index, for the commits of one PR
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', base);
    const pick = spawnSync(process.execPath, [scriptPath, 'pick', first, second], { cwd: repo, encoding: 'utf8' });
    assert.equal(pick.status, 0, pick.stderr);
    assert.equal(git('rev-parse', ':module'), pins.second);
    assert.deepEqual(git('diff', '--cached', '--name-only').split('\n'), ['module', 'pin-first.txt', 'pin-second.txt']);
    git('reset', '--hard', '--quiet');
  });

  test('pick exits 1 at a conflict', () => {
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', shas.third);
    const pick = spawnSync(process.execPath, [scriptPath, 'pick', shas.other], { cwd: repo, encoding: 'utf8' });
    assert.equal(pick.status, 1);
    assert.match(pick.stderr, /CONFLICT|could not apply/);
    git('reset', '--hard', '--quiet');
  });

  test('picks each PR as one commit, in order, and skips a PR main already has', async () => {
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', shas.main);
    const result = await apply([
      pullRequest(11, shas.first),
      pullRequest(12, shas.second),
      pullRequest(14, shas.fourth),
      pullRequest(15, shas.merge),
    ]);

    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [11, 14, 15],
    );
    assert.deepEqual(
      result.alreadyApplied.map((skipped) => skipped.number),
      [12],
    );
    assert.equal(result.conflict, null);
    assert.deepEqual(git('log', '--format=%s', `${shas.main}..HEAD`, '--reverse').split('\n'), [
      'Cherry-pick: fix(sdk): change 11',
      'Cherry-pick: fix(sdk): change 14',
      'Cherry-pick: fix(sdk): change 15',
    ]);
    assert.equal(
      git('log', '-1', '--format=%b', 'HEAD~2'),
      [
        'Cherry-picked from #11 (merged to release/1.11.x)',
        `Original commit: ${shas.first}`,
        '',
        'Co-Authored-By: octocat <583231+octocat@users.noreply.github.com>',
      ].join('\n'),
    );
    assert.equal(git('show', 'HEAD:topic.txt'), 'topic');
  });

  test('skips a PR main records as cherry-picked, although picking it again would conflict', async () => {
    git('checkout', '-q', '-B', 'picked-main', shas.main);
    await commit(
      'Cherry-pick: fix(sdk): third\n\nCherry-picked from #13 (merged to release/1.11.x)',
      'shared.txt',
      'x\n',
    );
    const start = await commit('fix(sdk): shared, edited again on main', 'shared.txt', 'shared, edited again\n');
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', start);

    const result = await apply([pullRequest(13, shas.third), pullRequest(14, shas.fourth)]);

    assert.equal(result.conflict, null);
    assert.deepEqual(
      result.alreadyApplied.map((skipped) => skipped.number),
      [13],
    );
    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [14],
    );
  });

  test('given the base branch, counts a PR this branch picked already as picked', async () => {
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', shas.main);
    await commit(
      'Cherry-pick: fix(sdk): change 11\n\nCherry-picked from #11 (merged to release/1.11.x)',
      'first.txt',
      'first\n',
    );

    const result = await apply([pullRequest(11, shas.first), pullRequest(14, shas.fourth)], '--base', shas.main);

    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [11, 14],
    );
    assert.deepEqual(result.alreadyApplied, []);
  });

  test('stops at a conflict, keeps what it picked, and leaves a clean tree', async () => {
    git('checkout', '-q', '-B', 'conflicting-main', shas.main);
    const start = await commit('fix(sdk): shared, on main', 'shared.txt', 'shared, from main\n');
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', start);

    const result = await apply([
      pullRequest(11, shas.first),
      pullRequest(13, shas.third),
      pullRequest(14, shas.fourth),
    ]);

    assert.equal(result.conflict.number, 13);
    assert.deepEqual(
      result.picked.map((picked) => picked.number),
      [11],
    );
    assert.deepEqual(
      result.remaining.map((remaining) => [remaining.number, remaining.commits]),
      [
        [13, [shas.third]],
        [14, [shas.fourth]],
      ],
    );
    assert.equal(git('rev-parse', 'HEAD~1'), start);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('refuses a working tree with changes, and leaves them as they are', async () => {
    git('checkout', '-q', '-B', 'cherry-pick/stack-1084-main', shas.main);
    const head = git('rev-parse', 'HEAD');
    await fs.writeFile(path.join(repo, 'shared.txt'), 'an edit of the maintainer\n');

    const planPath = path.join(scratch, 'plan.json');
    const plan = {
      stack: 1084,
      releaseBranch: 'release/1.11.x',
      open: [],
      closed: [],
      pullRequests: [pullRequest(13, shas.third)],
    };
    await fs.writeFile(planPath, JSON.stringify(plan));
    const res = spawnSync(process.execPath, [scriptPath, 'apply', planPath], { cwd: repo, encoding: 'utf8' });

    assert.equal(res.status, 1);
    assert.match(res.stderr, /The working tree has changes/);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(await fs.readFile(path.join(repo, 'shared.txt'), 'utf8'), 'an edit of the maintainer\n');
    git('checkout', '-q', '--', 'shared.txt');
  });
});

describe('render', () => {
  const picked = [entry(1072), entry(1073), entry(1074)].map((merged) => ({
    ...planStack(stackOf([merged])).pullRequests[0],
    commits: [`sha${merged.number}`],
  }));
  const base = { stack: 1084, releaseBranch: 'release/1.11.x', pullRequests: picked, open: [], closed: [] };

  test('the PR names the stack and its range, and lists the picked, the skipped and the unmerged PRs', () => {
    const result = { ...base, picked: picked.slice(1), alreadyApplied: picked.slice(0, 1), open: [1075], closed: [] };
    const { title, body } = renderPullRequest(result, 'main');

    assert.equal(title, 'Cherry-pick: stack #1084 (#1072–#1074)');
    assert.match(body, /### Pull requests\n- #1073 fix\(sdk\): change 1073 \(@octocat\)\n- #1074 /);
    assert.match(body, /### Already applied, skipped\n- #1072 /);
    assert.match(body, /### Not merged when this ran, left out\n- #1075\n/);
  });

  test('the issue names the PR that conflicted and the commits still to pick', () => {
    const result = {
      ...base,
      picked: picked.slice(0, 1),
      alreadyApplied: [],
      conflict: picked[1],
      remaining: picked.slice(1),
    };
    const { title, body } = renderIssue(result, 'main', 'cherry-pick/stack-1084-main');

    assert.equal(title, 'Manual cherry-pick needed: stack #1084 (#1072–#1074)');
    assert.match(body, /stopped at a merge conflict on #1073/);
    assert.match(body, /\*\*Picked so far:\*\* #1072, on the branch `cherry-pick\/stack-1084-main`/);
    assert.match(
      body,
      /START=\$\(git rev-parse HEAD\)\ngit cherry-pick sha1073 {2}# #1073\ngit reset --soft "\$START" && git commit -m 'Cherry-pick: fix\(sdk\): change 1073' -m 'Cherry-picked from #1073 \(merged to release\/1\.11\.x\)'\nSTART=\$\(git rev-parse HEAD\)\ngit cherry-pick sha1074 {2}# #1074\n/,
    );
    assert.match(body, /# Push and create PR\ngit push origin cherry-pick\/stack-1084-main\n/);
    assert.match(body, /`stack: 1084`/);
  });
});

test('the command line refuses an unknown command and a bad number', () => {
  assert.equal(spawnSync(process.execPath, [scriptPath, 'push'], { encoding: 'utf8' }).status, 2);
  const badNumber = spawnSync(process.execPath, [scriptPath, 'mode', 'abc'], { encoding: 'utf8' });
  assert.equal(badNumber.status, 1);
  assert.match(badNumber.stderr, /Expected a stack or pull request number/);
});

describe("the single-PR job's cherry-pick branch on origin", () => {
  const url = 'https://github.com/agentfront/enclave/pull/200';
  const sha = '1f672e5d7c837f72bb5495a37721a4fc62fe47fd';
  const other = 'maintainer@example.com';

  test('make the branch when origin has none', () => {
    assert.deepEqual(decideExistingBranch({ sha: '' }), { action: 'create' });
    assert.deepEqual(decideExistingBranch({}), { action: 'create' });
  });

  test('leave a branch an open PR uses alone, whoever made its commits', () => {
    const open = [{ url, state: 'OPEN', headRefOid: sha }];
    const keep = { action: 'keep', reason: 'open-pull-request', pullRequest: url };
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [other] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [WORKFLOW_COMMITTER] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, pullRequests: open, committers: [] }), keep);
  });

  test('leave a branch an open PR is based on alone, whatever became of its own PR', () => {
    const basedOnBranch = [{ url, state: 'OPEN', headRefOid: 'its own' }];
    const keep = { action: 'keep', reason: 'base-of-pull-request', pullRequest: url };
    const merged = [{ url: `${url}1`, state: 'MERGED', headRefOid: sha }];
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, committers: [] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, committers: [WORKFLOW_COMMITTER] }), keep);
    assert.deepEqual(decideExistingBranch({ sha, basedOnBranch, pullRequests: merged, committers: [other] }), keep);
  });

  test('start over on a branch with no open PR whose commits nothing needs', () => {
    assert.deepEqual(decideExistingBranch({ sha, committers: [] }), { action: 'replace', reason: 'on-base' });
    assert.deepEqual(
      decideExistingBranch({ sha, pullRequests: [{ url, state: 'MERGED', headRefOid: sha }], committers: [other] }),
      { action: 'replace', reason: 'merged' },
    );
    assert.deepEqual(
      decideExistingBranch({
        sha,
        pullRequests: [{ url, state: 'CLOSED', headRefOid: sha }],
        committers: [WORKFLOW_COMMITTER, WORKFLOW_COMMITTER],
      }),
      { action: 'replace', reason: 'leftover' },
    );
  });

  test('leave a branch with no open PR and commits the workflow did not make', () => {
    const leave = { action: 'leave', reason: 'other-commits' };
    assert.deepEqual(decideExistingBranch({ sha, committers: [WORKFLOW_COMMITTER, other] }), leave);
    assert.deepEqual(
      decideExistingBranch({ sha, pullRequests: [{ url, state: 'MERGED', headRefOid: 'older' }], committers: [other] }),
      leave,
    );
  });

  test("the workflow's own commits are the ones it makes", async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    const emails = [...workflow.matchAll(/git config user\.email "([^"]+)"/g)].map((match) => match[1]);
    assert.equal(emails.length, 4);
    assert.deepEqual([...new Set(emails)], [WORKFLOW_COMMITTER]);
  });

  test('the comment names the open PR, or the branch and how to go on', () => {
    const context = { number: 188, branch: 'fix/x-cherry-pick-main', base: 'main' };
    assert.equal(
      renderBranchLeftAlone({ action: 'keep', pullRequest: url }, context),
      [
        '## Cherry-pick PR already open',
        '',
        `${url} already uses \`fix/x-cherry-pick-main\`, so this run left that branch and its PR as they are: it did not cherry-pick #188 again, push, or open an issue.`,
        '',
        'If that PR is missing changes of #188, merge or close it first, then re-run the **Cherry-pick to main** run of #188.',
      ].join('\n'),
    );
    assert.equal(
      renderBranchLeftAlone({ action: 'keep', reason: 'base-of-pull-request', pullRequest: url }, context),
      [
        '## Cherry-pick branch left as it is',
        '',
        `${url} is open against \`fix/x-cherry-pick-main\`, and deleting that branch would close it, so this run left the branch alone: it did not cherry-pick #188, push, or open an issue.`,
        '',
        'If `main` still needs #188, merge or close that PR first, or give it another base, then re-run the **Cherry-pick to main** run of #188.',
      ].join('\n'),
    );
    assert.equal(
      renderBranchLeftAlone({ action: 'leave' }, context),
      [
        '## Cherry-pick branch left as it is',
        '',
        '`fix/x-cherry-pick-main` is already on origin with commits this workflow did not make, and no open PR uses it, so this run left it alone: it did not cherry-pick #188, push, or open an issue.',
        '',
        'If it holds the cherry-pick, open its PR against `main`. If nothing on it is needed, delete it (`git push origin --delete fix/x-cherry-pick-main`), then re-run the **Cherry-pick to main** run of #188.',
      ].join('\n'),
    );
  });

  test('the single-PR job asks the script before it deletes the branch, and deletes only the head it checked', async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8');
    assert.ok(!workflow.includes('git push origin --delete'), 'an unguarded delete of the cherry-pick branch');
    assert.equal(workflow.match(/cherry-pick-stack\.mjs" branch /g).length, 1);
    const deletes = workflow.match(/^.*--delete "\$CHERRY_BRANCH".*$/gm);
    assert.equal(deletes.length, 1);
    assert.match(
      deletes[0],
      /git push --force-with-lease="refs\/heads\/\$CHERRY_BRANCH:\$\(jq -r \.sha "\$BRANCH_STATE"\)" origin --delete/,
    );
    assert.equal(workflow.match(/outputs\.left_alone == 'true'/g).length, 1);
  });

  describe('the branch command', () => {
    let scratch;
    let repo;
    let bin;

    function git(cwd, ...args) {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    }

    function commitAs(email, subject) {
      git(repo, '-c', `user.email=${email}`, '-c', 'user.name=Someone', 'commit', '-q', '--allow-empty', '-m', subject);
      return git(repo, 'rev-parse', 'HEAD');
    }

    function branch(pullRequests = [], basedOnBranch = []) {
      const res = spawnSync(process.execPath, [scriptPath, 'branch', '188', 'fix/x-cherry-pick-main', 'main'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          FAKE_BRANCH: 'fix/x-cherry-pick-main',
          // GitHub answers with one page, the newest first
          FAKE_PRS: JSON.stringify(pullRequests.slice(0, 100)),
          FAKE_OPEN_PRS: JSON.stringify(pullRequests.filter(({ state }) => state === 'OPEN')),
          FAKE_BASED_PRS: JSON.stringify(basedOnBranch),
        },
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    }

    before(async () => {
      scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-branch-'));
      const origin = path.join(scratch, 'origin.git');
      repo = path.join(scratch, 'repo');
      bin = path.join(scratch, 'bin');
      git(scratch, 'init', '-q', '--bare', '-b', 'main', origin);
      git(scratch, 'clone', '-q', origin, repo);
      commitAs('test@example.com', 'start');
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
      // A stand-in for gh: `gh pr list` prints the PRs the test gives it, those from the branch (all of them or the
      // open ones) or those onto it.
      await fs.mkdir(bin);
      const answers = [
        '#!/bin/sh',
        'case "$*" in',
        '  "pr list --head $FAKE_BRANCH --state all "*) printf "%s" "$FAKE_PRS" ;;',
        '  "pr list --head $FAKE_BRANCH --state open "*) printf "%s" "$FAKE_OPEN_PRS" ;;',
        '  "pr list --base $FAKE_BRANCH --state open "*) printf "%s" "$FAKE_BASED_PRS" ;;',
        '  *) echo "unexpected: gh $*" >&2; exit 1 ;;',
        'esac',
        '',
      ];
      await fs.writeFile(path.join(bin, 'gh'), answers.join('\n'), { mode: 0o755 });
    });

    after(async () => {
      await fs.rm(scratch, { recursive: true, force: true });
    });

    test('a branch whose name only ends the same is not the branch', () => {
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/old/fix/x-cherry-pick-main');
      assert.deepEqual(branch(), { action: 'create', sha: '', comment: '' });
    });

    test('keep the branch of an open PR, and print the comment naming it', () => {
      git(repo, 'checkout', '-q', '-B', 'by-hand', 'origin/main');
      const sha = commitAs('maintainer@example.com', 'picked by hand');
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/fix/x-cherry-pick-main');
      const url = 'https://github.com/agentfront/enclave/pull/200';
      const out = branch([{ url, state: 'OPEN', headRefOid: sha }]);
      assert.equal(out.action, 'keep');
      assert.equal(out.sha, sha);
      assert.match(
        out.comment,
        /^## Cherry-pick PR already open\n\nhttps:\/\/github\.com\/agentfront\/enclave\/pull\/200 already uses/,
      );
      assert.equal(branch().action, 'leave');
    });

    test('keep a branch whose open PR is older than a page of its closed ones', () => {
      git(repo, 'checkout', '-q', '-B', 'leftover', 'origin/main');
      const sha = commitAs(WORKFLOW_COMMITTER, 'picked by the workflow');
      git(repo, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/fix/x-cherry-pick-main');
      const closed = Array.from({ length: 100 }, (_, i) => ({
        url: `closed ${i}`,
        state: 'CLOSED',
        headRefOid: 'old',
      }));
      const url = 'https://github.com/agentfront/enclave/pull/200';
      const out = branch([...closed, { url, state: 'OPEN', headRefOid: sha }]);
      assert.deepEqual([out.action, out.reason, out.pullRequest], ['keep', 'open-pull-request', url]);
    });

    test('keep the branch an open PR is based on, and print the comment naming that PR', () => {
      const url = 'https://github.com/agentfront/enclave/pull/200';
      const out = branch([], [{ url, state: 'OPEN', headRefOid: 'its own' }]);
      assert.deepEqual([out.action, out.reason, out.pullRequest], ['keep', 'base-of-pull-request', url]);
      assert.ok(
        out.comment.startsWith(
          `## Cherry-pick branch left as it is\n\n${url} is open against \`fix/x-cherry-pick-main\``,
        ),
      );
    });

    test("replace the workflow's own leftover with no PR, naming the head to delete", () => {
      git(repo, 'checkout', '-q', '-B', 'leftover', 'origin/main');
      const sha = commitAs(WORKFLOW_COMMITTER, 'picked by the workflow');
      git(repo, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/fix/x-cherry-pick-main');
      assert.deepEqual(branch(), { action: 'replace', reason: 'leftover', sha, comment: '' });
    });

    test('replace a branch main already has', () => {
      const sha = git(repo, 'rev-parse', 'origin/main');
      git(repo, 'push', '-q', '-f', 'origin', `${sha}:refs/heads/fix/x-cherry-pick-main`);
      assert.deepEqual(branch(), { action: 'replace', reason: 'on-base', sha, comment: '' });
    });
  });
});
