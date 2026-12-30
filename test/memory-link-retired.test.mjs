// The framework no longer links Claude Code's memory into a committed folder:
// memory stays on each machine. These checks keep the pieces in step, so the
// offer cannot come back in one file while the script is gone from another.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT, read } from './helpers.mjs';

const manifest = JSON.parse(read(path.join(ROOT, '.framework-manifest.json')));

// Which files ship is read from git. In a copy that is not a git checkout
// (a downloaded archive), the checks that need that list are skipped.
let inCheckout = true;
try { execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, stdio: 'ignore' }); } catch { inCheckout = false; }
const needsGit = inCheckout ? false : 'not a git checkout, so the list of shipped files cannot be read';

// Files a project receives: everything tracked except the framework's own
// development files, its history and its tests.
function shippedFiles() {
  const never = ['framework-dev/', 'test/', 'node_modules/', 'FRAMEWORK_CHANGELOG.md'];
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(Boolean)
    .filter((f) => !never.some((n) => f === n || f.startsWith(n)))
    .filter((f) => fs.existsSync(path.join(ROOT, f)));
}

test('the link script is gone and nothing that ships still points to it', { skip: needsGit }, () => {
  assert.ok(!fs.existsSync(path.join(ROOT, '_dev', 'tools', 'setup-memory-symlink.sh')));
  const mentions = shippedFiles().filter((f) => read(path.join(ROOT, f)).includes('setup-memory-symlink'));
  assert.deepEqual(mentions, []);
});

test('/preflight does not offer to link or commit memory', () => {
  const skill = read(path.join(ROOT, '.claude', 'skills', 'preflight', 'SKILL.md'));
  assert.doesNotMatch(skill, /memory/i);
});

test('the framework ships nothing under .claude/memory/ and never writes there', () => {
  if (inCheckout) assert.deepEqual(shippedFiles().filter((f) => f.startsWith('.claude/memory/')), []);
  // Still listed as the project's own, so a project that linked its memory
  // with an earlier version keeps a folder no update will touch.
  assert.ok(manifest.categories['project-owned'].includes('.claude/memory/'));
  assert.equal(manifest.default_action_on_conflict['.claude/memory/'], 'skip');
});

test('the docs say where memory lives', () => {
  const workflow = read(path.join(ROOT, 'docs', 'WORKFLOW.md'));
  assert.match(workflow, /memory stays on the machine that wrote it/);
  assert.match(workflow, /copy what matters from it into the tracked files/);
});
