// Shared helpers for the framework's own tests. Nothing here ships to a project.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const made = [];

// A fresh directory under the system temp folder, removed when the process exits.
export function tmpDir(label = 'bp') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blueprint-test-' + label + '-')));
  made.push(dir);
  return dir;
}

process.on('exit', () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// Git runs with a fixed identity and none of the developer's own configuration,
// so a signing key, a hook or a default branch name on this machine cannot
// change a result.
export const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function read(file) {
  return fs.readFileSync(file, 'utf8');
}

// Run a node script and return { status, stdout, stderr } without throwing.
export function runNode(script, args, { cwd, env } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, env: env || GIT_ENV, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
