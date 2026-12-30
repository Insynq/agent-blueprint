// The worktree tool removes folders and deletes branches, so what it calls
// "finished" has to be proved by commits, never by a branch's name. If a name
// that once had a merged pull request were enough, new unpushed commits on a
// branch of that name would be counted as pushed and deleted with it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GIT_ENV, ROOT, git, runNode, tmpDir, write } from './helpers.mjs';

const TOOL = path.join(ROOT, '_dev', 'tools', 'worktrees.mjs');
const skip = process.platform === 'win32' ? 'the stand-in for gh is a script with a #! line' : false;

// A stand-in for the GitHub command line. It answers `gh pr list --head <branch>`
// from a JSON file, so no test touches the network. `during` is extra script
// run while it answers, to make something happen between check and removal.
function fakeGh(dir, answers, during = '') {
  const bin = path.join(dir, 'bin');
  const data = path.join(dir, 'gh-answers.json');
  write(data, JSON.stringify(answers));
  write(path.join(bin, 'gh'), [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    'const a = process.argv.slice(2);',
    'const head = a[a.indexOf("--head") + 1];',
    'const all = JSON.parse(fs.readFileSync(' + JSON.stringify(data) + ', "utf8"));',
    during,
    'process.stdout.write(JSON.stringify(all[head] || []));',
  ].join('\n') + '\n');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  return { bin, set: (next) => write(data, JSON.stringify(next)) };
}

// A project with a remote, one branch in a worktree, pushed, and its change
// squash-merged into the default branch the way a merged pull request leaves it.
function scene(branch = 'feature', { during = '' } = {}) {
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

  const gh = fakeGh(dir, { [branch]: [{ number: 7, headRefOid: mergedHead, baseRefName: 'main' }] }, during);
  const env = { ...GIT_ENV, PATH: gh.bin + path.delimiter + process.env.PATH };
  const run = (...args) => runNode(TOOL, args, { cwd: main, env });
  const branchExists = () => git(main, 'branch', '--list', branch) !== '';
  const keep = (content) => write(path.join(main, '.claude', 'worktrees.keep'), content);
  return { dir, main, wt, branch, mergedHead, gh, run, branchExists, keep };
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

// ---- The merged head may be ahead of the local branch ----

test('a branch whose tip is inside the merged pull request is finished', { skip }, () => {
  const s = scene();
  // The pull request got one more commit from elsewhere before it merged, so
  // its head contains this branch's tip without being equal to it.
  const tip = git(s.wt, 'rev-parse', 'HEAD');
  const tree = git(s.wt, 'rev-parse', 'HEAD^{tree}');
  const later = git(s.wt, 'commit-tree', tree, '-p', tip, '-m', 'a review fix pushed from another machine');
  git(s.wt, 'push', '-q', 'origin', later + ':refs/heads/' + s.branch);
  git(s.main, 'fetch', '-q');
  s.gh.set({ [s.branch]: [{ number: 8, headRefOid: later, baseRefName: 'main' }] });

  const r = s.run('--prune');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pull request #8 merged/);
  assert.ok(!fs.existsSync(s.wt), 'removed: every commit on it is in the merged pull request');
  assert.ok(!s.branchExists());
});

test('a pull request merged into another branch does not count as landed', { skip }, () => {
  const s = scene();
  // A stacked pull request: merged, but into a branch that is not the default.
  git(s.main, 'push', '-q', 'origin', '--delete', s.branch);
  git(s.main, 'reset', '-q', '--hard', 'HEAD~1');
  git(s.main, 'push', '-q', '-f', 'origin', 'main');
  git(s.main, 'fetch', '-q', '--prune');
  s.gh.set({ [s.branch]: [{ number: 7, headRefOid: s.mergedHead, baseRefName: 'stack-base' }] });

  s.run('--prune');
  assert.ok(fs.existsSync(s.wt));
  assert.ok(s.branchExists());
});

// ---- A commit between the check and the removal ----

test('a commit made after the branch was checked keeps the worktree and the branch', { skip }, () => {
  // The stand-in for gh commits in the worktree while it answers, which is
  // after the tool read the branch tip and before it removes anything.
  const during = [
    'const cp = require("child_process");',
    'const wt = process.cwd() + "/.claude/worktrees/feature";',
    'fs.writeFileSync(wt + "/late.txt", "committed during the check\\n");',
    'cp.execFileSync("git", ["add", "-A"], { cwd: wt });',
    'cp.execFileSync("git", ["commit", "-q", "-m", "late work"], { cwd: wt });',
  ].join('\n');
  const s = scene('feature', { during });

  s.run('--prune');
  const tip = git(s.wt, 'rev-parse', 'HEAD');
  assert.ok(fs.existsSync(path.join(s.wt, 'late.txt')), 'the worktree is still there');
  assert.ok(s.branchExists(), 'the branch is still there');
  assert.equal(git(s.main, 'rev-parse', s.branch), tip, 'and holds the late commit');
});

// ---- The keep list: spellings that must count ----

const SPELLINGS = [
  ['a leading ./', './.claude/worktrees/feature'],
  ['a capital letter', 'Feature'],
  ['double quotes', '"feature"'],
  ['single quotes', "'feature'"],
  ['a list item', '- feature'],
  ['a comment with no space before #', 'feature#note'],
  ['a full ref name', 'refs/heads/feature'],
];

for (const [what, entry] of SPELLINGS) {
  test('the keep list honors ' + what + ' (' + entry + ')', { skip }, () => {
    const s = scene();
    s.keep(entry + '\n');
    const r = s.run('--prune');
    assert.match(r.stdout, /kept\s+feature/, r.stdout + r.stderr);
    assert.ok(fs.existsSync(s.wt));
    assert.ok(s.branchExists());
  });
}

test('the keep list honors a full path typed through a symbolic link', { skip }, () => {
  const s = scene();
  const link = path.join(s.dir, 'link-to-project');
  fs.symlinkSync(s.main, link);
  s.keep(path.join(link, '.claude', 'worktrees', 'feature') + '\n');
  const r = s.run('--prune');
  assert.match(r.stdout, /kept\s+feature/, r.stdout + r.stderr);
  assert.ok(fs.existsSync(s.wt));
});

test('the keep list honors a file saved as UTF-16', { skip }, () => {
  const s = scene();
  // What `echo feature > file` writes in older Windows PowerShell.
  const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('feature\r\n', 'utf16le')]);
  fs.mkdirSync(path.join(s.main, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(s.main, '.claude', 'worktrees.keep'), body);
  const r = s.run('--prune');
  assert.match(r.stdout, /kept\s+feature/, r.stdout + r.stderr);
  assert.ok(fs.existsSync(s.wt));
});

