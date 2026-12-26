#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { commitMessage, submodulesOf, treeWithSubmodules } from './cherry-pick-stack.mjs';

const USAGE = `Usage: node scripts/cherry-pick-handoff.mjs accept <dir> <conflict.json> <base> <note.md>

The job that publishes a cherry-pick (.github/workflows/cherry-pick-prompt.yml) takes the resolution of a conflict from
the job that made it (.github/workflows/cherry-pick-resolve.yml) with this command. <dir> has what that job handed over:
resolution.bundle, a git bundle whose HEAD is the resolution, and note.md. <base> is the commit the PR was picked onto.

accept  takes the files of the resolution when it is one commit on <base> that changes nothing but plain files, none of
        them under .github/. It commits them under a message made from <conflict.json>, prints that commit and moves no
        branch. A submodule is set to the commit the PR leaves it at, or stays as it is on <base>; a resolution that has
        it at another commit is not taken. Nothing from the bundle is run or checked out. It writes the note for the
        cherry-pick PR or the issue to <note.md>, and exits 1 when it does not take the resolution.`;

const RESOLUTION_REF = 'refs/cherry-pick/resolution';
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
const MAX_CHANGED_FILES = 500;
const MAX_CHANGED_BYTES = 20 * 1024 * 1024;
const MAX_NOTE_LENGTH = 4000;

/** The modes of a plain file, and of a side that has none. A link has 120000 and a submodule 160000. */
const PLAIN_MODES = ['100644', '100755', '000000'];

/** Why a resolution is not taken. `details` are texts from the resolution, such as paths: they go into the note as text. */
class Refusal extends Error {
  constructor(reason, details = []) {
    super(reason);
    this.details = details;
  }
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: MAX_CHANGED_BYTES, ...options });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr || String(result.error ?? '')).trim()}`);
  }
  return result.stdout.trim();
}

function fileSize(file) {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  return stats?.isFile() ? stats.size : undefined;
}

/** Text from the other job as text: without control and formatting characters, cut to `limit`. */
export function plainText(text, limit = MAX_NOTE_LENGTH) {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{C}\n\t]/gu, '')
    .trim();
  const characters = Array.from(clean);
  return characters.length > limit ? `${characters.slice(0, limit).join('').trimEnd()}\n[cut]` : clean;
}

/** A Markdown block that shows `text` as it is: no line in it can end the block. */
export function textBlock(text) {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

function runLog() {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId } = process.env;
  return runId ? `[The run log](${server}/${repository}/actions/runs/${runId})` : 'The run log';
}

export function renderNote({ pullRequest, targetBranch }, { taken, reason, details = [], note = '' }) {
  const pick = `the cherry-pick of #${pullRequest.number} to \`${targetBranch}\``;
  const text = plainText([...details, note].filter(Boolean).join('\n\n'));
  return [
    taken ? '## Conflicts resolved by Codex' : '## The conflicts are not resolved',
    taken
      ? `Codex resolved the conflicts of ${pick}. Review the resolution before merging.`
      : `${reason} The conflicts of ${pick} need a resolution by hand.`,
    `${runLog()} has the output of the job.${text ? ' It noted:' : ''}`,
    text && textBlock(text),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** What `git diff-tree` says the commit changes: both modes, the new blob and the path of every file. */
function changesOf(base, commit) {
  const raw = git(['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', base, commit]);
  const fields = raw.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, newMode, , blob] = fields[i].slice(1).split(' ');
    changes.push({ modes: [oldMode, newMode], blob, path: fields[i + 1] });
  }
  return changes;
}

function fetchResolution(dir, base) {
  const bundle = path.resolve(dir, 'resolution.bundle');
  const size = fileSize(bundle);
  if (size === undefined) throw new Refusal('No resolution was handed over.');
  if (size > MAX_BUNDLE_BYTES) throw new Refusal('The resolution is too large.');
  let heads;
  try {
    heads = git(['bundle', 'list-heads', bundle]).split('\n');
    git([
      ...['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules'],
      ...['--no-write-fetch-head', bundle, `+HEAD:${RESOLUTION_REF}`],
    ]);
  } catch (err) {
    throw new Refusal('The resolution cannot be read.', [err.message]);
  }
  if (heads.length !== 1) throw new Refusal('The resolution is not one commit on the commit the PR was picked onto.');
  const [commit, ...parents] = git(['rev-list', '--parents', '--max-count=1', RESOLUTION_REF]).split(' ');
  if (parents.length !== 1 || parents[0] !== base) {
    throw new Refusal('The resolution is not one commit on the commit the PR was picked onto.');
  }
  return commit;
}

