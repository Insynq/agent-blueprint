// The worktree tool removes folders and deletes branches, so what it calls
// "finished" has to be proved by commits, never by a branch's name. A branch
// name that once had a merged pull request used to be enough: the tool then
// counted its unpushed commits as zero and force-deleted it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GIT_ENV, ROOT, git, runNode, tmpDir, write } from './helpers.mjs';

const TOOL = path.join(ROOT, '_dev', 'tools', 'worktrees.mjs');
const skip = process.platform === 'win32' ? 'the stand-in for gh is a script with a #! line' : false;

// A stand-in for the GitHub command line. It answers `gh pr list --head <branch>`
// from a JSON file, so no test touches the network.
function fakeGh(dir, answers) {
  const bin = path.join(dir, 'bin');
  const data = path.join(dir, 'gh-answers.json');
  write(data, JSON.stringify(answers));
  write(path.join(bin, 'gh'), [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    'const a = process.argv.slice(2);',
    'const head = a[a.indexOf("--head") + 1];',
    'const all = JSON.parse(fs.readFileSync(' + JSON.stringify(data) + ', "utf8"));',
    'process.stdout.write(JSON.stringify(all[head] || []));',
  ].join('\n') + '\n');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  return { bin, set: (next) => write(data, JSON.stringify(next)) };
}

// A project with a remote, one branch in a worktree, pushed, and its change
// squash-merged into the default branch the way a merged pull request leaves it.
function scene(branch = 'feature') {
  const dir = tmpDir('worktrees');
  const origin = path.join(dir, 'origin.git');
  const main = path.join(dir, 'project');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, main);
  write(path.join(main, 'README.md'), 'start\n');
  write(path.join(main, '.gitignore'), '.claude/worktrees/\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'start');
  git(main, 'push', '-q', '-u', 'origin', 'main');
  git(main, 'remote', 'set-head', 'origin', 'main');

  const wt = path.join(main, '.claude', 'worktrees', branch);
  git(main, 'worktree', 'add', '-q', '-b', branch, wt, 'origin/main');
  write(path.join(wt, 'feature.txt'), 'the feature\n');
  git(wt, 'add', '-A');
  git(wt, 'commit', '-q', '-m', 'add the feature');
  git(wt, 'push', '-q', '-u', 'origin', branch);
  const mergedHead = git(wt, 'rev-parse', 'HEAD');

  // The squash merge: the same change as one new commit on the default branch.
  git(main, 'merge', '-q', '--squash', branch);
  git(main, 'commit', '-q', '-m', 'add the feature (squash)');
  git(main, 'push', '-q', 'origin', 'main');

  const gh = fakeGh(dir, { [branch]: [{ number: 7, headRefOid: mergedHead }] });
  const env = { ...GIT_ENV, PATH: gh.bin + path.delimiter + process.env.PATH };
  const run = (...args) => runNode(TOOL, args, { cwd: main, env });
  const branchExists = () => git(main, 'branch', '--list', branch) !== '';
  return { dir, main, wt, branch, mergedHead, gh, run, branchExists };
}

test('the ordinary finished case is still removed', { skip }, () => {
  const s = scene();
  const report = s.run();
  assert.match(report.stdout, /finished\s+feature/);
  assert.match(report.stdout, /pull request #7 merged/);

  const r = s.run('--prune');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(s.wt), 'the finished worktree is removed');
  assert.ok(!s.branchExists(), 'and its branch with it');
});

test('finished is still removed when the remote branch was deleted after the merge', { skip }, () => {
  const s = scene();
  git(s.main, 'push', '-q', 'origin', '--delete', s.branch);
  git(s.main, 'fetch', '-q', '--prune');

  s.run('--prune');
  assert.ok(!fs.existsSync(s.wt));
  assert.ok(!s.branchExists());
});

