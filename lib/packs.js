'use strict';

// Packs: optional file sets layered on top of the runtime-neutral core.
//
// Layout in the blueprint repo:
//   packs/<name>/pack.json     metadata, manifest fragment, settings fragment
//   packs/<name>/files/...     a tree rooted at the project root
//   packs/<name>/CLAUDE.section.md   (optional) inserted into CLAUDE.md
//
// Applying a pack to a target directory:
//   1. copies files/ into the target,
//   2. unions the pack's permissions and hooks into .claude/settings.json,
//   3. inserts CLAUDE.section.md into CLAUDE.md between pack markers, keeping
//      every line the project filled in when the block is already there,
//   4. merges the pack's manifest fragment into .framework-manifest.json,
//   5. appends any gitignore lines,
//   6. records the pack in .framework-packs.json.
//
// This module has no dependencies outside Node core on purpose: it must run
// from a freshly extracted tarball with no `npm install`.

const fs = require('fs');
const path = require('path');
const { sameHook } = require('./settings-update');

const PACKS_DIR = 'packs';
const RECORD_FILE = '.framework-packs.json';
const MANIFEST_FILE = '.framework-manifest.json';
const SETTINGS_FILE = path.join('.claude', 'settings.json');
const CLAUDE_FILE = 'CLAUDE.md';
const PACKS_START = '<!-- packs:start -->';
const PACKS_END = '<!-- packs:end -->';
const CATEGORIES = ['framework-managed', 'hybrid', 'project-owned'];

class PackError extends Error {
  constructor(msg) { super(msg); this.name = 'PackError'; }
}

function readJson(fp, fallback) {
  if (!fs.existsSync(fp)) {
    if (fallback !== undefined) return fallback;
    throw new PackError('Missing file: ' + fp);
  }
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch (err) {
    throw new PackError('Invalid JSON in ' + fp + ': ' + err.message);
  }
}

function writeJson(fp, value) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(value, null, 2) + '\n');
}

function listPacks(sourceRoot) {
  const dir = path.join(sourceRoot, PACKS_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'pack.json')))
    .map((e) => e.name)
    .sort();
}

function loadPack(sourceRoot, name) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    throw new PackError('Invalid pack name "' + name + '".');
  }
  const dir = path.join(sourceRoot, PACKS_DIR, name);
  const meta = readJson(path.join(dir, 'pack.json'), null);
  if (!meta) {
    const available = listPacks(sourceRoot);
    throw new PackError(
      'Unknown pack "' + name + '". Available: ' + (available.join(', ') || '(none)') + '.'
    );
  }
  if (meta.name !== name) {
    throw new PackError('packs/' + name + '/pack.json has name "' + meta.name + '"; it must match the folder.');
  }
  if (!meta.description) throw new PackError('packs/' + name + '/pack.json has no description.');
  for (const key of Object.keys(meta.manifest || {})) {
    if (!CATEGORIES.includes(key)) {
      throw new PackError('packs/' + name + '/pack.json manifest has unknown category "' + key + '".');
    }
  }
  return { name, dir, filesDir: path.join(dir, 'files'), meta };
}

// Expand `requires` and return names in dependency order, each once.
function resolveOrder(sourceRoot, names) {
  const out = [];
  const visiting = new Set();
  function visit(n) {
    if (out.includes(n)) return;
    if (visiting.has(n)) throw new PackError('Pack dependency cycle at "' + n + '".');
    visiting.add(n);
    const pack = loadPack(sourceRoot, n);
    for (const dep of pack.meta.requires || []) visit(dep);
    visiting.delete(n);
    out.push(n);
  }
  for (const n of names) visit(n);
  return out;
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      // Skip macOS metadata, including AppleDouble files some tar builds add.
      if (e.name === '.DS_Store' || e.name.startsWith('._')) continue;
      const abs = path.join(d, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(abs, r);
      else out.push(r);
    }
  })(dir, '');
  return out.sort();
}

function union(a, b) {
  const out = Array.isArray(a) ? a.slice() : [];
  for (const item of b || []) {
    const key = JSON.stringify(item);
    if (!out.some((x) => JSON.stringify(x) === key)) out.push(item);
  }
  return out;
}

function mergeSettings(target, fragment) {
  const out = JSON.parse(JSON.stringify(target || {}));
  if (!fragment) return out;
  if (fragment.permissions) {
    out.permissions = out.permissions || {};
    for (const k of Object.keys(fragment.permissions)) {
      out.permissions[k] = union(out.permissions[k], fragment.permissions[k]);
    }
  }
  if (fragment.hooks) {
    out.hooks = out.hooks || {};
    for (const event of Object.keys(fragment.hooks)) {
      const kept = (out.hooks[event] || []).filter(
        (g) => !fragment.hooks[event].some((n) => sameHook(n) === sameHook(g))
      );
      out.hooks[event] = kept.concat(fragment.hooks[event]);
    }
  }
  if (fragment.env) out.env = Object.assign({}, fragment.env, out.env || {});
  return out;
}

