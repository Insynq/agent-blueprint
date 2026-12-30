#!/usr/bin/env node
// Records this machine's details (agent, operating system, shell) where they
// stay on this machine: a marked block in CLAUDE.local.md at the project root.
// Claude Code loads that file alongside CLAUDE.md, and git ignores it.
//
//   node _dev/tools/machine-details.mjs --agent "Claude Code"   write the block
//   node _dev/tools/machine-details.mjs --show                  print what is recorded
//
// Why not CLAUDE.md: that file is committed and shared. Machine details
// written there are overwritten by whoever runs /preflight next, and until
// then they tell every other machine something false, such as an operating
// system that only one collaborator uses.
//
// In a linked worktree the block is written to this worktree's file and to
// the main checkout's, and --show falls back to the main checkout's file. A
// git-ignored file does not follow into a new worktree, so without that each
// new worktree would look as if /preflight had never run.
//
// What it does, in order:
//   1. Refuses if CLAUDE.local.md is committed, or cannot be ignored. Nothing
//      is written in that case.
//   2. If git does not already ignore the file, adds it to .git/info/exclude,
//      which is local to this clone. No shared file is touched for this.
//   3. Writes its block in CLAUDE.local.md and leaves the rest of that file
//      alone.
//   4. If CLAUDE.md has an Environment section that still holds one machine's
//      details, or the template's placeholder, replaces the body with a
//      one-line pointer that reads the same on every machine, and prints the
//      lines it took out. A section with anything else in it is left as it
//      is and reported.
// A file with Windows line endings keeps them.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCAL = 'CLAUDE.local.md';
const SHARED = 'CLAUDE.md';
const START = '<!-- machine:start (written by /preflight; this file is ignored by git and stays on this machine) -->';
const END = '<!-- machine:end -->';
const BLOCK = /<!-- machine:start[^>]*-->[\s\S]*?<!-- machine:end -->/;
const POINTER = 'Machine details (agent, operating system, shell) differ from one machine to the next, so they are not kept in this file. `/preflight` records them in `CLAUDE.local.md`, which git ignores.';

const args = process.argv.slice(2);
const valueOf = (name) => {
  const at = args.indexOf(name);
  return at !== -1 && args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : null;
};

function git(a, cwd) {
  try {
    return execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const top = git(['rev-parse', '--show-toplevel'], process.cwd());
const root = top || process.cwd();
const localPath = path.join(root, LOCAL);

// The main checkout, when this is a linked worktree; otherwise null.
function mainCheckout() {
  if (!top) return null;
  const first = (git(['worktree', 'list', '--porcelain'], root) || '').split('\n')[0] || '';
  if (!first.startsWith('worktree ')) return null;
  const main = first.slice('worktree '.length);
  const same = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; } };
  return main && fs.existsSync(main) && !same(main, root) ? main : null;
}
const mainRoot = mainCheckout();
const mainLocalPath = mainRoot && path.join(mainRoot, LOCAL);

// The file's line ending, so a file written with Windows endings keeps them.
const eolOf = (text) => (/\r\n/.test(text) ? '\r\n' : '\n');

if (args.includes('--show')) {
  for (const [p, where] of [[localPath, ''], [mainLocalPath, ' (from the main checkout, ' + mainRoot + ')']]) {
    const found = p && fs.existsSync(p) && BLOCK.exec(fs.readFileSync(p, 'utf8'));
    if (found) {
      console.log(found[0].split(/\r?\n/).slice(1, -1).join('\n') + where);
      process.exit(0);
    }
  }
  console.log('No machine details recorded in ' + LOCAL + '. Run /preflight.');
  process.exit(0);
}

// ---- 1 and 2: the file must be one git will never share ----

