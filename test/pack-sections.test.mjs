// A pack's section in CLAUDE.md holds lines the project fills in. Writing the
// section again must keep what the project wrote. Replacing the block would
// put a blank `[TODO]` back over every filled-in line; the first test here
// re-applies two packs as shipped to a filled-in project and checks for that.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import packs from '../lib/packs.js';
import { ROOT, read, runNode, tmpDir, write } from './helpers.mjs';

const SKELETON = '# Project\n\n## Overview\nA test project.\n\n' + packs.PACKS_START + '\n' + packs.PACKS_END + '\n\n## Do not\n- Nothing yet.\n';

function placeholderLines(text) {
  return text.split('\n').filter((l) => l.includes('[TODO'));
}

// Fill every placeholder the way /kickoff does: the marker is replaced and the
// rest of the line stays. A line that is nothing but a marker becomes a list.
function fillAll(text) {
  let n = 0;
  return text.split('\n').map((line) => {
    if (!line.includes('[TODO')) return line;
    n += 1;
    if (/^\[TODO[^\]]*\]$/.test(line.trim())) return '- Filled fact ' + n + 'a\n- Filled fact ' + n + 'b';
    return line.replace(/\[TODO[^\]]*\]/, 'filled fact ' + n);
  }).join('\n');
}

function project(names) {
  const dir = tmpDir('sections');
  write(path.join(dir, 'CLAUDE.md'), SKELETON);
  packs.applyPacks({ sourceRoot: ROOT, targetRoot: dir, names });
  return dir;
}

test('re-applying two packs keeps every filled-in line', () => {
  const dir = project(['app', 'devdash']);
  const file = path.join(dir, 'CLAUDE.md');
  const shipped = placeholderLines(read(file)).length;
  assert.ok(shipped >= 2, 'the shipped sections should hold placeholders to fill');

  const filled = fillAll(read(file));
  assert.equal(placeholderLines(filled).length, 0);
  fs.writeFileSync(file, filled);

  packs.applyPacks({ sourceRoot: ROOT, targetRoot: dir, names: ['app', 'devdash'] });

  const after = read(file);
  const blanked = placeholderLines(after).length;
  assert.equal(blanked, 0, blanked + ' of ' + shipped + ' filled-in line(s) were replaced by a [TODO] placeholder');
  assert.equal(after, filled, 're-applying the same packs must not change a filled-in CLAUDE.md');
});

test('every shipped pack: a filled-in section survives a re-apply', () => {
  const names = packs.listPacks(ROOT);
  const dir = project(names);
  const file = path.join(dir, 'CLAUDE.md');
  const filled = fillAll(read(file));
  fs.writeFileSync(file, filled);
  packs.applyPacks({ sourceRoot: ROOT, targetRoot: dir, names });
  assert.equal(read(file), filled);
});

test('a placeholder is written only where nothing was filled in', () => {
  const section = [
    '## Demo pack',
    '',
    '- Owner: [TODO: who answers questions]',
    '- Address: [TODO: where it runs]. Ask before sharing it.',
    '- Region: [TODO: where the data lives]',
    '',
    'A rule the framework owns.',
  ].join('\n');
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  const filled = start
    .replace('[TODO: who answers questions]', 'the project lead')
    .replace('[TODO: where it runs]', 'http://localhost:4000');

  const newer = section.replace('A rule the framework owns.', 'A rule the framework owns, reworded in a later version.');
  const r = packs.mergeClaudeSection(filled, 'demo', newer);

  assert.match(r.content, /- Owner: the project lead/);
  assert.match(r.content, /- Address: http:\/\/localhost:4000\. Ask before sharing it\./);
  assert.match(r.content, /- Region: \[TODO: where the data lives\]/);
  assert.match(r.content, /reworded in a later version/);
  assert.equal(r.kept, 2);
  assert.equal(r.placeholders, 1);
});

test('a filled-in line keeps the lines indented beneath it', () => {
  const section = '## Demo pack\n\n- Environments: [TODO: name and address each]\n- Owner: [TODO: who]\n- Region: [TODO: where]\n';
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  // Two filled-in lines next to each other, so the nested list can only stay
  // under the right one if it is carried with it.
  const fill = '- Environments:\n  - local: http://localhost:4000\n  - production: https://example.invalid\n- Owner: the project lead';
  const filled = start.replace('- Environments: [TODO: name and address each]\n- Owner: [TODO: who]', fill);

  const r = packs.mergeClaudeSection(filled, 'demo', section);
  assert.ok(r.content.includes(fill), 'the nested list under the label should be kept');
  assert.match(r.content, /- Region: \[TODO: where\]/);
  assert.equal(r.content, filled);
  assert.deepEqual(r.unrecognised, [], 'the nested lines belong to the filled-in line, not to unknown text');
  assert.equal(r.kept, 2);
});

test('lines written at the same indent under a filled-in line stay under it', () => {
  const section = '## Demo pack\n\n- Environments: [TODO: name each]\n- Owner: [TODO: who]\n\nA rule the framework owns.\n';
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  const fill = '- Environments: two\n- local: http://localhost:4000\n- production: https://example.invalid\n- Owner: the project lead';
  const filled = start.replace('- Environments: [TODO: name each]\n- Owner: [TODO: who]', fill);

  const r = packs.mergeClaudeSection(filled, 'demo', section);
  assert.equal(r.content, filled);
  assert.equal(r.unrecognised.length, 2, 'still reported as lines the shipped section does not have');
});

