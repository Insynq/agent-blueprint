'use strict';

// Settings merge for /update-framework.
//
// .claude/settings.json is shared: the framework ships defaults and the
// project edits them. The earlier rule was "start from the project's file and
// add what the new version has that it lacks". That puts back every entry the
// project removed on purpose, for as long as the framework still ships it: a
// project that takes out a list of stop-and-ask permissions gets the same
// list proposed again at every update.
//
// Comparing against the settings of the installed version (the base)
// separates the cases:
//
//   in the new version, not in the installed one    new: added to the proposal
//   in both, missing from the project               the project removed it: left out
//   in the installed one, gone from the new one,
//     still in the project                          retired upstream: reported, kept
//                                                   until the user agrees to drop it
//
// Without a base nothing can be shown to be new, so nothing is added and the
// differences are listed for the user to choose from.
//
// Nothing here writes the project's file. The caller shows the result as part
// of the update plan and applies it after the user says go.
//
// No dependencies outside Node core, like lib/packs.js, so it runs from a
// freshly extracted tarball.

const clone = (v) => JSON.parse(JSON.stringify(v));
const sameValue = (v) => JSON.stringify(v);
// A hook group is the same group when its matcher and the scripts it runs
// match. A command is compared by the script file it names, so a flag the
// framework adds to a hook's command does not make it a new hook (which would
// bring a removed hook back). A command that names no script file is compared
// whole. lib/packs.js uses the same identity when it unions a pack's hooks.
const SCRIPT = /[^\s"'=]+\.(?:mjs|cjs|js|ts|sh|py)(?=$|[\s"'])/;
const hookCommandKey = (h) => {
  const cmd = (h && h.command) || '';
  const m = SCRIPT.exec(cmd);
  return m ? 'script:' + m[0] : cmd || (h && h.type) || '';
};
const sameHook = (g) => JSON.stringify([(g && g.matcher) || '', ((g && g.hooks) || []).map(hookCommandKey)]);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (obj, key) => isObject(obj) && Object.prototype.hasOwnProperty.call(obj, key);

function mergeForUpdate({ project, target, base = null }) {
  const merged = clone(project || {});
  const tgt = target || {};
  const known = base !== null && base !== undefined;
  const result = { merged, known, added: [], declined: [], retired: [], updated: [], undetermined: [], skipped: [] };

  // Decide one entry the project lacks.
  function judge(where, value, inBase) {
    if (!known) { result.undetermined.push({ where, value }); return false; }
    if (inBase) { result.declined.push({ where, value }); return false; }
    result.added.push({ where, value });
    return true;
  }

  function mergeList(where, mine, theirs, old, keyOf, refresh) {
    // A value of another shape than a list is the project's to fix, not this
    // tool's to replace.
    if (mine !== undefined && !Array.isArray(mine)) { result.skipped.push({ where, value: mine }); return mine; }
    const out = Array.isArray(mine) ? mine.slice() : [];
    const oldList = Array.isArray(old) ? old : [];
    const find = (list, k) => list.find((x) => keyOf(x) === k);
    for (const item of theirs) {
      const k = keyOf(item);
      const at = out.findIndex((x) => keyOf(x) === k);
      if (at !== -1) {
        // Same entry on both sides. If the project never touched its copy and
        // the framework changed a detail of it (a hook's timeout), follow the framework.
        const was = find(oldList, k);
        if (refresh && was && sameValue(out[at]) === sameValue(was) && sameValue(item) !== sameValue(was)) {
          out[at] = clone(item);
          result.updated.push({ where, value: item });
        }
        continue;
      }
      if (judge(where, item, Boolean(find(oldList, k)))) out.push(clone(item));
    }
    return out;
  }

  // Entries the installed version shipped, the new one does not, and the
  // project still has. Reported, never removed here.
  function retiredFrom(where, mine, theirs, old, keyOf) {
    if (!Array.isArray(old) || !Array.isArray(mine)) return;
    const there = Array.isArray(theirs) ? theirs : [];
    for (const item of old) {
      const k = keyOf(item);
      if (!there.some((x) => keyOf(x) === k) && mine.some((x) => keyOf(x) === k)) result.retired.push({ where, value: item });
    }
  }

  // An object of named values (env). A key the project already has keeps the
  // project's value.
  function mergeKeys(where, mine, theirs, old) {
    const out = isObject(mine) ? mine : {};
    for (const key of Object.keys(theirs)) {
      if (has(out, key)) continue;
      if (judge(where + '.' + key, theirs[key], has(old, key))) out[key] = clone(theirs[key]);
    }
    return out;
  }

  const baseOf = (key) => (known && isObject(base) ? base[key] : undefined);

  for (const key of Object.keys(tgt)) {
    const theirs = tgt[key];
    if (key === 'permissions' && isObject(theirs)) {
      const mine = isObject(merged.permissions) ? merged.permissions : {};
      const old = baseOf('permissions');
      for (const list of Object.keys(theirs)) {
        if (Array.isArray(theirs[list])) {
          const next = mergeList('permissions.' + list, mine[list], theirs[list], isObject(old) ? old[list] : undefined, sameValue, false);
          if (next.length || has(mine, list)) mine[list] = next;
        } else if (!has(mine, list) && judge('permissions.' + list, theirs[list], has(old, list))) {
          mine[list] = clone(theirs[list]);
        }
      }
      if (Object.keys(mine).length || has(merged, 'permissions')) merged.permissions = mine;
    } else if (key === 'hooks' && isObject(theirs)) {
      const mine = isObject(merged.hooks) ? merged.hooks : {};
      const old = baseOf('hooks');
      for (const event of Object.keys(theirs)) {
        if (!Array.isArray(theirs[event])) continue;
        const next = mergeList('hooks.' + event, mine[event], theirs[event], isObject(old) ? old[event] : undefined, sameHook, true);
        if (next.length || has(mine, event)) mine[event] = next;
      }
      if (Object.keys(mine).length || has(merged, 'hooks')) merged.hooks = mine;
    } else if (key === 'env' && isObject(theirs)) {
      const next = mergeKeys('env', merged.env, theirs, baseOf('env'));
      if (Object.keys(next).length || has(merged, 'env')) merged.env = next;
    } else if (!has(merged, key) && judge(key, theirs, has(known ? base : null, key))) {
      // A key the framework does not otherwise manage is left as the project
      // has it. One that is new upstream and absent here is offered whole.
      merged[key] = clone(theirs);
    }
  }

  if (known && isObject(base)) {
    for (const group of ['permissions', 'hooks']) {
      if (!isObject(base[group]) || !isObject(merged[group])) continue;
      const keyOf = group === 'hooks' ? sameHook : sameValue;
      for (const list of Object.keys(base[group])) {
        retiredFrom(group + '.' + list, merged[group][list], isObject(tgt[group]) ? tgt[group][list] : undefined, base[group][list], keyOf);
      }
    }
  }
  return result;
}

function show(entry) {
  const v = isObject(entry.value) && Array.isArray(entry.value.hooks)
    ? entry.value.hooks.map((h) => h.command || h.type).join(' ; ') + (entry.value.matcher ? '  [matcher: ' + entry.value.matcher + ']' : '')
    : (typeof entry.value === 'string' ? entry.value : JSON.stringify(entry.value));
  return entry.where + ': ' + v;
}

// Plain lines for the update plan.
function describe(result) {
  const n = (list, word) => list.length + ' ' + word;
  const lines = [
    'Settings: ' + [
      n(result.added, 'new'), n(result.declined, 'left out'), n(result.updated, 'refreshed'),
      n(result.retired, 'retired upstream'), n(result.undetermined, 'not judged'),
    ].join(', ') + '.',
  ];
  const section = (list, title) => {
    if (!list.length) return;
    lines.push(title);
    for (const e of list) lines.push('  ' + show(e));
  };
  section(result.added, 'New since the installed version; added to the proposal:');
  section(result.declined, 'Shipped by the installed version and not here as shipped, so the project removed or changed them; not added back:');
  section(result.updated, 'Unchanged by the project and changed upstream; refreshed:');
  section(result.retired, 'No longer shipped but still here; kept. Remove one only if the user agrees:');
  section(result.skipped, 'Not a list in the project\'s file, so left exactly as it is; fix it by hand to receive updates there:');
  section(result.undetermined,
    'No installed version to compare against, so these cannot be told apart from entries the project removed; none was added. Ask about each:');
  return lines;
}

module.exports = { mergeForUpdate, describe, sameHook };
