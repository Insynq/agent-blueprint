#!/usr/bin/env node
// Worktree housekeeping. Lists every git worktree of this repository with
// what state its branch is in, and removes the ones that are finished.
//
//   node _dev/tools/worktrees.mjs              report
//   node _dev/tools/worktrees.mjs --prune      remove finished worktrees and their branches
//   node _dev/tools/worktrees.mjs --prune --dry-run
//   node _dev/tools/worktrees.mjs --hook       one line for a session-start hook; silent when tidy
//   node _dev/tools/worktrees.mjs --stale-days 14
//
// A worktree is FINISHED when its branch has landed and it holds nothing
// else: no uncommitted or untracked files, no unpushed commits. Landed means
// one of: the branch is an ancestor of the default branch; a pull request
// merged into the default branch has a head commit that is the commit this
// branch is on, or contains it (asked of `gh` when available, which is what
// catches squash merges); or its
// remote branch has been deleted and its tree adds nothing to the default
// branch. Only finished worktrees are ever removed. Everything else is
// reported and left alone.
//
// Landed is always decided by commits, never by a branch's name. A name that
// once had a merged pull request can be used again, and the new commits exist
// nowhere else. Treating the name as proof would count those commits as
// pushed and delete them with the branch.
//
// The branch tip that was judged is checked again just before removal. If a
// commit landed on the branch in between, the worktree is left alone, and the
// branch is deleted only while it still points at the judged commit.
//
// Never touched: the main checkout, the worktree you are standing in, a
// locked worktree, a worktree on the keep list, and anything with local
// changes.
//
// Two ways to keep a worktree that would otherwise count as finished, for
// example one a running service is served from:
//   - `git worktree lock --reason "<why>" <path>`, which lives in this clone.
//   - A line in `.claude/worktrees.keep` in the main checkout. One entry per
//     line: a branch name, the worktree's folder name, or its path (relative
//     to the main checkout, or absolute). Blank lines and text after `#` are
//     ignored, so a branch whose name holds `#` is kept by its folder name.
//     Case does not matter. A leading `./`, `- ` or `refs/heads/`, and quotes
//     around the entry, are ignored. Commit the file to share the list, or
//     leave it untracked to keep it to this machine.
//     An entry that matches no worktree is printed, and while there is one
//     `--prune` removes nothing and exits with an error: a misspelled entry
//     must not quietly protect nothing.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const PRUNE = flag('--prune');
const DRY = flag('--dry-run');
const HOOK = flag('--hook');
const STALE_DAYS = Number(args[args.indexOf('--stale-days') + 1]) || 14;

function git(a, cwd, quiet = true) {
  try {
    return execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'pipe'] }).trim();
  } catch { return null; }
}

const here = git(['rev-parse', '--show-toplevel'], process.cwd());
if (!here) { if (!HOOK) console.error('Not inside a git repository.'); process.exit(HOOK ? 0 : 1); }

function defaultRef() {
  const head = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], here);
  if (head) return head;
  for (const r of ['origin/main', 'origin/master', 'main', 'master']) {
    if (git(['rev-parse', '--verify', '--quiet', r], here)) return r;
  }
  return null;
}

function parseWorktrees() {
  const out = git(['worktree', 'list', '--porcelain'], here) || '';
  return out.split('\n\n').filter(Boolean).map((block) => {
    const w = { locked: false, prunable: false, detached: false };
    for (const line of block.split('\n')) {
      const [k, ...rest] = line.split(' ');
      const v = rest.join(' ');
      if (k === 'worktree') w.path = v;
      else if (k === 'HEAD') w.head = v;
      else if (k === 'branch') w.branch = v.replace('refs/heads/', '');
      else if (k === 'locked') w.locked = true;
      else if (k === 'prunable') w.prunable = true;
      else if (k === 'detached') w.detached = true;
    }
    return w;
  });
}

// Merged pull requests whose head branch has this name, with the commit each
// one was merged at and the branch it was merged into. Null when `gh` cannot
// be asked.
let ghChecked = null;
function mergedPulls(branch) {
  if (ghChecked === false || HOOK) return null; // the hook stays offline and fast
  try {
    const out = execFileSync('gh', ['pr', 'list', '--state', 'merged', '--head', branch, '--json', 'number,headRefOid,baseRefName', '--limit', '30'],
      { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 });
    ghChecked = true;
    const prs = JSON.parse(out);
    return Array.isArray(prs) ? prs : [];
  } catch { ghChecked = false; return null; }
}