test('a reused branch is kept when the remote branch was deleted after the merge', { skip }, () => {
  const s = scene();
  git(s.main, 'push', '-q', 'origin', '--delete', s.branch);
  git(s.main, 'fetch', '-q', '--prune');
  write(path.join(s.wt, 'next.txt'), 'work that exists only here\n');
  git(s.wt, 'add', '-A');
  git(s.wt, 'commit', '-q', '-m', 'new work on a reused branch');
  const tip = git(s.wt, 'rev-parse', 'HEAD');

  s.run('--prune');
  assert.ok(fs.existsSync(path.join(s.wt, 'next.txt')));
  assert.equal(git(s.main, 'rev-parse', s.branch), tip);
});

test('a branch reused after its pull request merged keeps its new unpushed commits', { skip }, () => {
  const s = scene();
  // The same branch name gets new work that has been pushed nowhere.
  write(path.join(s.wt, 'next.txt'), 'work that exists only here\n');
  git(s.wt, 'add', '-A');
  git(s.wt, 'commit', '-q', '-m', 'new work on a reused branch');
  const tip = git(s.wt, 'rev-parse', 'HEAD');
  assert.notEqual(tip, s.mergedHead);

  const report = s.run();
  assert.doesNotMatch(report.stdout, /finished\s+feature/, 'a name match alone must not mean finished');

  const r = s.run('--prune');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(s.wt, 'next.txt')), 'the worktree and its work are still there');
  assert.ok(s.branchExists(), 'the branch is still there');
  assert.equal(git(s.main, 'rev-parse', s.branch), tip, 'and still points at the new commit');
  assert.match(r.stdout, /Nothing to remove\./);
});

test('a reused branch whose new commits were pushed is not removed either', { skip }, () => {
  const s = scene();
  write(path.join(s.wt, 'next.txt'), 'work in flight\n');
  git(s.wt, 'add', '-A');
  git(s.wt, 'commit', '-q', '-m', 'new work on a reused branch');
  git(s.wt, 'push', '-q', 'origin', s.branch);

  s.run('--prune');
  assert.ok(fs.existsSync(s.wt));
  assert.ok(s.branchExists());
});

test('a locked worktree is never removed', { skip }, () => {
  const s = scene();
  git(s.main, 'worktree', 'lock', '--reason', 'something is served from here', s.wt);

  const r = s.run('--prune');
  assert.match(r.stdout, /locked\s+feature/);
  assert.ok(fs.existsSync(s.wt));
  assert.ok(s.branchExists());
});

test('a worktree on the keep list is never removed', { skip }, () => {
  const s = scene();
  write(path.join(s.main, '.claude', 'worktrees.keep'), '# kept on purpose\n\n' + s.branch + '   # a running service uses this folder\n');

  const r = s.run('--prune');
  assert.match(r.stdout, /kept\s+feature/);
  assert.ok(fs.existsSync(s.wt));
  assert.ok(s.branchExists());

  // The hook line does not ask anyone to remove it.
  assert.doesNotMatch(s.run('--hook').stdout, /finished/);

  // Taken off the list, it is an ordinary finished worktree again.
  fs.rmSync(path.join(s.main, '.claude', 'worktrees.keep'));
  s.run('--prune');
  assert.ok(!fs.existsSync(s.wt));
});

test('the keep list also matches a folder name or a path', { skip }, () => {
  for (const entry of ['.claude/worktrees/named-by-path', 'named-by-path/']) {
    const s = scene('topic');
    // The folder is deliberately not named after the branch.
    const moved = path.join(s.main, '.claude', 'worktrees', 'named-by-path');
    git(s.main, 'worktree', 'move', s.wt, moved);
    write(path.join(s.main, '.claude', 'worktrees.keep'), entry + '\n');
    const r = s.run('--prune');
    assert.match(r.stdout, /kept\s+topic/, 'entry ' + entry);
    assert.ok(fs.existsSync(moved), 'entry ' + entry);
  }
});

test('without the pull request head commit, a name match proves nothing', { skip }, () => {
  const s = scene();
  // An older answer shape with no commit in it.
  s.gh.set({ [s.branch]: [{ number: 7 }] });
  s.run('--prune');
  assert.ok(fs.existsSync(s.wt));
  assert.ok(s.branchExists());
});
