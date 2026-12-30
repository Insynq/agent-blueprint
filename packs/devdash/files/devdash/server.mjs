#!/usr/bin/env node
// Dev dashboard server. No dependencies, no build step.
//
//   node devdash/server.mjs            (port from devdash/config.json, default 4317)
//
// Pages are computed from the repository on request: nothing on a dash page is
// typed in by hand. The only things this server writes are the owner's answers,
// sitting results, screenshots, the journal and received metrics, all under the
// data directory. It never writes to the project's tracked files.
//
// Bound to 127.0.0.1. A request that does not come straight from this machine
// needs a sign-in: the token, or the outer gate with the access file. See
// devdash/README.md, "Reaching it from another device".

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, DASH_DIR, DATA, IS_REPO, IS_LINKED_WORKTREE, config, git, localDay, nowIso, atomicWrite } from './lib/root.mjs';
import * as sources from './lib/sources.mjs';
import * as store from './lib/store.mjs';
import { Refused } from './lib/store.mjs';
import { REF_SHOT, sittingSmokes, forGuests, forGuestEyes } from './lib/validate.mjs';
import { accessWho } from './lib/access.mjs';
import { makeLimiter } from './lib/limiter.mjs';

const cfg = config();
const PORT = cfg.port;
const BIND = process.env.DEVDASH_BIND || '127.0.0.1';
// Sign-in through the outer gate: { slug, file, aud }, or null when it is off.
const ACCESS = cfg.access;
const MAX_JSON = 512 * 1024;
const MAX_UPLOAD = Number(process.env.DEVDASH_MAX_UPLOAD) || 10 * 1024 * 1024;
const PUBLIC = path.join(DASH_DIR, 'public');
const PAGES = path.join(ROOT, 'devdash', 'pages');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/login': ['login.html', 'text/html; charset=utf-8'],
};
// The sign-in page needs these two before anyone has signed in. They are the
// dash's own code and hold nothing private.
const OPEN_STATIC = new Set(['/app.css', '/app.js']);
const COOKIE_DAYS = 30;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const lastFetch = { at: '', ok: null };
// The dash loads nothing from anywhere else, and says so to the browser.
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'";
let projectRoutes = {};

// ---- who is asking ---------------------------------------------------------

// There are three ways in, and no others.
//
//   1. On the machine itself: a request straight from this machine to a
//      loopback name is the owner (isLocal).
//   2. Through the outer gate: a request the gate signed, from a person the
//      access file gives a role on this dash (gateWho).
//   3. With the token: everything else.
//
// No header a sender can write is ever taken as a sign-in. In particular a
// header that names a private-network login is not trusted: a web page open on
// this machine could send one itself.

const loopback = (req) => { const a = req.socket.remoteAddress || ''; return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'; };

// A request counts as local only when it comes straight from this machine to a
// loopback name. Anything a proxy forwarded (tailscale serve adds
// X-Forwarded-For) or addressed to another host name is remote and needs a
// sign-in, which also shuts out DNS-rebinding pages.
function isLocal(req) {
  if (!loopback(req)) return false;
  const h = req.headers;
  if (h['x-forwarded-for'] || h['x-forwarded-host'] || h.forwarded || h['tailscale-user-login']) return false;
  const host = String(h.host || '').replace(/:\d+$/, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

// One line in the server log for each sign-in, refusal and lockout. `who` is a
// name from the access file or "unknown": never an address, a header or a
// token. The same line is written at most once an hour, with a count of the
// repeats, so a browser that keeps asking cannot fill the log.
const noted = new Map(); // line -> { at, more }
function note(what, who = 'unknown') {
  const line = what + ' (' + who + ')';
  const now = Date.now();
  const hit = noted.get(line);
  if (hit && now - hit.at < 60 * 60 * 1000) { hit.more += 1; return; }
  if (noted.size > 500) noted.clear();
  noted.set(line, { at: now, more: 0 });
  console.log(nowIso() + ' sign-in: ' + line + (hit && hit.more ? ', and ' + hit.more + ' more like it since the last line' : ''));
}

// Wrong tokens are counted against the address the nearest proxy reported: the
// last entry of X-Forwarded-For, which that proxy adds. Every earlier entry,
// and every other header that claims to name the client, is written by the
// sender, so counting by one would let each guess arrive under a new name. The
// list is read only when the request came from this machine, where the proxies
// the dash is published through run; from anywhere else the sender writes all
// of it, and the socket's own address is used.
//
// The dash therefore expects every proxy in front of it to add the address it
// received to X-Forwarded-For. A request from this machine with no such header
// (an SSH tunnel, for example) is counted under the loopback address, so all
// such devices share one count.
const fails = makeLimiter({ max: 10, windowMs: 60000 });
function clientKey(req) {
  const list = loopback(req) ? String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean) : [];
  return String(list.pop() || req.socket.remoteAddress || '').slice(0, 64);
}
function limited(req) {
  if (!fails.locked(clientKey(req))) return false;
  note('token: too many wrong tries from one address, locked for a minute');
  return true;
}
function failed(req) {
  fails.fail(clientKey(req));
  note('token: wrong token');
}

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function presented(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === 'devdash_token') return part.slice(i + 1).trim();
  }
  return '';
}