// What a settings fragment holds that the settings do not, as readable lines.
function missingSettings(current, fragment) {
  const out = [];
  const cur = current || {};
  const frag = fragment || {};
  for (const k of Object.keys(frag.permissions || {})) {
    const have = ((cur.permissions || {})[k] || []).map((x) => JSON.stringify(x));
    for (const item of frag.permissions[k] || []) {
      if (!have.includes(JSON.stringify(item))) out.push('permissions.' + k + ' ' + JSON.stringify(item));
    }
  }
  for (const event of Object.keys(frag.hooks || {})) {
    const have = ((cur.hooks || {})[event] || []).map(sameHook);
    for (const g of frag.hooks[event] || []) {
      if (!have.includes(sameHook(g))) out.push('hooks.' + event + ' ' + JSON.stringify((g.hooks || []).map((h) => h.command || h.type)));
    }
  }
  for (const key of Object.keys(frag.env || {})) {
    if (!Object.prototype.hasOwnProperty.call(cur.env || {}, key)) out.push('env.' + key);
  }
  return out;
}

function mergeManifest(manifest, pack) {
  const out = JSON.parse(JSON.stringify(manifest));
  const frag = pack.meta.manifest || {};
  out.categories = out.categories || {};
  for (const cat of Object.keys(frag)) {
    out.categories[cat] = union(out.categories[cat], frag[cat]);
  }
  if (pack.meta.conflict_actions) {
    out.default_action_on_conflict = Object.assign(
      {}, out.default_action_on_conflict || {}, pack.meta.conflict_actions
    );
  }
  return out;
}

// Every file a pack ships must be covered by the pack's own manifest
// fragment, otherwise the installer's allow-list would refuse to write it and
// /update-framework would not know who owns it.
function uncoveredFiles(pack) {
  const frag = pack.meta.manifest || {};
  const entries = [].concat(...CATEGORIES.map((c) => frag[c] || []));
  return walkFiles(pack.filesDir).filter((rel) => !entries.some(
    (e) => (e.endsWith('/') ? rel.startsWith(e) : rel === e)
  ));
}

// ---- Pack sections in CLAUDE.md ----
//
// A pack's section carries `[TODO: ...]` placeholders that the project fills
// in: its client folders, its environments, who owns the dash. Those lines
// are the project's once filled. Replacing the whole block with the shipped
// text would put a blank placeholder back over every filled-in line each time
// a pack is re-applied or updated.
//
// So a block that already exists is merged, not replaced:
//   1. A placeholder with a label in front of it (`- Owner: [TODO: who]`) is
//      matched to the project's line that starts with the same label. That
//      line, and anything indented beneath it, is kept.
//   2. A line that is nothing but a placeholder takes the project's lines that
//      sit in its place.
//   3. Any other line the project has that the shipped section lacks is kept
//      where it is and reported, because it cannot be told apart from text
//      the project added. When the previously shipped section is known
//      (`base`), a line it contained is old framework text and is dropped.
//   4. Everything else comes from the shipped section.
// A placeholder is written only where the project wrote nothing.
// Lines are compared without trailing spaces, but the project's lines are
// written back as they were, and the file keeps its own line endings.

const PLACEHOLDER = '[TODO';

function sectionLines(text) {
  return String(text).replace(/\r\n/g, '\n').trim().split('\n').map((l) => l.replace(/\s+$/, ''));
}

// The same lines with trailing spaces kept (two of them are a Markdown line
// break), for writing a project's lines back as the project wrote them.
function rawSectionLines(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/^\s*\n/, '').replace(/\s+$/, '').split('\n');
}

const eolOf = (text) => (/\r\n/.test(String(text)) ? '\r\n' : '\n');
const withEol = (text, eol) => (eol === '\n' ? text : text.replace(/\r?\n/g, eol));

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blockPattern(name) {
  return new RegExp(escapeRe('<!-- pack:' + name + ' -->') + '([\\s\\S]*?)' + escapeRe('<!-- /pack:' + name + ' -->'));
}

// The text between a pack's markers, or null when the block is absent.
function extractClaudeSection(content, name) {
  const m = blockPattern(name).exec(content);
  return m ? m[1].trim() : null;
}