// The number of a pull request merged into the default branch that contains
// everything on this branch, or 0. The pull request's head commit must be the
// branch's tip, or a commit the tip is an ancestor of. A pull request that
// only shares the branch's name proves nothing about the commits the branch
// holds now, and one merged into another branch (a stacked pull request) has
// not reached the default branch.
function landedByPull(branch, tip, defaultName) {
  if (!tip || !defaultName) return 0;
  for (const pr of mergedPulls(branch) || []) {
    const head = pr && pr.headRefOid;
    if (!head || pr.baseRefName !== defaultName) continue;
    if (head === tip) return pr.number;
    const haveHead = git(['cat-file', '-e', head + '^{commit}'], here) !== null;
    if (haveHead && git(['merge-base', '--is-ancestor', tip, head], here) !== null) return pr.number;
  }
  return 0;
}

// ---- Keep list ----

const KEEP_FILE = '.claude/worktrees.keep';
const tidy = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '');
const fold = (p) => tidy(p).toLowerCase();

// The keep file as text. Saved as UTF-16 (what some Windows shells write) or
// with a byte-order mark, it still reads as its lines.
function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  // UTF-16 without a mark: every other byte of plain text is zero.
  if (buf.length >= 4 && buf[1] === 0 && buf[3] === 0) return buf.toString('utf16le');
  return buf.toString('utf8').replace(/^﻿/, '');
}