// True when the request presents one of the named tokens. A wrong one counts
// once against the sender, however many names it was tried against.
function hasToken(req, ...names) {
  const got = presented(req);
  if (!got) return false;
  if ((names.length ? names : ['token']).some((n) => same(got, store.token(n)))) return true;
  failed(req);
  return false;
}

// Who the outer gate says is asking, or null. Only a request that reached this
// machine's own loopback address is considered: the gate's connector runs here
// and hands requests over there, and the server must still be bound to it.
async function gateWho(req) {
  if (!ACCESS || BIND !== '127.0.0.1' || !loopback(req) || !req.headers['cf-access-jwt-assertion']) return null;
  try {
    const who = await accessWho(req, ACCESS);
    if (!who) note('gate: a signed request did not pass the check');
    return who;
  } catch (err) {
    note('gate: the check could not be made, ' + err.message);
    return null;
  }
}

// A page on another site must not be able to post here through the owner's browser.
function crossSite(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host.toLowerCase() !== String(req.headers.host || '').toLowerCase(); } catch { return true; }
}

// ---- plumbing --------------------------------------------------------------

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
    ...extra,
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > limit) { req.resume(); reject(new Refused(413, 'Too large. The limit is ' + Math.round(limit / 1024) + ' KB.')); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // Over the limit with no declared length: answer now, keep nothing, and
      // let the rest drain so the refusal reaches the sender.
      if (size > limit) { chunks.length = 0; reject(new Refused(413, 'Too large. The limit is ' + Math.round(limit / 1024) + ' KB.')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => reject(new Refused(400, 'Upload interrupted.')));
  });
}

async function readJsonBody(req) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw new Refused(415, 'Send JSON with Content-Type: application/json.');
  const buf = await readBody(req, MAX_JSON);
  if (!buf.length) return {};
  try { const v = JSON.parse(buf.toString('utf8')); if (v && typeof v === 'object') return v; } catch { /* below */ }
  throw new Refused(400, 'The body is not valid JSON.');
}