test('a keep-list line that matches no worktree stops --prune and is printed', { skip }, () => {
  const s = scene();
  s.keep('featuer\n');
  const report = s.run();
  assert.match(report.stdout, /"featuer"/);
  assert.match(report.stdout, /match no worktree/);
  assert.match(s.run('--hook').stdout, /match no worktree/);

  const r = s.run('--prune');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Nothing removed/);
  assert.ok(fs.existsSync(s.wt), 'nothing is removed while the list has a line that matches nothing');
  assert.ok(s.branchExists());
});

// ---- Kept and locked worktrees whose folder is away ----

test('a keep-listed worktree whose folder is away keeps its git record', { skip }, () => {
  const s = scene();
  s.keep(s.branch + '\n');
  const away = path.join(s.dir, 'away');
  fs.renameSync(s.wt, away);

  const r = s.run('--prune');
  assert.match(r.stdout, /kept\s+feature/, r.stdout);
  fs.renameSync(away, s.wt);
  assert.match(git(s.main, 'worktree', 'list'), /worktrees\/feature/, 'the record was not pruned');
  assert.ok(s.branchExists());
});

test('a locked worktree whose folder is away is reported as locked, not removed', { skip }, () => {
  const s = scene();
  git(s.main, 'worktree', 'lock', s.wt);
  const away = path.join(s.dir, 'away');
  fs.renameSync(s.wt, away);

  const r = s.run('--prune');
  assert.match(r.stdout, /locked\s+feature/, r.stdout);
  assert.doesNotMatch(r.stdout, /Removed 1/);
});
