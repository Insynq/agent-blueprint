// One machine's details (operating system, shell) must not be written into
// CLAUDE.md, which is committed and shared: the next person to run /preflight
// would overwrite them, and until then the shared file would name an operating
// system that only one collaborator uses. They go in CLAUDE.local.md, which
// git ignores.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GIT_ENV, ROOT, git, read, runNode, tmpDir, write } from './helpers.mjs';

const TOOL = path.join(ROOT, '_dev', 'tools', 'machine-details.mjs');
const POINTER_HINT = 'CLAUDE.local.md';

// A committed CLAUDE.md that still carries another machine's details, the way
// the earlier /preflight wrote them.
const SHARED = [
  '# Project',
  '',
  '## Environment',
  '- Agent: Some Agent',
  '- OS: PlanNine 4',
  '- Shell: rc',
  '- Captured: 2020-01-01',
  '',
  '## Overview',
  'What the project is.',
  '',
].join('\n');

function repo(claudeMd = SHARED, gitignore = 'node_modules/\n') {
  const dir = tmpDir('machine');
  git(dir, 'init', '-q', '-b', 'main');
  write(path.join(dir, 'CLAUDE.md'), claudeMd);
  if (gitignore !== null) write(path.join(dir, '.gitignore'), gitignore);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  return dir;
}

const run = (dir, ...args) => runNode(TOOL, args, { cwd: dir, env: GIT_ENV });
const status = (dir) => git(dir, 'status', '--porcelain');

test('machine details go to a git-ignored local file, never into CLAUDE.md', () => {
  const dir = repo();
  const r = run(dir, '--agent', 'Agent On This Machine');
  assert.equal(r.status, 0, r.stderr + r.stdout);

  const local = read(path.join(dir, 'CLAUDE.local.md'));
  assert.match(local, /- Agent: Agent On This Machine/);
  assert.match(local, /- OS: \S+/);
  assert.match(local, /- Shell: \S+/);
  assert.match(local, /- Captured: \d{4}-\d{2}-\d{2}/);

  // Git does not see the local file at all, so it cannot be committed by accident.
  assert.doesNotMatch(status(dir), /CLAUDE\.local\.md/);
  assert.equal(git(dir, 'check-ignore', 'CLAUDE.local.md'), 'CLAUDE.local.md');

  // The shared file holds no machine's details any more, this one's or the other's.
  const shared = read(path.join(dir, 'CLAUDE.md'));
  assert.doesNotMatch(shared, /Agent On This Machine/);
  assert.doesNotMatch(shared, /PlanNine|- OS:|- Shell:|- Captured:/);
  assert.ok(shared.includes(POINTER_HINT), 'a neutral pointer to the local file is left');
  assert.match(shared, /## Overview\nWhat the project is\.\n$/, 'everything outside the section is untouched');
});

test('a second machine running it changes nothing that is shared', () => {
  const dir = repo();
  run(dir, '--agent', 'First Machine');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'pointer');
  assert.equal(status(dir), '');

  // Another person, another machine: a different agent name stands in for it.
  const r = run(dir, '--agent', 'Second Machine');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(status(dir), '', 'the working tree must stay clean: nothing shared was rewritten');
  assert.match(read(path.join(dir, 'CLAUDE.local.md')), /- Agent: Second Machine/);
  assert.doesNotMatch(read(path.join(dir, 'CLAUDE.local.md')), /First Machine/);
});

test('notes the person keeps in the local file are left alone', () => {
  const dir = repo();
  write(path.join(dir, 'CLAUDE.local.md'), '# My notes\n\nMy sandbox address is http://localhost:9999.\n');
  run(dir, '--agent', 'An Agent');
  run(dir, '--agent', 'An Agent, Again');
  const local = read(path.join(dir, 'CLAUDE.local.md'));
  assert.match(local, /My sandbox address is http:\/\/localhost:9999\./);
  assert.equal(local.match(/- Agent:/g).length, 1, 'one block, rewritten in place');
  assert.match(local, /- Agent: An Agent, Again/);
});

