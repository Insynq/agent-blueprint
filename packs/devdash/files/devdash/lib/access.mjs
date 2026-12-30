// Who a signed-in person is on this dash: an owner, a guest, or nobody.
//
// The dash can sit behind an outer gate, Cloudflare Access. The gate makes each
// visitor sign in, then stamps every request it lets through with a signed
// token (a JWT in the Cf-Access-Jwt-Assertion header) that carries the
// visitor's email address. This file checks that signature against the gate's
// public keys and looks the address up in the access file, which is the inner
// gate:
//
//   {
//     "teamDomain": "<team>.cloudflareaccess.com",
//     "aud": ["<audience tag of the Access application>"],
//     "people": {
//       "owner@example.com": { "name": "Owner", "admin": true },
//       "guest@example.com": { "name": "Guest", "dashes": { "myproject": "guest" } }
//     }
//   }
//
// "admin": true makes a person an owner of every dash that reads the file.
// "dashes" gives a role on one dash, keyed by the slug in that dash's settings:
// "owner" or "guest". Everyone else has no role and is refused.
//
// The file holds addresses, so it lives outside every repository (by default
// ~/.config/devdash/access.json) and one file can serve several dashes on a
// machine. It is read on every request, so removing a person takes effect at
// once. Anything that cannot be checked refuses the person: an unreadable
// file, keys that cannot be fetched, a token that is not exactly right.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

export const DEFAULT_ACCESS_FILE = '~/.config/devdash/access.json';

const TEAM = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const KEYS_TTL = 60 * 60 * 1000;   // the gate's public keys are kept for an hour
const REFRESH_GAP = 60 * 1000;     // an unknown key id forces at most one early refresh a minute

const keyCache = new Map(); // team domain -> { at, keys: Map(key id -> KeyObject) }
const fetching = new Map(); // team domain -> the download in flight, shared by every waiting request
const refreshed = new Map(); // team domain -> when a refresh was last forced

export function accessPath(p) {
  return String(p || DEFAULT_ACCESS_FILE).replace(/^~(?=\/)/, os.homedir());
}

export function readAccess(file) {
  try {
    const v = JSON.parse(fs.readFileSync(accessPath(file), 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function toKeys(jwks) {
  const keys = new Map();
  for (const k of jwks || []) {
    if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string') continue;
    try { keys.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })); } catch { /* skip a key that cannot be read */ }
  }
  return keys;
}

async function keysFor(team, force = false) {
  const hit = keyCache.get(team);
  if (hit && !force && Date.now() - hit.at < KEYS_TTL) return hit.keys;
  if (!fetching.has(team)) {
    fetching.set(team, (async () => {
      try {
        const r = await fetch('https://' + team + '/cdn-cgi/access/certs', { signal: AbortSignal.timeout(5000) });
        if (!r.ok) throw new Error('the gate\'s keys could not be fetched (' + r.status + ')');
        const keys = toKeys((await r.json()).keys);
        keyCache.set(team, { at: Date.now(), keys });
        return keys;
      } finally { fetching.delete(team); }
    })());
  }
  return fetching.get(team);
}

// Tests only: install a team's keys without fetching them.
export function primeKeys(teamDomain, jwks) {
  keyCache.set(String(teamDomain).toLowerCase(), { at: Date.now(), keys: toKeys(jwks) });
}

const b64 = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// The email address a valid token from the gate carries, or '' for anything
// else. `wantAud` is the one audience tag this dash expects, when its settings
// name one; otherwise any tag listed in the access file will do.
export async function verifiedEmail(token, access, wantAud = '') {
  token = String(token || '');
  const team = String((access && access.teamDomain) || '').toLowerCase();
  if (!token || !TEAM.test(team)) return '';
  const parts = token.split('.');
  if (parts.length !== 3) return '';
  let head;
  let body;
  try { head = JSON.parse(b64(parts[0])); body = JSON.parse(b64(parts[1])); } catch { return ''; }
  if (!head || !body || typeof head !== 'object' || typeof body !== 'object') return '';
  // One signing method only. A token that names any other is refused unread.
  if (head.alg !== 'RS256' || typeof head.kid !== 'string' || !head.kid) return '';
  let keys = await keysFor(team);
  // An unknown key id usually means the gate changed its keys. Fetch them again,
  // but not for every such request: a stranger could otherwise make each of
  // theirs wait on a download.
  if (!keys.has(head.kid) && Date.now() - (refreshed.get(team) || 0) > REFRESH_GAP) {
    refreshed.set(team, Date.now());
    keys = await keysFor(team, true);
  }
  const key = keys.get(head.kid);
  if (!key) return '';
  if (!crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, b64(parts[2]))) return '';
  const now = Date.now() / 1000;
  if (typeof body.exp !== 'number' || !(body.exp > now)) return '';
  if (body.nbf !== undefined && !(body.nbf <= now + 60)) return '';
  if (body.iss !== 'https://' + team) return '';
  const got = [].concat(body.aud || []);
  const want = wantAud ? [String(wantAud)] : [].concat(access.aud || []).filter((a) => typeof a === 'string' && a);
  if (!want.length || !got.some((a) => want.includes(a))) return '';
  return typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
}

// The name that goes on what a person does. An address is never a name: a
// person entered without one has none.
function displayName(person, email) {
  const n = String((person && person.name) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return !n || n.toLowerCase() === email || /^\S+@\S+$/.test(n) ? '' : n;
}

// { name, role } for an address on the dash with this slug. The role is
// 'owner', 'guest' or 'none'. A guest entered without a name is recorded as
// "Guest"; an owner without one has an empty name, and the server refuses them.
export function roleFor(access, email, slug) {
  const hit = Object.entries((access && access.people) || {}).find(([e]) => e.trim().toLowerCase() === email);
  const person = hit && hit[1] && typeof hit[1] === 'object' ? hit[1] : null;
  if (!person) return { name: '', role: 'none', listed: !!hit };
  const given = person.admin === true ? 'owner' : person.dashes && typeof person.dashes === 'object' ? person.dashes[slug] : '';
  const role = given === 'owner' || given === 'guest' ? given : 'none';
  const name = displayName(person, email);
  return { name: role === 'guest' ? name || 'Guest' : name, role, listed: true };
}

// Who the gate says is asking: { email, name, role, listed }, or null when the
// request carries no valid token from it. `settings` is { slug, file, aud }.
export async function accessWho(req, settings) {
  const access = readAccess(settings.file);
  if (!access) throw new Error('the access file could not be read');
  const email = await verifiedEmail(req.headers['cf-access-jwt-assertion'], access, settings.aud);
  if (!email) return null;
  return { email, ...roleFor(access, email, settings.slug) };
}
