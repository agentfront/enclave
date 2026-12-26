import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { plainText, renderNote, textBlock } from './cherry-pick-handoff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'cherry-pick-handoff.mjs');
const conflict = {
  releaseBranch: 'release/1.11.x',
  targetBranch: 'main',
  pullRequest: { number: 21, title: 'fix(sdk): the change', author: 'octocat', authorId: 583231 },
};

describe('the note', () => {
  test('text of the other job has no control or formatting characters and is cut', () => {
    assert.equal(plainText('one\r\ntwo\u001b[31m\u202e three\tfour\u0000 \n'), 'one\ntwo[31m three\tfour');
    assert.equal(plainText('x'.repeat(4001)), `${'x'.repeat(4000)}\n[cut]`);
    assert.equal(plainText('\u{1F600}'.repeat(5), 3), `${'\u{1F600}'.repeat(3)}\n[cut]`);
  });

  test('no line of a text ends its block', () => {
    assert.equal(textBlock('a\n```\n@someone'), '````text\na\n```\n@someone\n````');
    assert.equal(textBlock('plain'), '```text\nplain\n```');
  });

  test('says what happened, and what the job noted', () => {
    assert.equal(
      renderNote(conflict, { taken: true, note: 'Kept both sides.' }),
      [
        '## Conflicts resolved by Codex',
        'Codex resolved the conflicts of the cherry-pick of #21 to `main`. Review the resolution before merging.',
        'The run log has the output of the job. It noted:',
        '```text\nKept both sides.\n```',
      ].join('\n\n'),
    );
    assert.equal(
      renderNote(conflict, { taken: false, reason: 'No resolution was handed over.' }),
      [
        '## The conflicts are not resolved',
        'No resolution was handed over. The conflicts of the cherry-pick of #21 to `main` need a resolution by hand.',
        'The run log has the output of the job.',
      ].join('\n\n'),
    );
  });
});

describe('the jobs', () => {
  const workflow = (name) => fs.readFile(path.join(__dirname, '..', '.github', 'workflows', name), 'utf8');

  test('the one that runs Codex and the checks can only read, and gets no token', async () => {
    const resolve = await workflow('cherry-pick-resolve.yml');
    assert.deepEqual(
      resolve.match(/^\s*permissions:\n(\s+\S.*\n)+?(?=\s*\n|\s+env:)/gm)?.map((text) => text.trim()),
      ['permissions:\n  contents: read', 'permissions:\n      contents: read'],
    );
    assert.doesNotMatch(resolve, /GITHUB_TOKEN|GH_TOKEN|github\.token|: write/);
    assert.match(resolve, /persist-credentials: false/);
    assert.deepEqual([...new Set(resolve.match(/secrets\.\w+/g))], ['secrets.OPENAI_API_KEY']);
  });

  test('the ones that push install and run nothing of the repository but the scripts', async () => {
    const publish = await workflow('cherry-pick-prompt.yml');
    assert.doesNotMatch(publish, /codex-action|setup-node|\b(npx|npm|yarn|nx)\b|secrets: inherit/);
    assert.equal(publish.match(/uses: \.\/\.github\/workflows\/cherry-pick-resolve\.yml/g).length, 2);
    assert.equal(publish.match(/permissions:\n {6}contents: read\n {4}uses: /g).length, 2);
  });
});

/** Commits of the submodule. It is not checked out, so they need not exist. */
const PINS = { start: '1'.repeat(40), pullRequest: '2'.repeat(40), main: '3'.repeat(40), other: '4'.repeat(40) };