function ensureIgnored(root) {
  if (!top) {
    // Not a git repository yet. Write only if a later `git add` would skip the file.
    const gi = path.join(root, '.gitignore');
    const listed = fs.existsSync(gi) && fs.readFileSync(gi, 'utf8').split(/\r?\n/).some((l) => l.trim() === LOCAL || l.trim() === '/' + LOCAL);
    if (!listed) fail('This folder is not a git repository and its .gitignore does not list ' + LOCAL + '. Nothing was written. Add that line to .gitignore and run again.');
    return 'listed in .gitignore';
  }
  if (git(['ls-files', '--error-unmatch', '--', LOCAL], root) !== null) {
    fail(LOCAL + ' is committed in this repository, so anything written to it would be shared. Nothing was written. ' +
      'Take it out of git with `git rm --cached ' + LOCAL + '`, commit that, and run again.');
  }
  if (git(['check-ignore', '-q', '--', LOCAL], root) !== null) return 'already ignored';
  const exclude = git(['rev-parse', '--git-path', 'info/exclude'], root);
  if (!exclude) fail('Could not find this clone\'s exclude file. Nothing was written. Add ' + LOCAL + ' to .gitignore and run again.');
  const excludePath = path.resolve(root, exclude);
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  fs.writeFileSync(excludePath, current.replace(/\s*$/, current.trim() ? '\n' : '') + '# per-machine notes, never shared\n' + LOCAL + '\n');
  if (git(['check-ignore', '-q', '--', LOCAL], root) === null) {
    fail('Git still does not ignore ' + LOCAL + ' after adding it to ' + exclude + '. ' + LOCAL + ' was not written, ' +
      'but a line for it was added to ' + excludePath + '. Check for a rule that re-includes it.');
  }
  return 'added to ' + exclude + ' (local to this clone). Add ' + LOCAL + ' to .gitignore to ignore it for everyone';
}

const ignoredHow = ensureIgnored(root);
if (mainRoot) ensureIgnored(mainRoot);

// ---- 3: this machine's block ----

const agent = valueOf('--agent') || (process.env.CLAUDECODE ? 'Claude Code' : 'not stated (pass --agent "<name>")');
const shell = process.env.SHELL || process.env.ComSpec || 'unknown';
const now = new Date();
const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
const details = [
  '- Agent: ' + agent,
  '- OS: ' + os.type() + ' ' + os.release() + ' (' + os.arch() + ')',
  '- Shell: ' + shell,
  '- Captured: ' + today,
];
function writeBlock(file) {
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const eol = eolOf(before);
  const block = [START, '## This machine', ...details, END].join(eol);
  const after = BLOCK.test(before)
    ? before.replace(BLOCK, () => block)
    : (before.trim() ? before.replace(/\s*$/, eol + eol) : '') + block + eol;
  fs.writeFileSync(file, after);
}

writeBlock(localPath);
console.log('Recorded in ' + LOCAL + ' (' + ignoredHow + '):');
console.log(details.join('\n'));
if (mainLocalPath) {
  writeBlock(mainLocalPath);
  console.log('Also recorded in the main checkout\'s ' + LOCAL + ' (' + mainRoot + '), so new worktrees can find it.');
}

// ---- 4: the shared file keeps a neutral pointer at most ----

const sharedPath = path.join(root, SHARED);
if (fs.existsSync(sharedPath)) {
  const text = fs.readFileSync(sharedPath, 'utf8');
  const eol = eolOf(text);
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex((l) => /^##\s+Environment\s*$/.test(l));
  if (head === -1) {
    console.log(SHARED + ': no Environment section; left as it is.');
  } else {
    let end = lines.findIndex((l, i) => i > head && /^#{1,2}\s/.test(l));
    if (end === -1) end = lines.length;
    const body = lines.slice(head + 1, end).filter((l) => l.trim());
    const machineLine = /^\s*-\s*(Agent|OS|Shell|Captured)\s*:/;
    const placeholder = /^\s*\[TODO:[^\]]*\/preflight[^\]]*\]\s*$/;
    if (body.length === 1 && body[0].trim() === POINTER) {
      console.log(SHARED + ': Environment section already points here; unchanged.');
    } else if (body.every((l) => machineLine.test(l) || placeholder.test(l))) {
      const tail = lines.slice(end);
      const next = lines.slice(0, head + 1).concat([POINTER, ''], tail).join(eol);
      fs.writeFileSync(sharedPath, next);
      console.log(SHARED + ': the Environment section held ' + (body.some((l) => machineLine.test(l)) ? 'one machine\'s details' : 'a placeholder') +
        '; replaced with a pointer that reads the same on every machine. Commit that change once.');
      // A line such as "- OS: production runs Linux" may be a note every
      // machine needs, not one machine's details. Show what was taken out.
      console.log('Lines taken out of the Environment section (move any that every machine needs elsewhere in ' + SHARED + '):');
      for (const l of body) console.log('  ' + l);
    } else {
      console.log(SHARED + ': the Environment section holds lines this tool does not recognise; left as it is. ' +
        'Machine details do not belong there: move anything every machine needs elsewhere in the file, and tell the user.');
    }
  }
}