test('a block keeps Windows line endings and trailing spaces', () => {
  const section = '## Demo pack\n\n- Owner: [TODO: who]\n\nA rule.\n';
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  const filled = start.replace('- Owner: [TODO: who]', '- Owner: the project lead  \n  reached by chat').replace(/\n/g, '\r\n');

  const r = packs.mergeClaudeSection(filled, 'demo', section);
  assert.equal(r.content, filled, 'nothing changed, so nothing is rewritten');
  const dir = tmpDir('sections-crlf');
  write(path.join(dir, 'CLAUDE.md'), filled);
  write(path.join(dir, 'new.md'), filled.replace(/\r\n/g, '\n').replace('A rule.', 'A reworded rule.'));
  runNode(path.join(ROOT, 'bin', 'pack.js'), ['sections', '--from', path.join(dir, 'new.md'), '--into', path.join(dir, 'CLAUDE.md')], { cwd: dir });
  const after = read(path.join(dir, 'CLAUDE.md'));
  assert.match(after, /A reworded rule\./);
  assert.doesNotMatch(after.replace(/\r\n/g, ''), /\n/, 'no line lost its Windows ending');
  assert.ok(after.includes('- Owner: the project lead  \r\n'), 'the Markdown line break is kept');
});

test('a line that is only a placeholder keeps the list written in its place', () => {
  const section = '## Demo pack\n\nA rule.\n\n[TODO: list the jobs here.]\n';
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  const filled = start.replace('[TODO: list the jobs here.]', '- Job one, daily\n- Job two, weekly');

  const r = packs.mergeClaudeSection(filled, 'demo', section);
  assert.equal(r.content, filled);
  assert.equal(r.placeholders, 0);
});

test('a line the project added to the block is kept and reported', () => {
  const section = '## Demo pack\n\n- Owner: [TODO: who]\n\nA rule.\n';
  const start = packs.insertClaudeSection(SKELETON, 'demo', section);
  const edited = start.replace('A rule.', 'A rule.\n- Staging address: https://staging.example.invalid');

  const r = packs.mergeClaudeSection(edited, 'demo', section);
  assert.match(r.content, /Staging address: https:\/\/staging\.example\.invalid/);
  assert.deepEqual(r.unrecognised, ['- Staging address: https://staging.example.invalid']);
});

test('with the installed version to compare against, old framework text goes and project text stays', () => {
  const base = '## Demo pack\n\n- Owner: [TODO: who]\n\nThe old wording of a rule.\n';
  const target = '## Demo pack\n\n- Owner: [TODO: who is responsible]\n\nThe new wording of a rule.\n';
  const local = packs.insertClaudeSection(SKELETON, 'demo', base)
    .replace('The old wording of a rule.', 'The old wording of a rule.\n- A fact the project added.');

  const r = packs.mergeClaudeSection(local, 'demo', target, { base });
  assert.doesNotMatch(r.content, /The old wording/);
  assert.match(r.content, /The new wording of a rule\./);
  assert.match(r.content, /- A fact the project added\./);
  // The old placeholder was never filled in, so the new placeholder replaces it.
  assert.match(r.content, /- Owner: \[TODO: who is responsible\]/);
  assert.deepEqual(r.unrecognised, ['- A fact the project added.']);
});

test('a section is still inserted between the pack markers the first time', () => {
  const out = packs.insertClaudeSection(SKELETON, 'demo', '## Demo pack\n\n- Owner: [TODO: who]\n');
  const at = (s) => out.indexOf(s);
  assert.ok(at(packs.PACKS_START) < at('<!-- pack:demo -->'));
  assert.ok(at('<!-- /pack:demo -->') < at(packs.PACKS_END));
  assert.ok(at(packs.PACKS_END) < at('## Do not'));
});

test('`pack.js sections` rewrites blocks from a newer CLAUDE.md without blanking them', () => {
  const dir = tmpDir('sections-cli');
  const base = '## Demo pack\n\n- Owner: [TODO: who]\n- Address: [TODO: where]\n\nThe old wording.\n';
  const target = '## Demo pack\n\n- Owner: [TODO: who]\n- Address: [TODO: where]\n- Region: [TODO: where the data lives]\n\nThe new wording.\n';
  write(path.join(dir, 'base.md'), packs.insertClaudeSection(SKELETON, 'demo', base));
  write(path.join(dir, 'target.md'), packs.insertClaudeSection(SKELETON, 'demo', target));
  const local = packs.insertClaudeSection(SKELETON.replace('A test project.', 'What the project wrote about itself.'), 'demo', base)
    .replace('[TODO: who]', 'the project lead');
  write(path.join(dir, 'local.md'), local);

  const r = runNode(path.join(ROOT, 'bin', 'pack.js'),
    ['sections', '--from', path.join(dir, 'target.md'), '--base', path.join(dir, 'base.md'), '--into', path.join(dir, 'local.md')]);
  assert.equal(r.status, 0, r.stderr);

  const out = read(path.join(dir, 'local.md'));
  assert.match(out, /- Owner: the project lead/);
  assert.match(out, /- Address: \[TODO: where\]/);
  assert.match(out, /- Region: \[TODO: where the data lives\]/);
  assert.match(out, /The new wording\./);
  assert.doesNotMatch(out, /The old wording\./);
  assert.match(out, /What the project wrote about itself\./);
  assert.match(r.stdout, /kept 1 filled-in line/);
});
