// An update must not put back a setting the project took out. The rule used
// to be "add whatever the new version has that the project lacks", which
// re-offers every removed entry for as long as the framework still ships it.

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import packs from '../lib/packs.js';
import settingsUpdate from '../lib/settings-update.js';
import { ROOT, read, runNode, tmpDir, write } from './helpers.mjs';

const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'node guard.mjs' }] };
const housekeeping = { hooks: [{ type: 'command', command: 'node housekeeping.mjs --hook', timeout: 10 }] };

// What the installed version shipped.
const BASE = {
  permissions: {
    allow: ['Read', 'Bash(git status:*)'],
    ask: ['Bash(git push:*)', 'Bash(git merge:*)'],
    deny: ['Bash(sudo:*)'],
  },
  hooks: { PreToolUse: [guard] },
};

// The project took out the whole ask list and one allow entry, and added its own.
const PROJECT = {
  permissions: {
    allow: ['Read', 'Bash', 'Bash(my-tool:*)'],
    deny: ['Bash(sudo:*)'],
  },
  hooks: { PreToolUse: [guard] },
  model: 'a-model-the-project-chose',
};

// The new version still ships everything the project removed, and adds two things.
const TARGET = {
  permissions: {
    allow: ['Read', 'Bash(git status:*)'],
    ask: ['Bash(git push:*)', 'Bash(git merge:*)'],
    deny: ['Bash(sudo:*)', 'Bash(rm -rf /:*)'],
  },
  hooks: { PreToolUse: [guard], SessionStart: [housekeeping] },
};

test('the plain union the old rule described puts removed entries back', () => {
  const union = packs.mergeSettings(PROJECT, TARGET);
  assert.deepEqual(union.permissions.ask, ['Bash(git push:*)', 'Bash(git merge:*)']);
  assert.ok(union.permissions.allow.includes('Bash(git status:*)'));
});

test('an update adds only what is new since the installed version', () => {
  const r = settingsUpdate.mergeForUpdate({ project: PROJECT, target: TARGET, base: BASE });

  assert.equal(r.merged.permissions.ask, undefined, 'the removed ask list must not come back');
  assert.deepEqual(r.merged.permissions.allow, PROJECT.permissions.allow);
  assert.deepEqual(r.merged.permissions.deny, ['Bash(sudo:*)', 'Bash(rm -rf /:*)']);
  assert.deepEqual(r.merged.hooks.SessionStart, [housekeeping]);
  assert.deepEqual(r.merged.hooks.PreToolUse, [guard]);
  assert.equal(r.merged.model, PROJECT.model);

  assert.deepEqual(r.added.map((e) => e.where).sort(), ['hooks.SessionStart', 'permissions.deny']);
  assert.deepEqual(r.declined.map((e) => e.value).sort(), ['Bash(git merge:*)', 'Bash(git push:*)', 'Bash(git status:*)']);
  assert.deepEqual(r.undetermined, []);
});

test('the project file passed in is not changed', () => {
  const before = JSON.stringify(PROJECT);
  settingsUpdate.mergeForUpdate({ project: PROJECT, target: TARGET, base: BASE });
  assert.equal(JSON.stringify(PROJECT), before);
});

test('with no installed version to compare against, nothing is added', () => {
  const r = settingsUpdate.mergeForUpdate({ project: PROJECT, target: TARGET, base: null });
  assert.deepEqual(r.merged, PROJECT);
  assert.deepEqual(r.added, []);
  assert.equal(r.undetermined.length, 5);
});

test('an entry the framework stopped shipping is reported and kept', () => {
  const target = { permissions: { allow: ['Read'], deny: [] }, hooks: {} };
  const r = settingsUpdate.mergeForUpdate({ project: BASE, target, base: BASE });
  assert.deepEqual(r.merged, BASE);
  assert.ok(r.retired.some((e) => e.where === 'permissions.deny' && e.value === 'Bash(sudo:*)'));
  assert.ok(r.retired.some((e) => e.where === 'permissions.ask'));
});

test('a hook the project left alone follows an upstream change; one it edited stays', () => {
  const slower = { hooks: [{ type: 'command', command: 'node housekeeping.mjs --hook', timeout: 30 }] };
  const base = { hooks: { SessionStart: [housekeeping] } };
  const target = { hooks: { SessionStart: [slower] } };

  const untouched = settingsUpdate.mergeForUpdate({ project: base, target, base });
  assert.deepEqual(untouched.merged.hooks.SessionStart, [slower]);
  assert.equal(untouched.updated.length, 1);

  const edited = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node housekeeping.mjs --hook', timeout: 3 }] }] } };
  const kept = settingsUpdate.mergeForUpdate({ project: edited, target, base });
  assert.deepEqual(kept.merged, edited);
  assert.equal(kept.updated.length, 0);
});

test('a new environment value is added; one the project set or removed is left alone', () => {
  const base = { env: { KEPT: '1', REMOVED: '1' } };
  const project = { env: { KEPT: 'changed by the project' } };
  const target = { env: { KEPT: '1', REMOVED: '1', FRESH: '1' } };
  const r = settingsUpdate.mergeForUpdate({ project, target, base });
  assert.deepEqual(r.merged.env, { KEPT: 'changed by the project', FRESH: '1' });
});