// Names of the pack blocks in a CLAUDE.md, in the order they appear.
function listClaudeSections(content) {
  const out = [];
  const re = /<!-- pack:([a-z][a-z0-9-]*) -->/g;
  let m;
  while ((m = re.exec(content))) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

// Longest common run of identical non-blank lines, as [index in a, index in b].
function alignLines(a, b) {
  const n = a.length;
  const m = b.length;
  const same = (i, j) => a[i] !== '' && a[i] === b[j];
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = same(i, j) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(i, j)) { pairs.push([i, j]); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
    else j += 1;
  }
  return pairs;
}

function trimBlank(lines) {
  const out = lines.slice();
  while (out.length && out[0] === '') out.shift();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

function mergeSectionLines(existingBody, section, baseBody) {
  const raw = rawSectionLines(existingBody);
  const P = sectionLines(existingBody);
  const S = sectionLines(section);
  const baseSet = baseBody == null ? null : new Set(sectionLines(baseBody).filter(Boolean));
  // A line the project wrote. With no base to compare, every line the shipped
  // section lacks is treated as the project's, which is the side that loses nothing.
  const isProjects = (line) => line !== '' && !(baseSet && baseSet.has(line));
  const indent = (line) => line.length - line.trimStart().length;

  const pairs = alignLines(P, S);
  const anchored = new Set(pairs.map((p) => p[0]));
  const claimed = new Set();
  const result = { kept: 0, placeholders: 0, unrecognised: [] };

  // The label in front of a placeholder. One with no letter or digit in it
  // (a bare list dash) would match any line, so it does not count as a label.
  function labelOf(line) {
    const label = line.slice(0, line.indexOf(PLACEHOLDER)).trim();
    return /[A-Za-z0-9]/.test(label) ? label : '';
  }

  // The project's line that carries this label, with the lines indented beneath it.
  function labelledFill(label) {
    for (let i = 0; i < P.length; i++) {
      if (anchored.has(i) || claimed.has(i)) continue;
      if (!P[i].trimStart().startsWith(label) || !isProjects(P[i])) continue;
      const taken = [i];
      for (let k = i + 1; k < P.length; k++) {
        if (anchored.has(k) || claimed.has(k)) break;
        if (P[k] === '') continue;
        if (indent(P[k]) <= indent(P[i])) break;
        for (let b = taken[taken.length - 1] + 1; b <= k; b++) taken.push(b);
      }
      return taken;
    }
    return null;
  }

  // Resolve labelled placeholders across the whole block first, so a line the
  // project moved is still found and is not mistaken for unattributed text.
  const fills = new Map();
  const fillIdx = new Map();
  S.forEach((line, j) => {
    if (!line.includes(PLACEHOLDER) || pairs.some((p) => p[1] === j)) return;
    const label = labelOf(line);
    const taken = label && labelledFill(label);
    if (taken) { taken.forEach((i) => claimed.add(i)); fills.set(j, taken.map((i) => raw[i])); fillIdx.set(j, taken); }
  });

  const out = [];
  // Which fill each claimed project line belongs to, so a line the project
  // wrote straight after a filled-in line stays straight after it.
  const fillOf = new Map();
  for (const [j, idx] of fillIdx) for (const i of idx) fillOf.set(i, j);

  const emitGap = (pFrom, pTo, sFrom, sTo) => {
    const rest = [];
    const after = new Map(); // fill (shipped line index) -> project lines that followed it
    let owner = null;
    for (let i = pFrom; i < pTo; i++) {
      if (claimed.has(i)) { owner = fillOf.has(i) ? fillOf.get(i) : null; continue; }
      if (P[i] === '') { owner = null; rest.push(''); continue; }
      if (!isProjects(P[i])) continue;
      if (owner !== null && fills.has(owner) && owner >= sFrom && owner < sTo) {
        if (!after.has(owner)) after.set(owner, []);
        after.get(owner).push(raw[i]);
        result.unrecognised.push(raw[i]);
      } else rest.push(raw[i]);
    }
    let leftover = trimBlank(rest);
    if (!leftover.some(Boolean)) leftover = [];
    for (let j = sFrom; j < sTo; j++) {
      const line = S[j];
      if (!line.includes(PLACEHOLDER)) { out.push(line); continue; }
      if (fills.has(j)) { out.push(...fills.get(j), ...(after.get(j) || [])); result.kept += 1; continue; }
      if (!labelOf(line) && leftover.length) { out.push(...leftover); leftover = []; result.kept += 1; continue; }
      out.push(line);
    }
    if (leftover.length) {
      out.push(...leftover);
      result.unrecognised.push(...leftover.filter(Boolean));
    }
  };

  let pAt = 0;
  let sAt = 0;
  for (const [i, j] of pairs) {
    emitGap(pAt, i, sAt, j);
    out.push(raw[i]);
    pAt = i + 1;
    sAt = j + 1;
  }
  emitGap(pAt, P.length, sAt, S.length);

  result.lines = out;
  // Counted from what is written, so a marker the project wrote itself
  // ("[TODO: decided after the spike]") still shows as something left to fill.
  result.placeholders = out.filter((l) => l.includes(PLACEHOLDER)).length;
  return result;
}

// Write a pack's section into CLAUDE.md. Returns the new content and what was
// kept. `opts.base` is the section as the installed version shipped it, when
// that is known.
function mergeClaudeSection(content, name, section, opts = {}) {
  const open = '<!-- pack:' + name + ' -->';
  const close = '<!-- /pack:' + name + ' -->';
  const existing = blockPattern(name);
  const found = existing.exec(content);
  const eol = eolOf(content);
  if (found) {
    const merged = mergeSectionLines(found[1], section, opts.base);
    const block = withEol(open + '\n' + merged.lines.join('\n') + '\n' + close, eol);
    return {
      content: content.replace(existing, () => block),
      existed: true,
      kept: merged.kept,
      placeholders: merged.placeholders,
      unrecognised: merged.unrecognised,
    };
  }
  const block = withEol(open + '\n' + section.trim() + '\n' + close, eol);
  const fresh = { existed: false, kept: 0, placeholders: sectionLines(section).filter((l) => l.includes(PLACEHOLDER)).length, unrecognised: [] };
  const endAt = content.indexOf(PACKS_END);
  if (content.includes(PACKS_START) && endAt !== -1) {
    return { ...fresh, content: content.slice(0, endAt) + block + eol + eol + content.slice(endAt) };
  }
  return { ...fresh, content: content.replace(/\s*$/, eol + eol) + block + eol };
}

function insertClaudeSection(content, name, section, opts) {
  return mergeClaudeSection(content, name, section, opts).content;
}

// One line a person can read about what happened to a block.
function describeSectionMerge(name, r) {
  if (!r.existed) return 'pack:' + name + ' added';
  let line = 'pack:' + name + ' kept ' + r.kept + ' filled-in line' + (r.kept === 1 ? '' : 's') +
    ', ' + r.placeholders + ' placeholder' + (r.placeholders === 1 ? '' : 's') + ' left to fill';
  if (r.unrecognised.length) {
    line += '; kept ' + r.unrecognised.length + ' line' + (r.unrecognised.length === 1 ? '' : 's') +
      ' the shipped section does not have' + (r.based ? '' : ' (remove any that are old framework text)') + ': ' +
      r.unrecognised.map((l) => JSON.stringify(l)).join(', ');
  }
  return line;
}

// Rewrite every pack block of `into` from the blocks in `from` (a CLAUDE.md
// that carries the sections as shipped, such as a flattened release). `base`
// is the same file from the installed version, when it can be had.
function mergeClaudeSections({ into, from, base }) {
  let content = into;
  const reports = [];
  for (const name of listClaudeSections(from)) {
    const section = extractClaudeSection(from, name);
    if (section === null) continue;
    const r = mergeClaudeSection(content, name, section, { base: base ? extractClaudeSection(base, name) : null });
    content = r.content;
    reports.push({ name, existed: r.existed, kept: r.kept, placeholders: r.placeholders, unrecognised: r.unrecognised, based: Boolean(base) });
  }
  return { content, reports };
}

// Apply one pack. Returns a report; writes nothing when dryRun is set.
function applyPack({ sourceRoot, targetRoot, name, force = false, dryRun = false }) {
  const pack = loadPack(sourceRoot, name);
  const report = { name, copied: [], kept: [], overwritten: [], notes: [] };

  const uncovered = uncoveredFiles(pack);
  if (uncovered.length) {
    throw new PackError(
      'Pack "' + name + '" ships files its manifest fragment does not cover: ' + uncovered.join(', ')
    );
  }

  for (const rel of walkFiles(pack.filesDir)) {
    const src = path.join(pack.filesDir, rel);
    const dest = path.join(targetRoot, rel);
    if (fs.existsSync(dest)) {
      if (fs.readFileSync(src).equals(fs.readFileSync(dest))) continue;
      if (!force) { report.kept.push(rel); continue; }
      report.overwritten.push(rel);
    } else {
      report.copied.push(rel);
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      fs.chmodSync(dest, fs.statSync(src).mode);
    }
  }

  if (pack.meta.settings) {
    const fp = path.join(targetRoot, SETTINGS_FILE);
    const current = readJson(fp, {});
    // A pack that is already installed has had its settings added once. An
    // entry that is missing now may have been taken out on purpose, and
    // nothing here can tell that from an entry that is new, so it is named
    // and left out. /update-framework compares against the installed version
    // and adds only what is new.
    const again = !force && installedPacks(targetRoot).includes(name);
    const absent = again ? missingSettings(current, pack.meta.settings) : [];
    if (again) {
      if (absent.length) {
        report.notes.push(
          absent.length + ' setting(s) this pack ships are not in ' + SETTINGS_FILE + ' and were not added, ' +
          'because the pack is already installed and they may have been removed on purpose: ' + absent.join('; ') +
          '. Add any you want by hand.'
        );
      }
    } else {
      const merged = mergeSettings(current, pack.meta.settings);
      if (JSON.stringify(merged) !== JSON.stringify(current)) {
        if (!dryRun) writeJson(fp, merged);
        report.notes.push('merged settings into ' + SETTINGS_FILE);
      }
    }
  }

  const sectionPath = path.join(pack.dir, 'CLAUDE.section.md');
  if (fs.existsSync(sectionPath)) {
    const fp = path.join(targetRoot, CLAUDE_FILE);
    if (fs.existsSync(fp)) {
      const before = fs.readFileSync(fp, 'utf8');
      const merged = mergeClaudeSection(before, name, fs.readFileSync(sectionPath, 'utf8'));
      if (merged.content !== before) {
        if (!dryRun) fs.writeFileSync(fp, merged.content);
        report.notes.push(merged.existed
          ? 'updated ' + CLAUDE_FILE + ': ' + describeSectionMerge(name, merged)
          : 'inserted pack section into ' + CLAUDE_FILE);
      } else if (merged.unrecognised.length) {
        report.notes.push(CLAUDE_FILE + ' unchanged: ' + describeSectionMerge(name, merged));
      }
    } else {
      report.notes.push('no ' + CLAUDE_FILE + ' in target; pack section not inserted');
    }
  }

  const manifestPath = path.join(targetRoot, MANIFEST_FILE);
  if (fs.existsSync(manifestPath)) {
    const merged = mergeManifest(readJson(manifestPath), pack);
    if (!dryRun) writeJson(manifestPath, merged);
  }

  if (Array.isArray(pack.meta.gitignore) && pack.meta.gitignore.length) {
    const fp = path.join(targetRoot, '.gitignore');
    const current = fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
    const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
    const missing = pack.meta.gitignore.filter((l) => !have.has(l.trim()));
    if (missing.length && !dryRun) {
      const head = current.trim() ? current.replace(/\s*$/, '\n\n') : '';
      fs.writeFileSync(fp, head + '# ' + name + ' pack\n' + missing.join('\n') + '\n');
    }
  }

  const recordPath = path.join(targetRoot, RECORD_FILE);
  const record = readJson(recordPath, { packs: [] });
  if (!record.packs.includes(name)) record.packs.push(name);
  if (!dryRun) writeJson(recordPath, record);

  return report;
}

function applyPacks({ sourceRoot, targetRoot, names, force = false, dryRun = false }) {
  return resolveOrder(sourceRoot, names).map(
    (name) => applyPack({ sourceRoot, targetRoot, name, force, dryRun })
  );
}

// Flatten an extracted copy of the blueprint in place: apply the named packs
// onto its own root, then drop packs/. Used by the installer on its staging
// directory and by /update-framework on a downloaded tarball, so both see one
// tree whose paths line up with the project's.
function flatten({ root, names }) {
  const reports = applyPacks({ sourceRoot: root, targetRoot: root, names, force: true });
  if (!names.length) writeJson(path.join(root, RECORD_FILE), { packs: [] });
  fs.rmSync(path.join(root, PACKS_DIR), { recursive: true, force: true });
  return reports;
}

function installedPacks(targetRoot) {
  return readJson(path.join(targetRoot, RECORD_FILE), { packs: [] }).packs || [];
}

module.exports = {
  PACKS_DIR,
  RECORD_FILE,
  PACKS_START,
  PACKS_END,
  PackError,
  listPacks,
  loadPack,
  resolveOrder,
  walkFiles,
  mergeSettings,
  missingSettings,
  mergeManifest,
  uncoveredFiles,
  insertClaudeSection,
  mergeClaudeSection,
  mergeClaudeSections,
  extractClaudeSection,
  listClaudeSections,
  describeSectionMerge,
  applyPack,
  applyPacks,
  flatten,
  installedPacks,
};