test('it refuses when the local file is committed, and writes nothing', () => {
  const dir = repo();
  write(path.join(dir, 'CLAUDE.local.md'), 'shared by mistake\n');
  git(dir, 'add', '-f', 'CLAUDE.local.md');
  git(dir, 'commit', '-q', '-m', 'committed by mistake');

  const r = run(dir, '--agent', 'An Agent');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /committed/);
  assert.equal(read(path.join(dir, 'CLAUDE.local.md')), 'shared by mistake\n');
  assert.equal(read(path.join(dir, 'CLAUDE.md')), SHARED);
  assert.equal(status(dir), '');
});

test('an Environment section it does not recognise is left as it is', () => {
  const custom = SHARED.replace('- Captured: 2020-01-01', '- Captured: 2020-01-01\n- The build only works on the office network.');
  const dir = repo(custom);
  const r = run(dir, '--agent', 'An Agent');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(read(path.join(dir, 'CLAUDE.md')), custom);
  assert.match(r.stdout, /left as it is/);
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.local.md')));
});

test('the template placeholder becomes the pointer, and --show prints what is recorded', () => {
  const dir = repo('# Project\n\n## Environment\n[TODO: written by /preflight. Agent, OS, shell.]\n\n## Overview\nText.\n');
  run(dir, '--agent', 'An Agent');
  const shared = read(path.join(dir, 'CLAUDE.md'));
  assert.doesNotMatch(shared, /\[TODO: written by \/preflight/);
  assert.ok(shared.includes(POINTER_HINT));

  const shown = run(dir, '--show');
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /- Agent: An Agent/);
});

test('the shipped CLAUDE.md and .gitignore already agree with the tool', () => {
  const dir = tmpDir('machine-shipped');
  git(dir, 'init', '-q', '-b', 'main');
  fs.copyFileSync(path.join(ROOT, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
  fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(dir, '.gitignore'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');

  const r = run(dir, '--agent', 'An Agent');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(status(dir), '', 'a new project needs no shared change at all');
});

test('the lines taken out of the Environment section are printed', () => {
  const shared = SHARED.replace('- OS: PlanNine 4', '- OS: production runs PlanNine; every script must be portable');
  const dir = repo(shared);
  const r = run(dir, '--agent', 'An Agent');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Lines taken out/);
  assert.match(r.stdout, /- OS: production runs PlanNine; every script must be portable/);
  assert.match(r.stdout, /- Shell: rc/);
});

test('a CLAUDE.md with Windows line endings keeps them', () => {
  const dir = repo(SHARED.replace(/\n/g, '\r\n'));
  write(path.join(dir, 'CLAUDE.local.md'), '# Notes\r\nKept.\r\n');
  const r = run(dir, '--agent', 'An Agent');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
    const text = read(path.join(dir, name));
    assert.doesNotMatch(text.replace(/\r\n/g, ''), /\n/, name + ' has no bare line feed');
  }
});

test('in a linked worktree the details also reach the main checkout', () => {
  const dir = repo();
  const wt = path.join(tmpDir('machine-wt'), 'side');
  git(dir, 'worktree', 'add', '-q', '-b', 'side', wt);
  const r = run(wt, '--agent', 'An Agent');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(read(path.join(wt, 'CLAUDE.local.md')), /- Agent: An Agent/);
  assert.match(read(path.join(dir, 'CLAUDE.local.md')), /- Agent: An Agent/);
  assert.doesNotMatch(status(dir), /CLAUDE\.local\.md/);

  // A second, new worktree finds the details through the main checkout.
  const wt2 = path.join(tmpDir('machine-wt2'), 'other');
  git(dir, 'worktree', 'add', '-q', '-b', 'other', wt2);
  const shown = run(wt2, '--show');
  assert.match(shown.stdout, /- Agent: An Agent/);
  assert.match(shown.stdout, /main checkout/);
});