test('`pack.js settings` writes the proposal to the copy it is given and says what it left out', () => {
  const dir = tmpDir('settings-cli');
  const file = (name, value) => { write(path.join(dir, name), JSON.stringify(value, null, 2) + '\n'); return path.join(dir, name); };
  const from = file('target.json', TARGET);
  const base = file('base.json', BASE);
  const into = file('project.json', PROJECT);

  const r = runNode(path.join(ROOT, 'bin', 'pack.js'), ['settings', '--from', from, '--base', base, '--into', into]);
  assert.equal(r.status, 0, r.stderr);
  const merged = JSON.parse(read(into));
  assert.equal(merged.permissions.ask, undefined);
  assert.ok(merged.permissions.deny.includes('Bash(rm -rf /:*)'));
  assert.match(r.stdout, /2 new, 3 left out/);
  assert.match(r.stdout, /not added back/);

  // A dry run shows the same proposal and writes nothing.
  const again = file('project2.json', PROJECT);
  const dry = runNode(path.join(ROOT, 'bin', 'pack.js'), ['settings', '--from', from, '--base', base, '--into', again, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(read(again)), PROJECT);
});

// The same promise for `pack.js add`, which projects are told is safe to repeat.
test('re-applying an installed pack does not put back a setting the project removed', () => {
  const src = tmpDir('pack-src');
  write(path.join(src, 'packs', 'demo', 'pack.json'), JSON.stringify({
    name: 'demo',
    description: 'A pack for this test.',
    manifest: { 'framework-managed': ['demo.md'] },
    settings: { permissions: { ask: ['Bash(demo delete:*)'], deny: ['Bash(demo wipe:*)'] } },
  }));
  write(path.join(src, 'packs', 'demo', 'files', 'demo.md'), 'demo\n');

  const dir = tmpDir('pack-target');
  packs.applyPack({ sourceRoot: src, targetRoot: dir, name: 'demo' });
  const settingsFile = path.join(dir, '.claude', 'settings.json');
  assert.deepEqual(JSON.parse(read(settingsFile)).permissions.ask, ['Bash(demo delete:*)'], 'the first apply adds the pack settings');

  // The project decides it does not want to be stopped and asked.
  const mine = JSON.parse(read(settingsFile));
  delete mine.permissions.ask;
  write(settingsFile, JSON.stringify(mine, null, 2) + '\n');

  const report = packs.applyPack({ sourceRoot: src, targetRoot: dir, name: 'demo' });
  assert.equal(JSON.parse(read(settingsFile)).permissions.ask, undefined, 'the removed entry must not come back');
  assert.ok(report.notes.some((n) => n.includes('Bash(demo delete:*)') && n.includes('not added')), 'the report should name what was left out');

  // Asking for it by name still works.
  packs.applyPack({ sourceRoot: src, targetRoot: dir, name: 'demo', force: true });
  assert.deepEqual(JSON.parse(read(settingsFile)).permissions.ask, ['Bash(demo delete:*)']);
});

test('a removed hook stays removed when the framework adds a flag to its command', () => {
  const hook = (cmd) => ({ hooks: [{ type: 'command', command: cmd }] });
  const base = { hooks: { SessionStart: [hook('node "$CLAUDE_PROJECT_DIR"/_dev/tools/worktrees.mjs --hook')] } };
  const target = { hooks: { SessionStart: [hook('node "$CLAUDE_PROJECT_DIR"/_dev/tools/worktrees.mjs --hook --stale-days 21')] } };
  const project = { hooks: { SessionStart: [] } };

  const r = settingsUpdate.mergeForUpdate({ project, target, base });
  assert.deepEqual(r.merged.hooks.SessionStart, [], 'the hook the project removed does not come back');
  assert.equal(r.added.length, 0);
  assert.equal(r.declined.length, 1);

  // A project that kept the hook as shipped gets the new flag.
  const kept = settingsUpdate.mergeForUpdate({ project: base, target, base });
  assert.deepEqual(kept.merged.hooks.SessionStart, target.hooks.SessionStart);
});

test('`pack.js settings` reads a byte-order mark, keeps tab indentation, and leaves a value that is not a list', () => {
  const dir = tmpDir('settings-shape');
  const project = { permissions: { allow: 'Bash', deny: ['Bash(sudo:*)'] }, hooks: { PreToolUse: [guard] } };
  const into = path.join(dir, 'project.json');
  write(into, '﻿' + JSON.stringify(project, null, '\t') + '\n');
  const base = path.join(dir, 'base.json');
  write(base, JSON.stringify({ permissions: { allow: [], deny: ['Bash(sudo:*)'] } }));
  const from = path.join(dir, 'target.json');
  write(from, JSON.stringify({ permissions: { allow: ['NewTool'], deny: ['Bash(sudo:*)', 'Bash(wipe:*)'] } }));

  const r = runNode(path.join(ROOT, 'bin', 'pack.js'), ['settings', '--from', from, '--base', base, '--into', into]);
  assert.equal(r.status, 0, r.stderr);
  const after = read(into);
  assert.match(after, /\n\t"permissions"/, 'tab indentation is kept');
  const merged = JSON.parse(after);
  assert.equal(merged.permissions.allow, 'Bash', 'a value that is not a list is left as it is');
  assert.deepEqual(merged.permissions.deny, ['Bash(sudo:*)', 'Bash(wipe:*)']);
  assert.match(r.stdout, /Not a list/);
});