// A file inside `dir`, by a name already checked against a strict pattern. The
// test is made on where the file really lives, so a link placed in the folder
// cannot lead out of it, and a folder that is itself a link out of the project
// serves nothing. Returns the real path, or null.
function inside(dir, name) {
  const fp = path.resolve(dir, name);
  if (!fp.startsWith(path.resolve(dir) + path.sep)) return null;
  try {
    const home = fs.realpathSync(dir);
    const real = fs.realpathSync(fp);
    if (!home.startsWith(ROOT + path.sep) || !real.startsWith(home + path.sep)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

// ---- derived views ---------------------------------------------------------

const DAY_MS = 86400000;

function runView(item) {
  const a = store.getAnswers(item.id);
  const total = item.def ? item.def.questions.length : 0;
  const answered = item.def ? item.def.questions.filter((q) => store.isAnswered(a && a.answers[q.id])).length : 0;
  return {
    id: item.id, title: item.title || item.id, from: item.from, problems: item.problems,
    date: (item.def && item.def.date) || '', status: (item.def && item.def.status) || 'active', outcome: (item.def && item.def.outcome) || '',
    example: !!(item.def && item.def.example), guest: forGuests(item.def), total, answered,
    submittedAt: (a && a.submittedAt) || '', changedSinceSubmit: !!(a && a.changedSinceSubmit),
  };
}

function sittingView(item) {
  const r = store.getResults(item.id);
  const def = item.def;
  const idleDays = config().idleDays;
  return {
    id: item.id, title: item.title || item.id, from: item.from, problems: item.problems,
    date: (def && def.date) || '', status: (def && def.status) || 'active', outcome: (def && def.outcome) || '',
    example: !!(def && def.example), environment: (def && def.environment) || null,
    steps: def ? def.steps.length : 0, smokes: def ? sittingSmokes(def) : [],
    state: r ? r.state : 'ready', counts: def ? store.counts(def, r) : null,
    seconds: r ? Math.round(r.activeSeconds) : 0, startedAt: (r && r.startedAt) || '', finishedAt: (r && r.finishedAt) || '',
    idle: !!r && r.state !== 'finished' && Date.now() - Date.parse(r.savedAt || r.startedAt) > idleDays * DAY_MS,
  };
}

async function smokesView() {
  const [rows, defs] = await Promise.all([sources.ledger(), sources.definitions()]);
  const cover = sources.coverage(defs.sittings, store.getResults);
  const known = new Set(rows.map((r) => r.id));
  const out = rows.map((r) => ({ ...r, sittings: cover.get(r.id) || [] }));
  const counts = { open: 0, deferred: 0, failed: 0, passed: 0 };
  for (const r of out) counts[r.bucket] += 1;
  // Rows a person must look at that no open sitting covers yet.
  const unscheduled = out.filter((r) => r.needsPerson && (r.bucket === 'open' || r.bucket === 'deferred') && !r.sittings.some((s) => s.status === 'active'));
  // IDs a sitting links that the ledger being read does not have (typically not merged yet).
  const unknown = [...cover.keys()].filter((id) => !known.has(id));
  return { rows: out, counts, unscheduled: unscheduled.map((r) => r.id), unknown };
}

async function logView() {
  const [defs, facts] = await Promise.all([sources.definitions(), sources.facts(30)]);
  const days = new Map();
  for (const f of facts) days.set(f.day, { day: f.day, title: '', body: '', from: '', facts: f });
  for (const e of defs.log) {
    const d = days.get(e.day) || { day: e.day, facts: null };
    days.set(e.day, { ...d, title: e.title, body: e.body, from: e.from });
  }
  const list = [...days.values()].sort((a, b) => b.day.localeCompare(a.day));
  const worked = (f) => f && f.commits.some((c) => !c.logOnly);
  return { entries: list, missing: list.filter((d) => !d.body && worked(d.facts) && d.day !== localDay()).map((d) => d.day) };
}

async function homeView() {
  const [state, defs, smokes, pulls, commits, log, trees] = await Promise.all([
    sources.state(), sources.definitions(), smokesView(), sources.pulls(), sources.commits(8), logView(), sources.worktrees(),
  ]);
  const runs = defs.runs.map(runView);
  const sittings = defs.sittings.map(sittingView);
  const unread = store.unread();
  const unreadIds = new Set(unread.filter((e) => e.kind === 'answers.submitted' || e.kind === 'sitting.finished').map((e) => e.id));
  const waiting = [];
  for (const r of runs) {
    if (r.status !== 'active' || r.problems.length) continue;
    if (!r.submittedAt || r.changedSinceSubmit) waiting.push({ kind: 'questions', id: r.id, title: r.title, example: r.example, detail: r.submittedAt ? 'Changed since you submitted. Submit again.' : r.answered + ' of ' + r.total + ' answered, not submitted' });
  }
  for (const s of sittings) {
    if (s.status !== 'active' || s.problems.length || s.state === 'finished') continue;
    waiting.push({ kind: 'sittings', id: s.id, title: s.title, example: s.example, flag: s.idle ? 'idle' : '', detail: s.state === 'ready' ? s.steps + ' steps, ready to run' : 'In progress: ' + (s.steps - s.counts.unanswered) + ' of ' + s.steps + ' steps' + (s.idle ? '. Untouched for over ' + config().idleDays + ' days.' : '') });
  }
  const debt = smokes.rows.filter((r) => r.bucket === 'deferred').map((r) => ({ id: r.id, title: r.title, due: r.deferral ? r.deferral.due : '', owner: r.deferral ? r.deferral.owner : '', overdue: r.overdue }))
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  const agentOwes = [];
  for (const id of unreadIds) agentOwes.push({ text: 'Has not yet read your ' + (runs.some((r) => r.id === id) ? 'answers to' : 'results for') + ' "' + (([...runs, ...sittings].find((x) => x.id === id) || {}).title || id) + '"' });
  if (smokes.unscheduled.length) agentOwes.push({ text: 'No sitting yet for ' + smokes.unscheduled.length + ' smoke row' + (smokes.unscheduled.length === 1 ? '' : 's') + ' only a person can close: ' + smokes.unscheduled.join(', '), href: '#/smokes' });
  if (log.missing.length) agentOwes.push({ text: 'No daily log summary for ' + log.missing.slice(0, 5).join(', '), href: '#/log' });
  for (const d of [...defs.runs, ...defs.sittings]) if (d.problems.length) agentOwes.push({ text: 'A definition is broken and is not shown: ' + d.file });
  const main = trees.find((t) => t.main);
  return {
    state, waiting, debt, agentOwes,
    failed: smokes.rows.filter((r) => r.bucket === 'failed').map((r) => ({ id: r.id, title: r.title })),
    counts: { smokesOpen: smokes.counts.open, smokesDeferred: smokes.counts.deferred, pulls: pulls.available ? pulls.list.length : null, waiting: waiting.length },
    recentLog: log.entries.slice(0, 3),
    commits,
    lag: main && (main.dirty || main.ahead) ? { dirty: main.dirty, ahead: main.ahead } : null,
  };
}

const PAGE_NAME = /^[a-z0-9][a-z0-9-]*\.html$/;

// A project page's title, and whether it marks itself for guests. A page is the
// owner's unless its head says otherwise:
//
//   <meta name="devdash-audience" content="guest">
//
// Only a real head counts: the page must have a <head> and a </head>, and
// comments and the insides of script, style, title, textarea and template
// blocks are taken out first. So a tag quoted further down the page, commented
// out, or written inside a script string opens nothing, and a page with no head
// is the owner's.
const RAW_BLOCK = /<(script|style|title|textarea|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
function headOf(text) {
  const clean = text.replace(/<!--[\s\S]*?-->/g, '').split('<!--')[0].replace(RAW_BLOCK, '');
  const open = /<head\b[^>]*>/i.exec(clean);
  if (!open) return '';
  const rest = clean.slice(open.index + open[0].length);
  const end = /<\/head\s*>/i.exec(rest);
  if (!end) return '';
  const head = rest.slice(0, end.index);
  return /<body\b/i.test(clean.slice(0, open.index)) || /<body\b/i.test(head) ? '' : head;
}
function pageInfo(name) {
  const fp = PAGE_NAME.test(name) ? inside(PAGES, name) : null;
  if (!fp) return null;
  let text = '';
  try { text = fs.readFileSync(fp, 'utf8').slice(0, 8000); } catch { return null; }
  const title = /<title>([^<]*)<\/title>/i.exec(text);
  const head = headOf(text);
  let guest = false;
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const attr = (k) => (new RegExp('\\s' + k + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i').exec(tag) || []).slice(1).find((v) => v !== undefined) || '';
    if (attr('name').trim().toLowerCase() === 'devdash-audience' && attr('content').trim().toLowerCase() === 'guest') guest = true;
  }
  return { file: name, title: (title && title[1].trim()) || name.replace(/\.html$/, ''), guest, path: fp };
}

// The project pages, for the menu. A guest is told only about pages that mark
// themselves for guests; an owner sees them all, with the marked ones flagged.
function listPages(forGuest) {
  let names = [];
  try { names = fs.readdirSync(PAGES).filter((n) => PAGE_NAME.test(n)).sort(); } catch { /* no project pages */ }
  return names.map(pageInfo).filter((p) => p && (!forGuest || p.guest)).map((p) => ({ file: p.file, title: p.title, guest: p.guest }));
}

async function metaView(req) {
  const [b, defs, smokes] = await Promise.all([sources.base(), sources.definitions(), smokesView()]);
  const runs = defs.runs.map(runView);
  const sittings = defs.sittings.map(sittingView);
  const pages = listPages(false);
  const c = config();
  return {
    project: c.project, owner: c.owner, environments: c.environments,
    reading: b.label, fetched: lastFetch, local: isLocal(req), repo: IS_REPO, root: ROOT,
    role: 'owner', viewer: (req.who && req.who.name) || '', signedIn: req.via || '',
    nav: {
      questions: runs.filter((r) => r.status === 'active' && (!r.submittedAt || r.changedSinceSubmit) && !r.problems.length).length,
      sittings: sittings.filter((s) => s.status === 'active' && s.state !== 'finished' && !s.problems.length).length,
      smokes: smokes.counts.open + smokes.counts.deferred + smokes.counts.failed,
    },
    pages, projectRoutes: Object.keys(projectRoutes),
  };
}

// ---- routes ----------------------------------------------------------------

async function handleGet(req, res, url) {
  const p = url.pathname;
  if (STATIC[p]) return send(res, 200, fs.readFileSync(path.join(PUBLIC, STATIC[p][0])), STATIC[p][1], STATIC[p][1].startsWith('text/html') ? { 'Content-Security-Policy': CSP } : {});
  let m;

  if (p === '/api/meta') return send(res, 200, await metaView(req));
  if (p === '/api/home') return send(res, 200, await homeView());
  if (p === '/api/log') return send(res, 200, await logView());
  if (p === '/api/smokes') return send(res, 200, await smokesView());
  if (p === '/api/parking') return send(res, 200, await sources.parking());
  if (p === '/api/changelog') return send(res, 200, await sources.changelog());
  if (p === '/api/metrics') return send(res, 200, store.metricsSummary());
  if (p === '/api/refresh') { sources.clearCache(); return send(res, 200, { ok: true }); }
  if (p === '/api/work') {
    const [plans, worktrees, branches, pulls] = await Promise.all([sources.plans(), sources.worktrees(), sources.branches(), sources.pulls()]);
    return send(res, 200, { plans, worktrees, branches, pulls });
  }
  if (p === '/api/questions') return send(res, 200, (await sources.definitions()).runs.map(runView));
  if ((m = /^\/api\/questions\/([^/]+)$/.exec(p))) {
    const item = await sources.findDef('runs', m[1]);
    if (!item) return send(res, 404, { error: 'No such question run.' });
    return send(res, 200, { ...runView(item), run: item.def, answers: store.getAnswers(item.id) });
  }
  if (p === '/api/sittings') return send(res, 200, (await sources.definitions()).sittings.map(sittingView));
  if ((m = /^\/api\/sittings\/([^/]+)$/.exec(p))) {
    const item = await sources.findDef('sittings', m[1]);
    if (!item) return send(res, 404, { error: 'No such sitting.' });
    const ledger = await sources.ledger();
    const linked = item.def ? sittingSmokes(item.def).map((id) => { const r = ledger.find((x) => x.id === id); return r ? { id, title: r.title, lane: r.lane, status: r.status } : { id, missing: true }; }) : [];
    return send(res, 200, { ...sittingView(item), sitting: item.def, results: store.getResults(item.id), linked });
  }
  if ((m = /^\/shots\/([^/]+)\/([^/]+)$/.exec(p))) {
    const fp = store.shotPath(m[1], m[2]);
    if (!fp) return send(res, 404, { error: 'Not found.' });
    return send(res, 200, fs.readFileSync(fp), IMAGE_TYPES[fp.split('.').pop()]);
  }
  if ((m = /^\/ref\/([^/]+)\/([^/]+)$/.exec(p))) {
    const item = REF_SHOT.test(m[2]) ? await sources.findDef('sittings', m[1]) : null;
    const listed = item && item.def && item.def.steps.some((st) => (st.shots || []).some((s) => s.file === m[2]));
    const buf = listed ? await sources.refShot(item, m[2]) : null;
    if (!buf) return send(res, 404, { error: 'Not found.' });
    return send(res, 200, buf, IMAGE_TYPES[m[2].split('.').pop().toLowerCase()]);
  }
  if ((m = /^\/pages\/([a-z0-9][a-z0-9-]*\.html)$/.exec(p))) {
    const page = pageInfo(m[1]);
    if (!page) return send(res, 404, { error: 'Not found.' });
    return send(res, 200, fs.readFileSync(page.path), 'text/html; charset=utf-8');
  }
  if (projectRoutes[p]) return send(res, 200, await projectRoutes[p]({ url, sources, store, config: config() }));
  return send(res, 404, { error: 'Not found.' });
}

async function handlePost(req, res, url) {
  const p = url.pathname;
  let m;

  // The cookie is kept by the browser only over HTTPS, except on this machine
  // itself, where nothing leaves it.
  const cookie = (value, seconds) => 'devdash_token=' + value + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + seconds + (isLocal(req) ? '' : '; Secure');

  if (p === '/login') {
    if (limited(req)) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
    const body = await readJsonBody(req);
    if (!same(String(body.token || '').trim(), store.token())) {
      failed(req);
      return send(res, 401, { error: 'That is not the token.' });
    }
    note('token: a device signed in', 'owner');
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': cookie(store.token(), COOKIE_DAYS * 86400) });
  }

  // Signs this one device out. To sign every device out, make a new token:
  // node devdash/scripts/start.mjs new-token
  if (p === '/logout') {
    await readJsonBody(req);
    if (same(presented(req), store.token())) note('token: a device signed out', 'owner');
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': cookie('', 0) });
  }

  // Metrics come from programs, not from the owner's browser: always a token,
  // and a separate one, so an app that can send numbers cannot answer questions.
  if (p === '/api/metrics') {
    if (limited(req)) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
    if (!hasToken(req, 'metrics-token', 'token')) return send(res, 401, { error: 'Send the metrics token as Authorization: Bearer <token>.' });
    return send(res, 200, { ok: true, stored: store.ingestMetrics(await readJsonBody(req)) });
  }

  if ((m = /^\/api\/questions\/([^/]+)\/(answer|submit|general)$/.exec(p))) {
    const item = await sources.findDef('runs', m[1]);
    if (!item || !item.def) return send(res, 404, { error: 'No such question run.' });
    const body = await readJsonBody(req);
    return send(res, 200, { ok: true, answers: answerRun(item.def, m[2], body, req.who) });
  }

  if ((m = /^\/api\/sittings\/([^/]+)\/step\/(\d{1,2})\/shot$/.exec(p))) {
    const item = await sources.findDef('sittings', m[1]);
    if (!item || !item.def) return send(res, 404, { error: 'No such sitting.' });
    if (!/^image\//i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: 'Images only: PNG, JPEG, WebP or GIF.' });
    const buf = await readBody(req, MAX_UPLOAD);
    if (!buf.length) return send(res, 400, { error: 'The upload was empty.' });
    return send(res, 200, { ok: true, ...store.addShot(item.def, Number(m[2]), buf, req.who) });
  }
  if ((m = /^\/api\/sittings\/([^/]+)\/step\/(\d{1,2})(\/shot\/remove)?$/.exec(p))) {
    const item = await sources.findDef('sittings', m[1]);
    if (!item || !item.def) return send(res, 404, { error: 'No such sitting.' });
    const body = await readJsonBody(req);
    const r = m[3] ? store.removeShot(item.def, Number(m[2]), body.file, req.who) : store.saveStep(item.def, Number(m[2]), body, req.who);
    return send(res, 200, { ok: true, results: r });
  }
  if ((m = /^\/api\/sittings\/([^/]+)\/(start|pause|resume|tick|note|finish|reopen)$/.exec(p))) {
    const item = await sources.findDef('sittings', m[1]);
    if (!item || !item.def) return send(res, 404, { error: 'No such sitting.' });
    const body = await readJsonBody(req);
    return send(res, 200, { ok: true, results: store.sittingAction(item.def, m[2], body, req.who) });
  }
  return send(res, 404, { error: 'Not found.' });
}

// `who` is what the server established about the request: nothing in the body
// can change whose name or role goes on the record.
function answerRun(def, action, body, who) {
  return action === 'answer' ? store.saveAnswer(def, body, who) : action === 'submit' ? store.submitAnswers(def, body, who) : store.saveGeneral(def, body.general, who);
}

// ---- guests ----------------------------------------------------------------
//
// A guest is someone outside the team whom the access file lets onto this dash,
// a client for example. A guest gets the dash page, the question runs addressed
// to guests ("audience": "guest" in the run) and the project pages that mark
// themselves for guests. Every other address is refused here, by a list of what
// is allowed, so a route added for owners later is closed to guests until
// someone opens it on purpose.

async function guestRuns() {
  return (await sources.definitions()).runs.filter(sources.offeredToGuests).map(runView);
}

async function handleGuest(req, res, url) {
  const p = url.pathname;
  let m;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (STATIC[p] && p !== '/login') return send(res, 200, fs.readFileSync(path.join(PUBLIC, STATIC[p][0])), STATIC[p][1], STATIC[p][1].startsWith('text/html') ? { 'Content-Security-Policy': CSP } : {});
    if (p === '/api/meta') {
      const runs = await guestRuns();
      return send(res, 200, {
        project: config().project, role: 'guest', viewer: req.who.name, signedIn: 'gate', local: false, repo: false,
        nav: { questions: runs.filter((r) => r.status === 'active' && (!r.submittedAt || r.changedSinceSubmit) && !r.problems.length).length },
        pages: listPages(true), projectRoutes: [],
      });
    }
    if ((m = /^\/pages\/([a-z0-9][a-z0-9-]*\.html)$/.exec(p))) {
      const page = pageInfo(m[1]);
      // The same answer for a page that is not there and one that is not for guests.
      if (!page || !page.guest) return send(res, 404, { error: 'Not found.' });
      return send(res, 200, fs.readFileSync(page.path), 'text/html; charset=utf-8');
    }
    if (p === '/api/questions') return send(res, 200, await guestRuns());
    if ((m = /^\/api\/questions\/([^/]+)$/.exec(p))) {
      const item = await sources.findDef('runs', m[1]);
      if (!sources.offeredToGuests(item)) return send(res, 404, { error: 'No such question run.' });
      const seen = forGuestEyes(item.def, store.getAnswers(item.id));
      return send(res, 200, { ...runView(item), run: seen.run, answers: seen.answers });
    }
    return send(res, 403, { error: 'Not available.' });
  }
  if (req.method === 'POST') {
    if (crossSite(req)) return send(res, 403, { error: 'Cross-site requests are refused.' });
    if ((m = /^\/api\/questions\/([^/]+)\/(answer|submit|general)$/.exec(p))) {
      const item = await sources.findDef('runs', m[1]);
      if (!sources.offeredToGuests(item)) return send(res, 404, { error: 'No such question run.' });
      return send(res, 200, { ok: true, answers: forGuestEyes(item.def, answerRun(item.def, m[2], await readJsonBody(req), req.who)).answers });
    }
    return send(res, 403, { error: 'Not available.' });
  }
  return send(res, 405, { error: 'Method not allowed.' });
}

async function handle(req, res) {
  // Reject anything that tries to climb out of a directory, before the URL
  // parser has a chance to tidy it away. No route here needs an encoded path.
  const rawPath = String(req.url || '').split('?')[0];
  if (/\.\.|%|\\|\0|\/\//.test(rawPath) || !rawPath.startsWith('/')) return send(res, 400, { error: 'Bad path.' });
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, { error: 'Bad request.' }); }

  // req.who is whose name and role go on what this request writes: null for the
  // dash's owner at their own machine or with the token (the name in the
  // settings is used), { name, role } for a person the outer gate signed in.
  // req.via is how they got in: 'local', 'gate' or 'token'.
  const local = isLocal(req);
  let owner = local;
  req.who = null;
  req.via = local ? 'local' : '';
  const gate = local ? null : await gateWho(req);
  if (gate) {
    // The gate has spoken, so its answer is final: a guest, or a person with no
    // role here, gets no further by also holding the token.
    if (gate.role === 'guest') {
      note('gate: signed in as a guest', gate.name);
      req.who = { name: gate.name, role: 'guest' };
      req.via = 'gate';
      return handleGuest(req, res, url);
    }
    if (gate.role !== 'owner') {
      note('gate: refused, no role on this dash', gate.name || 'unknown');
      return send(res, 403, { error: 'Signed in as ' + gate.email + ', which has no access to this dash.' });
    }
    // An address is never written into a record, so an owner needs a name.
    if (!gate.name) {
      note('gate: refused, an owner with no name in the access file');
      return send(res, 403, { error: 'This sign-in has no name in the access file, so it cannot be an owner here.' });
    }
    note('gate: signed in as an owner', gate.name);
    req.who = { name: gate.name, role: 'owner' };
    req.via = 'gate';
    owner = true;
  }
  const isLogin = url.pathname === '/login';
  const isLogout = req.method === 'POST' && url.pathname === '/logout';
  const isMetricsPost = req.method === 'POST' && url.pathname === '/api/metrics';
  // While an address is locked, a read that carries the right token is still
  // answered and a write is not, so a device already signed in keeps its view.
  // A wrong guess is refused either way, and the token is 24 random bytes, far
  // too many to guess at ten tries a minute.
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!owner && !isLogin && !OPEN_STATIC.has(url.pathname)) {
      if (!hasToken(req)) {
        if (limited(req)) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
        if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(302, { Location: '/login' }); return res.end(); }
        return send(res, 401, { error: 'Token required.' });
      }
      req.via = 'token';
    }
    return handleGet(req, res, url);
  }
  if (req.method === 'POST') {
    if (crossSite(req)) return send(res, 403, { error: 'Cross-site requests are refused.' });
    if (!owner && !isLogin && !isLogout && !isMetricsPost) {
      if (limited(req)) return send(res, 429, { error: 'Too many attempts. Wait a minute.' });
      if (!hasToken(req)) return send(res, 401, { error: 'Token required.' });
      req.via = 'token';
    }
    return handlePost(req, res, url);
  }
  return send(res, 405, { error: 'Method not allowed.' });
}

// ---- start -----------------------------------------------------------------

async function fetchLoop() {
  if (!IS_REPO || process.env.DEVDASH_NO_FETCH) return;
  const run = async () => {
    const b = await sources.base();
    if (b.mode !== 'ref') return;
    const ok = (await git(['fetch', '--quiet', '--prune', 'origin'], ROOT, 60000)) !== null;
    lastFetch.at = nowIso();
    lastFetch.ok = ok;
    if (ok) sources.clearCache();
  };
  setTimeout(run, 3000).unref();
  setInterval(run, 10 * 60 * 1000).unref();
}

async function loadProject() {
  const fp = path.join(ROOT, 'devdash', 'project.mjs');
  if (!fs.existsSync(fp)) return;
  try {
    const mod = await import(pathToFileURL(fp).href);
    for (const [route, fn] of Object.entries(mod.routes || {})) {
      if (/^\/api\/project\/[a-z0-9/-]+$/.test(route) && typeof fn === 'function') projectRoutes[route] = fn;
      else console.error('devdash: project route ignored (must be under /api/project/): ' + route);
    }
  } catch (err) { console.error('devdash: could not load devdash/project.mjs: ' + err.message); }
}

if (['0.0.0.0', '::', ''].includes(BIND) && !process.env.DEVDASH_ALLOW_ALL_INTERFACES) {
  console.error('devdash: refusing to listen on every interface. Keep 127.0.0.1 and publish it through your private network (see devdash/README.md).');
  process.exit(1);
}

if (cfg.trustTailnet !== undefined) {
  console.error('devdash: "trustTailnet" in devdash/config.json is not an option of this dash and is ignored. Away from this machine, sign in with the token or through the outer gate (devdash/README.md, "Reaching it from another device").');
}

store.ensureData();
await loadProject();

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) { res.destroy(); return; }
    if (err instanceof Refused) return send(res, err.status, { error: err.message });
    console.error(nowIso() + ' ' + req.method + ' ' + req.url + ' failed: ' + (err.stack || err));
    send(res, 500, { error: 'The dash hit an error. See the server log.' });
  });
});
server.requestTimeout = 60000;
server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? 'devdash: port ' + PORT + ' is in use. Is the dash already running? Set "port" in devdash/config.json to move it.' : 'devdash: ' + err.message);
  process.exit(1);
});
const pidFile = path.join(DATA, 'server.json');
server.listen(PORT, BIND, () => {
  atomicWrite(pidFile, { pid: process.pid, port: PORT, bind: BIND, root: ROOT, startedAt: nowIso() });
  console.log('devdash: http://' + (BIND === '127.0.0.1' ? 'localhost' : BIND) + ':' + PORT + '/  (project ' + ROOT + (IS_LINKED_WORKTREE ? ', started from a worktree' : '') + ')');
  console.log('devdash: data in ' + DATA);
  if (ACCESS) console.log('devdash: sign-in through the outer gate is on for "' + ACCESS.slug + '"' + (ACCESS.aud ? ', one audience tag only' : '') + '.');
  fetchLoop();
});
const stop = () => { try { if (JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid === process.pid) fs.unlinkSync(pidFile); } catch { /* gone */ } process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