// One entry as written, reduced to what it names.
function cleanEntry(raw) {
  let e = raw.replace(/#.*$/, '').trim();
  e = e.replace(/^[-*]\s+/, '').trim();
  e = e.replace(/^(["'`])(.*)\1$/, '$2').trim();
  e = e.replace(/^refs\/heads\//, '');
  while (e.startsWith('./') || e.startsWith('.\\')) e = e.slice(2);
  return e;
}

function readKeepList(roots) {
  const out = [];
  for (const root of new Set(roots.filter(Boolean).map((r) => path.resolve(r)))) {
    let text;
    try { text = readText(path.join(root, KEEP_FILE)); } catch { continue; }
    for (const raw of text.split(/\r?\n|\r/)) {
      const entry = cleanEntry(raw);
      if (entry) out.push({ raw: raw.trim(), entry, root });
    }
  }
  return out;
}

const real = (p) => { try { return fold(fs.realpathSync(p)); } catch { return fold(path.resolve(p)); } };

// Does this entry name this worktree? Branch, folder name, relative path,
// absolute path, and an absolute or relative path through a symbolic link.
function entryNames(k, w, mainRoot) {
  const e = fold(k.entry);
  const names = [w.branch, path.basename(w.path), path.relative(mainRoot, w.path), path.resolve(w.path)].filter(Boolean).map(fold);
  if (names.includes(e)) return true;
  const asPath = path.isAbsolute(k.entry) ? k.entry : path.resolve(mainRoot, k.entry);
  return real(asPath) === real(w.path);
}

function onKeepList(w, mainRoot, entries) {
  return entries.some((k) => entryNames(k, w, mainRoot));
}

function classify(w, base, isMain) {
  const r = { ...w, state: 'active', why: '', dirty: 0, unpushed: 0, ageDays: null };
  if (isMain) { r.state = 'main'; return r; }
  // A locked or keep-listed worktree whose folder is away (a drive that is not
  // mounted, which is what a lock is for) is still kept, never pruned.
  if (w.prunable || !fs.existsSync(w.path)) {
    if (w.locked) { r.state = 'locked'; r.why = 'locked; its directory is not there now'; return r; }
    if (onKeepList(w, mainRoot, keepList)) { r.state = 'kept'; r.why = 'on the keep list (' + KEEP_FILE + '); its directory is not there now'; return r; }
    r.state = 'missing'; r.why = 'directory is gone'; return r;
  }
  if (path.resolve(w.path) === path.resolve(here)) { r.state = 'current'; r.why = 'you are in it'; }

  const status = git(['status', '--porcelain'], w.path);
  r.dirty = status ? status.split('\n').filter(Boolean).length : 0;
  const ts = Number(git(['log', '-1', '--format=%ct'], w.path));
  if (ts) r.ageDays = Math.floor((Date.now() / 1000 - ts) / 86400);

  let landed = null;
  // The commit every judgement below is about. Removal checks it again.
  r.tip = w.branch ? git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + w.branch], here) : null;
  if (w.branch && base) {
    if (git(['merge-base', '--is-ancestor', w.branch, base], here) !== null) {
      // An untouched new branch is also an ancestor. It has landed only if it ever diverged.
      const ahead = git(['rev-list', '--count', base + '..' + w.branch], here);
      const created = git(['reflog', 'show', '--format=%H', w.branch], here);
      const moved = created ? new Set(created.split('\n')).size > 1 : false;
      if (ahead === '0' && moved) landed = 'merged into ' + base;
    }
    const upstream = git(['rev-parse', '--abbrev-ref', w.branch + '@{upstream}'], here);
    const track = git(['for-each-ref', '--format=%(upstream:track)', 'refs/heads/' + w.branch], here) || '';
    const gone = track.includes('gone');
    if (upstream && !gone) {
      const n = git(['rev-list', '--count', upstream + '..' + w.branch], here);
      r.unpushed = Number(n) || 0;
    } else if (!upstream) {
      r.unpushed = Number(git(['rev-list', '--count', base + '..' + w.branch], here)) || 0;
    }
    if (!landed) {
      const tip = git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + w.branch], here);
      const pr = landedByPull(w.branch, tip, base.replace(/^origin\//, ''));
      if (pr) {
        landed = 'pull request #' + pr + ' merged, and it holds every commit on this branch';
        // Every commit on the branch is inside the merged pull request,
        // because its tip is the merged head or an ancestor of it. That is
        // what makes nothing here unpushed: the commits, not the name. A
        // branch that has moved on since the merge never reaches this line.
        r.unpushed = 0;
      }
    }
    if (!landed && gone) {
      // Remote branch deleted. Landed only if merging it into the default branch would change nothing.
      const mb = git(['merge-base', base, w.branch], here);
      const merged = mb && git(['merge-tree', '--write-tree', base, w.branch], here);
      const baseTree = git(['rev-parse', base + '^{tree}'], here);
      if (merged && merged.split('\n')[0] === baseTree) { landed = 'remote branch deleted and nothing left to merge'; r.unpushed = 0; }
      else r.why = 'remote branch deleted but it still differs from ' + base;
    }
  }

  if (r.state === 'current') return r;
  if (w.locked) { r.state = 'locked'; r.why = 'locked'; return r; }
  if (onKeepList(w, mainRoot, keepList)) { r.state = 'kept'; r.why = 'on the keep list (' + KEEP_FILE + ')' + (landed ? '; ' + landed : ''); return r; }
  if (landed && r.dirty === 0 && r.unpushed === 0) { r.state = 'finished'; r.why = landed; return r; }
  if (landed) { r.state = 'landed-with-leftovers'; r.why = landed + '; ' + [r.dirty && r.dirty + ' uncommitted or untracked', r.unpushed && r.unpushed + ' unpushed'].filter(Boolean).join(', '); return r; }
  if (r.ageDays !== null && r.ageDays >= STALE_DAYS) { r.state = 'stale'; r.why = (r.why ? r.why + '; ' : '') + 'no commit for ' + r.ageDays + ' days'; return r; }
  if (w.detached) r.why = 'detached HEAD';
  return r;
}

const base = defaultRef();
const all = parseWorktrees();
const mainRoot = all[0].path;
// Read from the main checkout and from where you stand, so an entry added in
// either place counts. The list can only ever keep more, never less.
const keepList = readKeepList([mainRoot, here]);
const rows = all.map((w, i) => classify(w, base, i === 0));
// Entries that name no worktree. One is most likely a misspelling of a worktree
// that is now unprotected, so nothing is removed while one exists.
const unmatched = keepList.filter((k) => !all.slice(1).some((w) => entryNames(k, w, mainRoot)));
const by = (s) => rows.filter((r) => r.state === s);
const finished = by('finished');
const missing = by('missing');
const leftovers = by('landed-with-leftovers');
const stale = by('stale');

if (HOOK) {
  const bits = [];
  if (finished.length + missing.length) bits.push((finished.length + missing.length) + ' finished');
  if (leftovers.length) bits.push(leftovers.length + ' landed but holding uncommitted work');
  if (stale.length) bits.push(stale.length + ' untouched for ' + STALE_DAYS + '+ days');
  if (unmatched.length) bits.push(unmatched.length + ' line(s) in ' + KEEP_FILE + ' that match no worktree');
  if (bits.length) {
    const todo = [];
    if (unmatched.length) todo.push('run `node _dev/tools/worktrees.mjs` and ask the user to fix or remove those lines; --prune removes nothing until then');
    else if (finished.length + missing.length) todo.push('remove the finished ones now with `node _dev/tools/worktrees.mjs --prune` (no need to ask)');
    if (leftovers.length || stale.length) todo.push('run `node _dev/tools/worktrees.mjs` and tell the user about the rest');
    console.log('Worktrees: ' + bits.join(', ') + '. ' + todo.join('; ') + '.');
  }
  process.exit(0);
}

const rel = (p) => path.relative(path.dirname(all[0].path), p) || p;
console.log('Default branch: ' + (base || '(not found; nothing can be judged landed)') +
  (ghChecked === false ? '   (gh not available: squash merges are detected only once the remote branch is deleted)' : ''));
for (const r of rows) {
  console.log('  ' + r.state.padEnd(22) + (r.branch || '(detached)').padEnd(34) + rel(r.path) + (r.why ? '\n' + ' '.repeat(24) + r.why : ''));
}

if (unmatched.length) {
  console.log('\n' + KEEP_FILE + ': ' + unmatched.length + ' line(s) match no worktree:');
  for (const k of unmatched) console.log('  ' + JSON.stringify(k.raw) + '   (in ' + path.join(k.root, KEEP_FILE) + ')');
  console.log('Fix the spelling or remove the line. Until then --prune removes nothing.');
}

if (!PRUNE) {
  if (finished.length + missing.length) console.log('\n' + (finished.length + missing.length) + ' can be removed with --prune.');
  process.exit(0);
}

if (unmatched.length) {
  console.error('Nothing removed: ' + KEEP_FILE + ' has ' + unmatched.length + ' line(s) that match no worktree (listed above).');
  process.exit(1);
}

let removed = 0;
// `git worktree prune` acts on every missing worktree at once. Git leaves a
// locked one alone itself; a keep-listed one it would prune, so while one of
// those is away the prune is skipped.
const keptAway = rows.filter((r) => r.state === 'kept' && !fs.existsSync(r.path));
if (missing.length && keptAway.length) {
  console.log('git worktree prune skipped: ' + keptAway.map((r) => rel(r.path)).join(', ') + ' is on the keep list and its directory is not there now.');
} else if (missing.length) {
  console.log((DRY ? '[dry run] ' : '') + 'git worktree prune  (' + missing.length + ' missing)');
  if (!DRY) git(['worktree', 'prune'], here);
  removed += missing.length;
}
for (const r of finished) {
  console.log((DRY ? '[dry run] ' : '') + 'remove ' + rel(r.path) + ' and branch ' + r.branch + '  (' + r.why + ')');
  if (DRY) { removed += 1; continue; }
  // A commit made since the branch was judged is not covered by that judgement.
  const tipNow = git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + r.branch], here);
  if (!r.tip || tipNow !== r.tip) { console.log('  left in place: the branch has moved since it was checked'); continue; }
  // No --force: git itself refuses if anything appeared since we looked.
  if (git(['worktree', 'remove', r.path], here) === null) { console.log('  left in place: git refused (changed since it was checked)'); continue; }
  // Deleted only while it still points at the commit that was judged landed.
  if (git(['update-ref', '-d', 'refs/heads/' + r.branch, r.tip], here) === null) {
    console.log('  worktree removed; branch ' + r.branch + ' kept (it moved since it was checked)');
  } else {
    git(['config', '--remove-section', 'branch.' + r.branch], here);
  }
  removed += 1;
}
console.log(removed ? (DRY ? 'Would remove ' : 'Removed ') + removed + '.' : 'Nothing to remove.');
if (leftovers.length || stale.length) console.log('Left alone: ' + leftovers.length + ' with leftovers, ' + stale.length + ' stale. Decide those by hand.');