describe('accept', () => {
  let scratch;
  let origin;
  let maker;
  let repo;
  let dir;
  let base;
  /** The PR on the release branch, and one that moves the submodule as well */
  let change;
  let changeWithPin;

  function gitIn(cwd, ...args) {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }

  const git = (...args) => gitIn(maker, ...args);

  async function write(file, content) {
    await fs.mkdir(path.dirname(path.join(maker, file)), { recursive: true });
    await fs.writeFile(path.join(maker, file), content);
  }

  function commit(message = 'A message of the other job') {
    git('add', '--all');
    git('commit', '--quiet', '--message', message);
    return git('rev-parse', 'HEAD');
  }

  function handOver(...refs) {
    git(
      'bundle',
      'create',
      '--quiet',
      path.join(dir, 'resolution.bundle'),
      ...(refs.length > 0 ? refs : ['HEAD']),
      `^${base}`,
    );
  }

  function setPin(commitOfModule) {
    git('update-index', '--add', '--cacheinfo', `160000,${commitOfModule},module`);
  }

  function pinOf(commit) {
    return gitIn(repo, 'ls-tree', '--format=%(objectname)', commit, 'module');
  }

  async function accept(...commits) {
    const pullRequest = { ...conflict.pullRequest, commits: commits.length > 0 ? commits : [change] };
    const conflictFile = path.join(scratch, 'conflict.json');
    const noteFile = path.join(scratch, 'note.md');
    await fs.writeFile(conflictFile, JSON.stringify({ ...conflict, pullRequest }));
    await fs.rm(noteFile, { force: true });
    const res = spawnSync(process.execPath, [scriptPath, 'accept', dir, conflictFile, base, noteFile], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_RUN_ID: '' },
    });
    return {
      status: res.status,
      commit: res.stdout.trim(),
      stderr: res.stderr,
      note: await fs.readFile(noteFile, 'utf8'),
    };
  }

  async function assertRefused(reason, ...commits) {
    const result = await accept(...commits);
    assert.equal(result.status, 1);
    assert.equal(result.commit, '');
    assert.match(result.stderr, reason);
    assert.match(result.note, /^## The conflicts are not resolved\n/);
    assert.match(result.note, reason);
    return result;
  }

  before(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-pick-handoff-'));
    origin = path.join(scratch, 'origin');
    maker = origin;
    await fs.mkdir(origin);
    git('init', '--quiet', '--initial-branch', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    await write('shared.txt', 'one\n');
    await write('old.txt', 'old\n');
    await write('.github/workflows/ci.yml', 'on: push\n');
    await fs.symlink('shared.txt', path.join(maker, 'link'));
    await fs.mkdir(path.join(maker, 'module'));
    git('add', '--all');
    setPin(PINS.start);
    git('commit', '--quiet', '--message', 'chore: start');
    const start = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', '-b', 'release');
    await write('shared.txt', 'one, from the release branch\n');
    change = commit('fix(sdk): the change (#21)');
    setPin(PINS.pullRequest);
    git('commit', '--quiet', '--message', 'fix(sdk): the change, part two (#21)');
    changeWithPin = git('rev-parse', 'HEAD');
    git('checkout', '--quiet', 'main');
    assert.equal(git('rev-parse', 'HEAD'), start);
    setPin(PINS.main);
    git('commit', '--quiet', '--message', 'chore: main has a submodule commit of its own');
    base = git('rev-parse', 'HEAD');
    repo = path.join(scratch, 'repo');
    gitIn(scratch, 'clone', '--quiet', origin, repo);
    gitIn(repo, 'config', 'user.email', 'publisher@example.com');
    gitIn(repo, 'config', 'user.name', 'Publisher');
  });

  after(() => fs.rm(scratch, { recursive: true, force: true }));

  beforeEach(async () => {
    maker = path.join(scratch, 'maker');
    dir = path.join(scratch, 'handed-over');
    await fs.rm(maker, { recursive: true, force: true });
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir);
    gitIn(scratch, 'clone', '--quiet', origin, maker);
    git('config', 'user.email', 'maker@example.com');
    git('config', 'user.name', 'Maker');
  });

  test('takes the files of one commit, under a message and a committer of its own', async () => {
    await write('shared.txt', 'one\ntwo\n');
    await write('docs/new.txt', 'new\n');
    await write('run.sh', '#!/bin/sh\n');
    await fs.chmod(path.join(maker, 'run.sh'), 0o755);
    await fs.rm(path.join(maker, 'old.txt'));
    const handedOver = commit();
    handOver();
    await fs.writeFile(path.join(dir, 'note.md'), 'Kept both lines.\n');

    const result = await accept();
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(result.commit, handedOver);
    const show = (format) => gitIn(repo, 'show', '--no-patch', `--format=${format}`, result.commit);
    assert.equal(show('%T'), git('rev-parse', 'HEAD^{tree}'));
    assert.equal(show('%P'), base);
    assert.equal(show('%an %ae %cn %ce'), 'Publisher publisher@example.com Publisher publisher@example.com');
    assert.match(show('%B'), /^Cherry-pick: fix\(sdk\): the change\n\nCherry-picked from #21 /);
    assert.match(show('%B'), /\nConflicts resolved by Codex\.\n/);
    assert.match(result.note, /^## Conflicts resolved by Codex\n[^]*```text\nKept both lines\.\n```\n$/);
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), base);
  });

  test('refuses when nothing, or no bundle, was handed over', async () => {
    await assertRefused(/No resolution was handed over\./);
    await fs.writeFile(path.join(dir, 'resolution.bundle'), 'not a bundle\n');
    await assertRefused(/The resolution cannot be read\./);
    await fs.rm(path.join(dir, 'resolution.bundle'));
    await fs.symlink(path.join(scratch, 'conflict.json'), path.join(dir, 'resolution.bundle'));
    await assertRefused(/No resolution was handed over\./);
  });

  test('refuses anything but one commit on the base', async () => {
    const reason = /The resolution is not one commit on the commit the PR was picked onto\./;
    await write('a.txt', 'a\n');
    commit();
    await write('b.txt', 'b\n');
    commit();
    handOver();
    await assertRefused(reason);

    git('reset', '--hard', '--quiet', base);
    await write('a.txt', 'a\n');
    commit();
    git('branch', 'other');
    handOver('HEAD', 'other');
    await assertRefused(reason);

    git('checkout', '--quiet', '--orphan', 'unrelated');
    commit();
    git('bundle', 'create', '--quiet', path.join(dir, 'resolution.bundle'), 'HEAD');
    await assertRefused(reason);
  });

  test('refuses a change under .github or of .gitmodules', async () => {
    for (const file of ['.github/workflows/ci.yml', '.github/actions/new/action.yml', '.gitmodules']) {
      git('reset', '--hard', '--quiet', base);
      await write(file, 'changed: true\n');
      commit();
      handOver();
      const { note, stderr } = await assertRefused(/The resolution changes files under `\.github\/` or `\.gitmodules`/);
      assert.ok(note.includes(`\n${file}\n`), note);
      // The log has the reason only: a path could be read as a command of the workflow
      assert.equal(
        stderr.trim(),
        'The resolution changes files under `.github/` or `.gitmodules`, which is done by hand.',
      );
    }
  });

  test('sets the submodule to the commit of a PR that moves it, whether the resolution did or not', async () => {
    for (const pin of [PINS.main, PINS.pullRequest]) {
      git('reset', '--hard', '--quiet', base);
      await write('shared.txt', 'one, from both\n');
      git('add', '--all');
      setPin(pin);
      git('commit', '--quiet', '--message', 'resolved');
      handOver();
      const result = await accept(change, changeWithPin);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(pinOf(result.commit), PINS.pullRequest);
      assert.equal(gitIn(repo, 'show', `${result.commit}:shared.txt`), 'one, from both');
    }
  });

  test('leaves the submodule as the target branch has it when the PR does not move it', async () => {
    await write('shared.txt', 'one, from both\n');
    commit();
    handOver();
    const result = await accept(change);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pinOf(result.commit), PINS.main);
  });

  test('refuses a resolution with the submodule at another commit, or without it', async () => {
    const reason = /The resolution changes a submodule or a symbolic link/;
    const resolutions = [
      { pin: PINS.other, commits: [change, changeWithPin] },
      { pin: PINS.other, commits: [change] },
      // The commit of a PR counts for that PR only
      { pin: PINS.pullRequest, commits: [change] },
      { pin: undefined, commits: [change, changeWithPin] },
    ];
    for (const { pin, commits } of resolutions) {
      git('reset', '--hard', '--quiet', base);
      await write('shared.txt', 'one, from both\n');
      git('add', '--all');
      if (pin) setPin(pin);
      else git('update-index', '--force-remove', 'module');
      git('commit', '--quiet', '--message', 'resolved');
      handOver();
      const { note } = await assertRefused(reason, ...commits);
      assert.ok(note.includes('\nmodule\n'), note);
    }
  });

  test('refuses a change of a symbolic link', async () => {
    const reason = /The resolution changes a submodule or a symbolic link/;
    for (const target of ['../../outside', 'old.txt']) {
      git('reset', '--hard', '--quiet', base);
      await fs.rm(path.join(maker, 'link'));
      await fs.symlink(target, path.join(maker, 'link'));
      commit();
      handOver();
      await assertRefused(reason);
    }
  });

  test('refuses a resolution that changes nothing, or too much', async () => {
    git('commit', '--quiet', '--allow-empty', '--message', 'nothing');
    handOver();
    await assertRefused(/The resolution changes nothing\./);

    git('reset', '--hard', '--quiet', base);
    await write('large.txt', 'x'.repeat(21 * 1024 * 1024));
    commit();
    handOver();
    await assertRefused(/The files of the resolution are too large\./);

    git('reset', '--hard', '--quiet', base);
    await Promise.all(Array.from({ length: 501 }, (_, i) => write(`many/${i}.txt`, `${i}\n`)));
    commit();
    handOver();
    await assertRefused(/The resolution changes too many files\./);
  });
});