/** Whether a change is a submodule at the commit the PR leaves it at: what the resolution gets in any case. */
function isExpected(entry, submodules) {
  return (
    entry.modes[1] === '160000' &&
    submodules.some((submodule) => submodule.path === entry.path && submodule.commit === entry.blob)
  );
}

function checkChanges(base, commit, submodules) {
  const changes = changesOf(base, commit).filter((entry) => !isExpected(entry, submodules));
  if (changes.length === 0) throw new Refusal('The resolution changes nothing.');
  if (changes.length > MAX_CHANGED_FILES) throw new Refusal('The resolution changes too many files.');
  const named = (entries) => entries.map((entry) => entry.path);
  const special = changes.filter((entry) => !entry.modes.every((mode) => PLAIN_MODES.includes(mode)));
  if (special.length > 0) {
    throw new Refusal('The resolution changes a submodule or a symbolic link, which is done by hand.', named(special));
  }
  const guarded = changes.filter((entry) => /^(\.github(\/|$)|\.gitmodules$)/i.test(entry.path));
  if (guarded.length > 0) {
    const reason = 'The resolution changes files under `.github/` or `.gitmodules`, which is done by hand.';
    throw new Refusal(reason, named(guarded));
  }
  const blobs = changes.filter((entry) => entry.modes[1] !== '000000').map((entry) => entry.blob);
  const sizes = git(['cat-file', '--batch-check=%(objectsize)'], { input: `${blobs.join('\n')}\n` });
  const bytes = sizes.split('\n').reduce((sum, size) => sum + Number(size), 0);
  // (Not a number when an object is missing)
  if (!(bytes <= MAX_CHANGED_BYTES)) throw new Refusal('The files of the resolution are too large.');
}

function readNote(dir) {
  const file = path.join(dir, 'note.md');
  if (fileSize(file) === undefined) return '';
  const start = Buffer.alloc(MAX_NOTE_LENGTH * 4 + 4);
  const fd = openSync(file, 'r');
  try {
    // (A character that is cut at the end becomes U+FFFD, past the limit of the note)
    return start.toString('utf8', 0, readSync(fd, start, 0, start.length, 0));
  } finally {
    closeSync(fd);
  }
}

/** The commit made from the handed over resolution, or undefined; `note` is for the cherry-pick PR or the issue. */
export function acceptResolution(dir, conflict, base) {
  const { releaseBranch, pullRequest } = conflict;
  const note = readNote(dir);
  try {
    const resolution = fetchResolution(dir, base);
    const submodules = submodulesOf(pullRequest.commits);
    checkChanges(base, resolution, submodules);
    const message = commitMessage(pullRequest, releaseBranch, ['Conflicts resolved by Codex.']);
    const tree = treeWithSubmodules(resolution, submodules);
    const commit = git(['commit-tree', tree, '-p', base, '-F', '-'], { input: message });
    return { commit, note: renderNote(conflict, { taken: true, note }) };
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    // (Only the reason: a line of `details` could be read as a command of the workflow)
    console.error(err.message);
    return { note: renderNote(conflict, { taken: false, reason: err.message, details: err.details, note }) };
  }
}

function main() {
  const [command, dir, conflictFile, base, noteFile] = process.argv.slice(2);
  if (command !== 'accept' || !noteFile || !/^[0-9a-f]{40}$/.test(base)) {
    console.error(USAGE);
    process.exit(2);
  }
  const { commit, note } = acceptResolution(dir, JSON.parse(readFileSync(conflictFile, 'utf8')), base);
  writeFileSync(noteFile, `${note}\n`);
  if (!commit) process.exit(1);
  console.log(commit);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
