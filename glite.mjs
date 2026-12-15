#!/usr/bin/env node
// glite: a light, CI-free gmod. Phases run in order; a phase is done once a
// commit proves it: its check passes with the change, and fails with the
// phase's code put back while the new tests are kept. Enforced locally by git
// hooks (pre-commit, commit-msg, pre-push) and Antigravity CLI hooks.
// No dependencies. State lives in git: a phase is done when a commit carrying
// the trailer "Glite-Proof: <phase>" is reachable from HEAD.

import { spawnSync } from 'node:child_process';
import { realpathSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, appendFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, basename, dirname, sep } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const PLAN = '.glite/plan.json';
const PLAN_DOC = '.glite/plan.md';
const DRAFT_DIR = '.glite/draft';
const DRAFT_PLAN = `${DRAFT_DIR}/plan.json`;
const DRAFT_DOC = `${DRAFT_DIR}/plan.md`;
const TRAILER = 'Glite-Proof';
const PROTECTED_WORK = ['.glite/**', '.agents/**', '.claude/**', '.codex/**'];
const PROTECTED = [...PROTECTED_WORK, '.git/**'];
const ALL_CLIENTS = ['agy', 'claude', 'codex'];
const GUARDRAILS = '.glite/guardrails.json';
const ADR_DIR = '.glite/adr';
const GUARDS_DIR = '.glite/guards';
const DRAFT_GUARDRAILS = `${DRAFT_DIR}/guardrails.json`;
// Before anything is committed, the planner may write the plan and the rules
// directly; once a plan or guardrails are committed, only drafts are writable.
const BOOTSTRAP_WRITABLE = [PLAN, PLAN_DOC, GUARDRAILS, `${ADR_DIR}/**`, `${GUARDS_DIR}/**`, `${DRAFT_DIR}/**`];
const GOVERNED_DRAFT_WRITABLE = [`${DRAFT_DIR}/**`];
const HOOK_MARKER = '# glite-managed';
const HOOK_BLOCK_START = '# glite-managed:start';
const HOOK_BLOCK_END = '# glite-managed:end';
const GIT_HOOKS = ['pre-commit', 'commit-msg', 'post-commit', 'pre-push'];
const NESTED_SKIP = new Set(['.git', 'node_modules', '.glite', '.agents', 'dist', 'build', '.next', 'target', 'vendor', '.venv', '__pycache__']);
const STOP_CAP = 3;
const STOP_TOTAL_CAP = 12;
const NULL_DEV = process.platform === 'win32' ? 'NUL' : '/dev/null';

// ---------- git and files ----------

// Git's own hook variables (GIT_INDEX_FILE, GIT_DIR...) point at the repo
// being committed; anything run in a throwaway worktree must not inherit them.
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|INDEX_FILE|WORK_TREE|PREFIX|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/.test(k)) delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// Isolate glite's own git plumbing from ~/.gitconfig includes that may be
// unreadable inside a workspace sandbox.
function gitEnv(clean) {
  const env = clean ? cleanEnv() : { ...process.env };
  env.GIT_CONFIG_GLOBAL = NULL_DEV;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: opts.cwd, env: opts.env ?? gitEnv(opts.clean), encoding: 'utf8', input: opts.input, maxBuffer: 64 << 20 });
  if (r.status !== 0 && !opts.allow) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim()}`);
  return opts.allow ? { ok: r.status === 0, out: opts.raw ? (r.stdout ?? '') : (r.stdout ?? '').trim() } : opts.raw ? (r.stdout ?? '') : (r.stdout ?? '').trim();
}

export function repoRoot(cwd = process.cwd()) {
  return git(['rev-parse', '--show-toplevel'], { cwd });
}

function gitDir(root) {
  return resolve(root, git(['rev-parse', '--git-common-dir'], { cwd: root }));
}

function stateDir(root) {
  const d = join(gitDir(root), 'glite');
  mkdirSync(d, { recursive: true });
  return d;
}

export function configuredHooksPath(root) {
  const r = git(['config', '--get', 'core.hooksPath'], { cwd: root, allow: true });
  return r.ok && r.out.trim() ? r.out.trim() : null;
}

export function resolveHooksDir(root) {
  const custom = configuredHooksPath(root);
  if (!custom) return { dir: join(gitDir(root), 'hooks'), custom: null, repoRel: null };
  const dir = isAbsolute(custom) ? custom : resolve(root, custom);
  const rel = relative(real(root), real(dir)).split('\\').join('/');
  const repoRel = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\/+$/, '') : null;
  return { dir, custom, repoRel };
}

function protectedWorkGlobs(root) {
  const { repoRel } = resolveHooksDir(root);
  return repoRel ? [...PROTECTED_WORK, `${repoRel}/**`] : PROTECTED_WORK;
}

function protectedAllGlobs(root) {
  const { repoRel } = resolveHooksDir(root);
  return repoRel ? [...PROTECTED, `${repoRel}/**`] : PROTECTED;
}

export function findNestedGitRepos(root, maxDepth = 3) {
  const found = [];
  // A linked worktree of this same repo (e.g. Claude Code's .claude/worktrees/*)
  // has a .git file pointing into our own .git/worktrees/: not a nested project.
  let ownWorktrees = null;
  try { ownWorktrees = real(join(gitDir(root), 'worktrees')); } catch {}
  const isOwnWorktree = dir => {
    try {
      const m = readFileSync(join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
      if (!m || !ownWorktrees) return false;
      const target = real(resolve(dir, m[1]));
      const norm = p => (IS_WIN ? p.toLowerCase() : p);
      return norm(target) === norm(ownWorktrees) || norm(target).startsWith(norm(`${ownWorktrees}${sep}`));
    } catch { return false; }
  };
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || NESTED_SKIP.has(e.name)) continue;
      const full = join(dir, e.name);
      if (existsSync(join(full, '.git'))) {
        if (isOwnWorktree(full)) continue;
        found.push(relative(root, full).split('\\').join('/'));
        continue;
      }
      walk(full, depth + 1);
    }
  };
  walk(root, 1);
  return found.sort();
}

function isEmptyCell(s) {
  return !s || /^[-—–]+$|^n\/a$|^none$|^tbd$/i.test(s.trim());
}

// Parse .glite/plan.md for Checkpoint Guide rows (phaseId -> { observable, review })
// and Non-goals bullets so post-commit can push them verbatim at checkpoints.
export function parsePlanDoc(docText) {
  const rows = new Map();
  const nonGoals = [];
  if (typeof docText !== 'string' || !docText.trim()) return { rows, nonGoals };
  const lines = docText.split(/\r?\n/);
  let section = '';
  let inNonGoals = false;
  const parseTableRow = line => {
    const t = line.trim();
    if (!t.startsWith('|') || !t.endsWith('|')) return null;
    const cells = t.slice(1, -1).split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, '|').trim());
    if (cells.length < 2 || cells.every(c => /^:?-+:?$/.test(c))) return null;
    const id = cells[0].replace(/[`*]/g, '').trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) return null;
    return { id, observable: cells[1] ?? '', review: cells[2] ?? '' };
  };
  for (const line of lines) {
    const h = line.match(/^#{1,4}\s+(.*)$/);
    if (h) {
      section = h[1].trim();
      inNonGoals = /non[- ]?goals/i.test(section);
      continue;
    }
    if (inNonGoals) {
      if (/^\*\*.*constraints/i.test(line.trim())) { inNonGoals = false; continue; }
      const b = line.match(/^\s*[-*]\s+(.+)$/);
      if (b && nonGoals.length < 8) nonGoals.push(b[1].trim());
      continue;
    }
    if (/checkpoint/i.test(section)) {
      const row = parseTableRow(line);
      if (row) { rows.set(row.id, { observable: row.observable, review: row.review }); continue; }
      const b = line.match(/^\s*[-*]\s+`?([a-z0-9][a-z0-9._-]*)`?\s*[:—–-]\s*(.+)$/i);
      if (b) {
        const [obs, rev = ''] = b[2].split(/\s*\|\s*Review:\s*/i);
        rows.set(b[1], { observable: obs.trim(), review: rev.trim() });
      }
    }
  }
  // Fallback: if no explicit Checkpoint heading existed, scan any markdown table rows.
  if (!rows.size) {
    for (const line of lines) {
      const row = parseTableRow(line);
      if (row && !rows.has(row.id)) rows.set(row.id, { observable: row.observable, review: row.review });
    }
  }
  return { rows, nonGoals };
}

export function validatePlan(raw, opts = {}) {
  const errors = [], warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['plan must be a JSON object'], warnings };
  }
  if (!Array.isArray(raw.phases) || !raw.phases.length) {
    errors.push('plan.phases must be a non-empty array');
    return { ok: false, errors, warnings };
  }
  if (raw.timeoutSec !== undefined && (typeof raw.timeoutSec !== 'number' || raw.timeoutSec <= 0)) {
    errors.push('plan.timeoutSec must be a positive number');
  }
  if (raw.link !== undefined && (!Array.isArray(raw.link) || raw.link.some(x => typeof x !== 'string' || !x))) {
    errors.push('plan.link must be an array of non-empty strings');
  }
  const seenIds = new Set();
  const seenFiles = new Map();
  const sharing = {};
  let checkpoints = 0;
  for (let i = 0; i < raw.phases.length; i++) {
    const ph = raw.phases[i];
    const label = `phases[${i}]${ph?.id ? ` ("${ph.id}")` : ''}`;
    if (!ph || typeof ph !== 'object') { errors.push(`${label}: must be an object`); continue; }
    if (typeof ph.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(ph.id)) {
      errors.push(`${label}: id must match /^[a-z0-9][a-z0-9._-]*$/i`);
    } else if (seenIds.has(ph.id)) {
      errors.push(`${label}: duplicate phase id "${ph.id}"`);
    } else {
      seenIds.add(ph.id);
    }
    if (typeof ph.goal !== 'string' || !ph.goal.trim()) errors.push(`${label}: goal must be a non-empty string`);
    if (typeof ph.check !== 'string' || !ph.check.trim()) errors.push(`${label}: check must be a non-empty shell command`);
    if (ph.checkpoint !== undefined && typeof ph.checkpoint !== 'boolean') errors.push(`${label}: checkpoint must be a boolean`);
    if (ph.checkpoint) checkpoints++;
    if (!Array.isArray(ph.files) || !ph.files.length) {
      errors.push(`${label}: files must be a non-empty array of globs`);
    }
    if (ph.tests !== undefined && !Array.isArray(ph.tests)) {
      errors.push(`${label}: tests must be an array of globs`);
    }
    const files = Array.isArray(ph.files) ? ph.files : [];
    const tests = Array.isArray(ph.tests) ? ph.tests : [];
    if (!tests.length) warnings.push(`${label}: no tests globs listed; prove() will still run check, but test files are not explicitly tracked`);
    for (const [kind, list] of [['files', files], ['tests', tests]]) {
      for (const g of list) {
        if (typeof g !== 'string' || !g.trim()) { errors.push(`${label}: ${kind} contains an empty entry`); continue; }
        if (g.startsWith('/') || g.startsWith('..') || g.includes('/../')) errors.push(`${label}: ${kind} entry "${g}" must be repo-relative`);
        const probe = g.replace(/\*\*\/?/g, 'x/').replace(/\*/g, 'x').replace(/\?/g, 'x');
        if (matches(PROTECTED, probe) || /^\.(glite|agents|git)(\/|$)/.test(g)) {
          errors.push(`${label}: ${kind} entry "${g}" overlaps protected paths (.glite/, .agents/, .git/)`);
        }
        if (kind === 'files' && (g === '**' || g === '*' || g === '**/*')) {
          warnings.push(`${label}: broad files glob "${g}" may swallow unrelated files`);
        }
      }
    }
    if (files.length && files.every(f => typeof f === 'string' && matches(tests, f.replace(/\*/g, 'x')))) {
      errors.push(`${label}: every files glob is also matched by tests; prove() needs at least one non-test code file`);
    }
    for (const f of files) {
      if (typeof f !== 'string') continue;
      if (seenFiles.has(f)) { (sharing[ph.id ?? `#${i}`] ??= new Set()).add(f); }
      else seenFiles.set(f, ph.id ?? `#${i}`);
    }
  }
  if (raw.phases.length >= 5 && checkpoints === 0) {
    warnings.push(`${raw.phases.length} phases with no "checkpoint": true; consider adding a checkpoint for human review unless running unattended (goal mode)`);
  }
  if (typeof opts.docText === 'string') {
    const parsedDoc = parsePlanDoc(opts.docText);
    for (const id of seenIds) {
      if (!opts.docText.includes(id)) errors.push(`plan.md is missing phase id "${id}" (keep plan.md and plan.json in sync)`);
    }
    for (const ph of raw.phases) {
      if (ph?.checkpoint && typeof ph.id === 'string') {
        const row = parsedDoc.rows.get(ph.id);
        if (!row || isEmptyCell(row.review)) {
          warnings.push(`checkpoint phase "${ph.id}" has no review guidance in plan.md's Checkpoint Guide (add concrete verification steps instead of "—")`);
        }
      }
    }
    if (!/non[- ]?goals/i.test(opts.docText)) warnings.push('plan.md has no "Non-goals" section; record explicit out-of-scope boundaries to prevent drift');
    if (!/decisions/i.test(opts.docText)) warnings.push('plan.md has no "Decisions" section; record confirmed interview choices and remaining assumptions');
  } else if (opts.checkDoc && raw.phases.length >= 3) {
    warnings.push(`${raw.phases.length}-phase plan has no companion plan.md; add .glite/plan.md for decisions, non-goals, and design specs`);
  }
  // Phases sharing files is normal (fix-up phases, CHANGELOG.md) and enforced:
  // a commit touching a done phase's files re-runs that phase's check. One
  // calm note, not a WARN per file.
  const notes = [];
  const sharers = Object.keys(sharing);
  if (sharers.length) {
    const top = Object.entries([...Object.values(sharing)].flatMap(x => [...x]).reduce((m, f) => (m[f] = (m[f] ?? 0) + 1, m), {}))
      .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f]) => f);
    notes.push(`${sharers.length} phase${sharers.length === 1 ? '' : 's'} share files with earlier phases (most often ${top.join(', ')}). That is fine: a commit that touches a finished phase's files re-runs that phase's check.`);
  }
  return { ok: errors.length === 0, errors, warnings, notes };
}

export function loadPlan(root) {
  const f = join(root, PLAN);
  if (!existsSync(f)) return null;
  return normalize(JSON.parse(readFileSync(f, 'utf8')));
}

function normalize(p) {
  for (const ph of p.phases ?? []) {
    if (!ph.id || !ph.check || !Array.isArray(ph.files)) throw new Error(`${PLAN}: every phase needs id, files and check`);
    ph.tests ??= [];
  }
  return p;
}

// Minimal glob: ** any path, * any segment part, ? one char.
export function globRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
export const matches = (globs, f) => (globs ?? []).some(g => globRe(g).test(f));

// ---------- phases ----------

export function doneIds(root, rev = 'HEAD') {
  if (!rev) return new Set();
  const head = git(['rev-parse', '-q', '--verify', rev], { cwd: root, allow: true });
  if (!head.ok) return new Set();
  const out = git(['log', `--format=%(trailers:key=${TRAILER},valueonly,separator=,)`, rev], { cwd: root });
  return new Set(out.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
}

function proofCommit(root, rev, phaseId) {
  if (!rev) return null;
  const head = git(['rev-parse', '-q', '--verify', rev], { cwd: root, allow: true });
  if (!head.ok) return null;
  const out = git(['log', `--format=%H%x1f%(trailers:key=${TRAILER},valueonly,separator=,)%x1e`, rev], { cwd: root });
  for (const rec of out.split('\x1e')) {
    const [sha, vals] = rec.trim().split('\x1f');
    if (sha && vals && vals.split(',').map(s => s.trim()).includes(phaseId)) return sha;
  }
  return null;
}

export function committedPlan(root, rev = 'HEAD') {
  const head = git(['rev-parse', '-q', '--verify', `${rev}^{tree}`], { cwd: root, allow: true });
  if (!head.ok) return null;
  return planAtTree(root, head.out);
}

export function isInitialized(root) {
  return existsSync(join(gitDir(root), 'glite', 'glite.mjs')) || existsSync(join(root, PLAN));
}

export function phases(root, plan = committedPlan(root), rev = 'HEAD') {
  if (!plan) return null;
  const done = doneIds(root, rev);
  const current = plan.phases.find(p => !done.has(p.id)) ?? null;
  return { plan, done, current, all: plan.phases };
}

// All phases governing a file, each tagged 'current', 'done' or 'future'.
export function matchingPhases(st, rel) {
  const out = [];
  for (const p of st.all) {
    if (matches(p.files, rel) || matches(p.tests, rel)) {
      const kind = st.current && p.id === st.current.id ? 'current' : st.done.has(p.id) ? 'done' : 'future';
      out.push({ phase: p, kind });
    }
  }
  return out;
}

// Primary phase governing a file, prioritizing 'current', then 'done', then 'future'.
export function governs(st, rel) {
  const hits = matchingPhases(st, rel);
  return hits.find(h => h.kind === 'current') ?? hits.find(h => h.kind === 'done') ?? hits[0] ?? null;
}

// ---------- trees ----------

// The working tree (tracked + untracked, minus ignored) as a tree object.
export function workTree(root) {
  const idx = join(stateDir(root), `index-${process.pid}`);
  const env = { ...gitEnv(true), GIT_INDEX_FILE: idx };
  try {
    if (git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root, allow: true }).ok) git(['read-tree', 'HEAD'], { cwd: root, env });
    git(['add', '-A', '--', '.'], { cwd: root, env });
    return git(['write-tree'], { cwd: root, env });
  } finally { rmSync(idx, { force: true }); }
}

const indexTree = root => git(['write-tree'], { cwd: root });
const emptyTree = root => git(['hash-object', '-t', 'tree', '-w', '--stdin'], { cwd: root, input: '' });
export const baseTree = (root, rev = 'HEAD') => {
  const r = git(['rev-parse', '-q', '--verify', `${rev}^{tree}`], { cwd: root, allow: true });
  return r.ok ? r.out : emptyTree(root);
};

export function changed(root, base, tree) {
  return git(['diff-tree', '-r', '--name-only', '--no-renames', base, tree], { cwd: root }).split('\n').filter(Boolean);
}

// ---------- the proof ----------

// The check runs clean: no test-runner context leaking in from whoever ran us.
const checkEnv = () => cleanEnv({ GLITE_PROVING: '1' });

// Checks and guards are POSIX shell. On Windows that shell is Git for Windows'
// sh, which is usually not on PATH (git hooks get it from git itself): find it
// next to git and put its Unix tools first on PATH for the command.
const IS_WIN = process.platform === 'win32';
let shellCache;
function posixShell() {
  if (shellCache) return shellCache;
  if (!IS_WIN) return (shellCache = { bin: 'sh', path: null });
  const roots = [];
  const ep = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  if (ep.status === 0 && ep.stdout.trim()) roots.push(resolve(ep.stdout.trim(), '..', '..', '..'));
  for (const v of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
    if (process.env[v]) roots.push(join(process.env[v], 'Git'), join(process.env[v], 'Programs', 'Git'));
  }
  for (const r of roots) {
    const bin = join(r, 'usr', 'bin', 'sh.exe');
    if (existsSync(bin)) return (shellCache = { bin, path: [join(r, 'usr', 'bin'), join(r, 'mingw64', 'bin'), join(r, 'cmd')] });
  }
  return (shellCache = { bin: 'sh', path: null });
}

function spawnShell(cmd, opts) {
  const { bin, path } = posixShell();
  let env = opts.env;
  if (path) {
    env = { ...env };
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = [...path, env[key] ?? ''].join(';');
  }
  const r = spawnSync(bin, ['-c', cmd], { ...opts, env });
  if (r.error?.code === 'ENOENT' && IS_WIN) r.error.message = 'no POSIX sh found: install Git for Windows (glite runs checks and guards with its sh)';
  return r;
}

// Windows: a folder links as a junction (no admin or Developer Mode needed);
// a file falls back to a copy when symlinks are not allowed.
function linkInto(src, dst) {
  if (!IS_WIN) return symlinkSync(src, dst);
  if (statSync(src).isDirectory()) return symlinkSync(src, dst, "junction");
  try { symlinkSync(src, dst, "file"); } catch { writeFileSync(dst, readFileSync(src)); }
}

function runCheck(cwd, cmd, timeoutMs) {
  const r = spawnShell(cmd, { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 << 20, env: checkEnv() });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { pass: r.status === 0, tail: failureExcerpt(out) || `(exit ${r.status}${r.error ? `, ${r.error.message}` : ''})` };
}

// The part of a failed check's output that says what failed: from the first
// failure marker (TAP "not ok", cargo panics/failures, FAIL/Error lines), else
// the last lines. A passing test list ahead of the summary says nothing.
const FAILURE_LINE = /^\s*(not ok\b|FAIL\b|failures:|thread '.*' panicked|error(\[\w+\])?:|\w*Error\b)|panicked at /;
export function failureExcerpt(out, max = 30) {
  const lines = String(out ?? '').split('\n').filter(l => l.trim());
  const at = lines.findIndex(l => FAILURE_LINE.test(l));
  if (at < 0) return lines.slice(-max).join('\n');
  const part = lines.slice(at, at + max);
  return part.join('\n') + (lines.length > at + max ? `\n… (${lines.length - at - max} more lines)` : '');
}

// A throwaway worktree holding exactly `tree`, with plan.link symlinked in.
function withTree(root, plan, tree, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'glite-'));
  const wt = join(dir, 'wt');
  try {
    git(['worktree', 'add', '-q', '--detach', '--no-checkout', wt], { cwd: root, clean: true });
    git(['read-tree', '--reset', '-u', tree], { cwd: wt, clean: true });
    for (const l of plan.link ?? ['node_modules']) {
      if (existsSync(join(root, l)) && !existsSync(join(wt, l))) linkInto(join(root, l), join(wt, l));
    }
    return fn(wt);
  } finally {
    git(['worktree', 'remove', '--force', wt], { cwd: root, allow: true, clean: true });
    rmSync(dir, { recursive: true, force: true });
    git(['worktree', 'prune'], { cwd: root, allow: true, clean: true });
  }
}

// Prove `phase` for the change base → tree.
export function prove(root, plan, phase, base, tree) {
  const files = changed(root, base, tree);
  const code = files.filter(f => matches(phase.files, f) && !matches(phase.tests, f));
  if (!code.length) return { ok: false, steps: [`no code of phase "${phase.id}" changed (only tests or nothing), so nothing shows its tests depend on a change`] };
  const timeout = (plan.timeoutSec ?? 300) * 1000;
  return withTree(root, plan, tree, wt => {
    const steps = [];
    const withIt = runCheck(wt, phase.check, timeout);
    steps.push(`${withIt.pass ? 'pass' : 'FAIL'}: \`${phase.check}\` passes with the change${withIt.pass ? '' : `\n${withIt.tail}`}`);
    if (!withIt.pass) return { ok: false, steps };
    const baseHas = new Set(git(['ls-tree', '-r', '--name-only', base], { cwd: root }).split('\n').filter(Boolean));
    for (const f of code) {
      if (baseHas.has(f)) git(['checkout', '-q', base, '--', f], { cwd: wt, clean: true });
      else rmSync(join(wt, f), { force: true });
    }
    const without = runCheck(wt, phase.check, timeout);
    steps.push(`${!without.pass ? 'pass' : 'FAIL'}: with the code put back (${code.join(', ')}) and the tests kept, the check fails${without.pass ? '. It still passes, so the tests do not depend on the change: write a test that fails without it' : ''}`);
    return { ok: !without.pass, steps };
  });
}

function stillPasses(root, plan, phase, base, tree, rev = 'HEAD') {
  const timeout = (plan.timeoutSec ?? 300) * 1000;
  const testsChanged = changed(root, base, tree).some(f => matches(phase.tests, f));
  return withTree(root, plan, tree, wt => {
    const r = runCheck(wt, phase.check, timeout);
    const steps = [r.pass ? `pass: done phase "${phase.id}" still passes` : `FAIL: done phase "${phase.id}" no longer passes \`${phase.check}\`\n${r.tail}`];
    if (!r.pass || !testsChanged) return { ok: r.pass, steps };
    // Done phase's tests changed: verify they still depend on its code (prevents hollowing tests on a done phase).
    const sha = proofCommit(root, rev, phase.id);
    const pParent = sha ? git(['rev-parse', '-q', '--verify', `${sha}^`], { cwd: root, allow: true }) : { ok: false };
    const proofBase = pParent.ok ? baseTree(root, `${sha}^`) : emptyTree(root);
    const baseFiles = new Set(git(['ls-tree', '-r', '--name-only', proofBase], { cwd: root }).split('\n').filter(Boolean));
    const treeFiles = git(['ls-tree', '-r', '--name-only', tree], { cwd: root }).split('\n').filter(Boolean);
    const code = [...new Set([...treeFiles, ...baseFiles])].filter(f => matches(phase.files, f) && !matches(phase.tests, f));
    if (!code.length) return { ok: true, steps };
    for (const f of code) {
      if (baseFiles.has(f)) git(['checkout', '-q', proofBase, '--', f], { cwd: wt, clean: true });
      else rmSync(join(wt, f), { force: true });
    }
    const without = runCheck(wt, phase.check, timeout);
    steps.push(`${!without.pass ? 'pass' : 'FAIL'}: done phase "${phase.id}" tests still fail with its code put back (${code.join(', ')})${without.pass ? '. They still pass, so the tests no longer depend on its implementation' : ''}`);
    return { ok: !without.pass, steps };
  });
}

function planAtTree(root, tree) {
  const r = git(['show', `${tree}:${PLAN}`], { cwd: root, allow: true });
  return r.ok ? normalize(JSON.parse(r.out)) : null;
}

// Judge a change (base → tree) as a commit would be judged.
export function judge(root, base, tree, opts = {}) {
  const rev = opts.rev === undefined ? 'HEAD' : opts.rev;
  const basePlan = planAtTree(root, base);
  const files = changed(root, base, tree);
  const allowMeta = process.env.GLITE_ALLOW_META === '1';
  if ((basePlan || committedGuardrails(root, base)) && files.length) {
    const meta = files.filter(f => matches(protectedWorkGlobs(root), f));
    if (meta.length && !allowMeta) {
      return { ok: false, reason: `protected glite/agent files cannot be changed without GLITE_ALLOW_META=1: ${meta.join(', ')}` };
    }
  }
  const treePlan = planAtTree(root, tree);
  if (!basePlan && !treePlan) return { ok: true, ungoverned: true, reason: 'no .glite/plan.json: not governed' };
  if (!files.length) return { ok: true, reason: 'nothing changed' };
  const activePlan = (allowMeta && treePlan) ? treePlan : (basePlan ?? treePlan);
  if (!activePlan) return { ok: true, ungoverned: true, reason: 'no .glite/plan.json: not governed' };
  const st = phases(root, activePlan, rev);
  const future = [], doneTouched = new Set();
  let current = false;
  for (const f of files) {
    const hits = matchingPhases(st, f);
    if (!hits.length) continue;
    let hasCurrentOrDone = false;
    for (const h of hits) {
      if (h.kind === 'current') { current = true; hasCurrentOrDone = true; }
      if (h.kind === 'done') { doneTouched.add(h.phase); hasCurrentOrDone = true; }
    }
    if (!hasCurrentOrDone) future.push(`${f} (phase "${hits[0].phase.id}")`);
  }
  if (future.length) return { ok: false, reason: `phase "${st.current?.id}" comes first; these belong to a later phase: ${future.join(', ')}` };
  const steps = [];
  for (const p of doneTouched) {
    const r = stillPasses(root, st.plan, p, base, tree, rev);
    steps.push(...r.steps);
    if (!r.ok) return { ok: false, reason: `phase "${p.id}" is done and its check now fails`, steps };
  }
  if (!current) return { ok: true, reason: 'touches no unfinished phase', steps };
  if (opts.skipProve) return { ok: false, currentPhase: st.current, reason: `touches unfinished phase "${st.current.id}" without a proof`, steps };
  const p = prove(root, st.plan, st.current, base, tree);
  steps.push(...p.steps);
  return p.ok
    ? { ok: true, phase: st.current, reason: `phase "${st.current.id}" proven: passes with the change, fails without it`, steps }
    : { ok: false, reason: `phase "${st.current.id}" is not proven`, steps };
}

// ---------- guardrails and ADRs ----------
//
// .glite/guardrails.json holds a project's standing rules; .glite/adr/ holds
// the decisions behind them (same format as gmod's docs/adr). Every rule
// records how strongly it is held (its level). Rules at `check` or `hook`
// level name a command (`run`) that glite runs for every client and git:
// it gets one normalized event as JSON on stdin; exit 0 allows, anything
// else denies with its stderr as the reason. Rules at other levels are only
// defined; glite delivers `prompt`-level ones in the routine it injects.

const GUARD_LEVELS = ['prompt', 'skill', 'check', 'hook', 'sandbox'];
const RUN_LEVELS = new Set(['check', 'hook']);
const GUARD_ON = ['tool', 'commit', 'push'];
const GUARD_TOOLS = ['write', 'shell'];
const ADR_STATUS = ['proposed', 'accepted', 'superseded', 'deprecated'];
const ADR_FILE_RE = /^(\d{4})-[a-z0-9][a-z0-9-]*\.md$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function parseJsonOrNull(text) { try { return JSON.parse(text); } catch { return null; } }

// The guardrails committed at `rev` (the ones in force), or null.
export function committedGuardrails(root, rev = 'HEAD') {
  const r = git(['show', `${rev}:${GUARDRAILS}`], { cwd: root, allow: true });
  if (!r.ok) return null;
  const g = parseJsonOrNull(r.out);
  return Array.isArray(g?.guardrails) ? g : null;
}

export function parseAdr(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([a-z_]+):\s*(.*)$/i);
      if (kv) meta[kv[1].toLowerCase()] = kv[2].trim();
    }
  }
  const body = m ? m[2] : String(text);
  const sections = {};
  const parts = body.split(/^##\s+(.+?)\s*$/m);
  for (let i = 1; i < parts.length; i += 2) sections[parts[i].toLowerCase()] = parts[i + 1].trim();
  const rules = [...(sections.rules ?? '').matchAll(/^\s*[-*]\s*(must|should)\s*:\s*(.+?)\s*$/gim)]
    .map(r => ({ level: r[1].toLowerCase(), text: r[2] }));
  return { meta, sections, rules, frontmatter: Boolean(m) };
}

// files: [{ name, text }] from one or more ADR folders (later entries win).
export function validateAdrs(files) {
  const errors = [], warnings = [];
  const byId = new Map();
  for (const f of files) {
    const fm = f.name.match(ADR_FILE_RE);
    if (!fm) { errors.push(`adr/${f.name}: name must be NNNN-lowercase-slug.md`); continue; }
    const a = parseAdr(f.text);
    const label = `adr/${f.name}`;
    if (!a.frontmatter) { errors.push(`${label}: needs a --- frontmatter block (id, title, status, scope)`); continue; }
    if (a.meta.id !== fm[1]) errors.push(`${label}: frontmatter id "${a.meta.id ?? ''}" must match the file number ${fm[1]}`);
    if (!a.meta.title) errors.push(`${label}: title is missing`);
    if (!ADR_STATUS.includes(a.meta.status)) errors.push(`${label}: status must be one of ${ADR_STATUS.join(', ')}`);
    if (!a.meta.scope) warnings.push(`${label}: no scope; say which files it governs (globs), or "**" if truly everything`);
    if (!a.sections.context) errors.push(`${label}: "## Context" section is missing or empty`);
    if (!a.sections.decision) errors.push(`${label}: "## Decision" section is missing or empty`);
    if (!a.rules.length) errors.push(`${label}: "## Rules" needs at least one "- must: …" or "- should: …" line`);
    byId.set(fm[1], { ...a, id: fm[1], file: f.name });
  }
  const ids = new Set(byId.keys());
  for (const a of byId.values()) {
    if (a.meta.supersedes && !ids.has(a.meta.supersedes)) errors.push(`adr/${a.file}: supersedes ${a.meta.supersedes}, which does not exist`);
  }
  return { errors, warnings, adrs: [...byId.values()], ids };
}

// Path-like token of a run command (the script it runs), if any.
function runScript(run) {
  for (const tok of String(run).split(/\s+/)) {
    const t = tok.replace(/^['"]|['"]$/g, '');
    if (t && !t.startsWith('-') && t.includes('/')) return t.replace(/^\.\//, '');
  }
  return null;
}

export function validateGuardrails(raw, opts = {}) {
  const errors = [], warnings = [], gaps = [];
  const adrs = opts.adrs ?? [];
  const adrIds = new Set(adrs.map(a => a.id));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.guardrails)) {
    return { ok: false, errors: ['guardrails.json must be an object with a "guardrails" array'], warnings, gaps };
  }
  const seen = new Set();
  const heldByAdr = new Map();
  raw.guardrails.forEach((g, i) => {
    const label = `guardrails[${i}]${g?.id ? ` ("${g.id}")` : ''}`;
    if (!g || typeof g !== 'object') { errors.push(`${label}: must be an object`); return; }
    if (typeof g.id !== 'string' || !ID_RE.test(g.id)) errors.push(`${label}: id must match ${ID_RE}`);
    else if (seen.has(g.id)) errors.push(`${label}: duplicate id`);
    else seen.add(g.id);
    if (typeof g.rule !== 'string' || !g.rule.trim()) errors.push(`${label}: rule must say what must or should hold`);
    if (!['must', 'should'].includes(g.strength)) errors.push(`${label}: strength must be "must" or "should"`);
    if (!GUARD_LEVELS.includes(g.level)) errors.push(`${label}: level must be one of ${GUARD_LEVELS.join(', ')}`);
    if (g.adr !== undefined) {
      if (typeof g.adr !== 'string' || !/^\d{4}$/.test(g.adr)) errors.push(`${label}: adr must be a 4-digit ADR id such as "0003"`);
      else if (!adrIds.has(g.adr)) errors.push(`${label}: adr ${g.adr} does not exist in ${ADR_DIR}/`);
    }
    const runs = RUN_LEVELS.has(g.level);
    if (runs) {
      if (typeof g.run !== 'string' || !g.run.trim()) errors.push(`${label}: level "${g.level}" needs run (the command glite runs)`);
      if (!Array.isArray(g.on) || !g.on.length || g.on.some(o => !GUARD_ON.includes(o))) errors.push(`${label}: on must be a non-empty subset of ${GUARD_ON.join(', ')}`);
      else if (g.level === 'hook' && !g.on.includes('tool')) warnings.push(`${label}: level "hook" but on has no "tool"; it only runs at ${g.on.join('/')}, which is level "check"`);
      const script = typeof g.run === 'string' ? runScript(g.run) : null;
      if (script && !script.startsWith('.glite/')) warnings.push(`${label}: runs ${script}, which is outside .glite/, so an agent could edit it; move it to ${GUARDS_DIR}/`);
      if (g.fail !== undefined && !['closed', 'open'].includes(g.fail)) errors.push(`${label}: fail must be "closed" or "open"`);
      if (g.timeoutSec !== undefined && (typeof g.timeoutSec !== 'number' || g.timeoutSec <= 0)) errors.push(`${label}: timeoutSec must be a positive number`);
      const m = g.match ?? {};
      if (typeof m !== 'object' || Array.isArray(m)) errors.push(`${label}: match must be an object`);
      else {
        for (const k of ['paths', 'exclude']) {
          if (m[k] !== undefined && (!Array.isArray(m[k]) || m[k].some(x => typeof x !== 'string' || !x))) errors.push(`${label}: match.${k} must be an array of globs`);
        }
        if (m.tools !== undefined && (!Array.isArray(m.tools) || m.tools.some(t => !GUARD_TOOLS.includes(t)))) errors.push(`${label}: match.tools must be a subset of ${GUARD_TOOLS.join(', ')}`);
        if (m.command !== undefined) { try { new RegExp(m.command); } catch (e) { errors.push(`${label}: match.command is not a valid regex: ${e.message}`); } }
        if (m.paths?.length && !m.command && Array.isArray(g.on) && g.on.includes('tool') && (!m.tools || m.tools.includes('shell'))) {
          if (!g.on.includes('commit')) warnings.push(`${label}: matches on paths only; at tool time glite sees files shell commands write with > >> or tee, but not cp, mv, sed -i or scripts. Add "commit" to on so the commit catches those`);
        }
      }
    } else {
      if (g.run !== undefined) errors.push(`${label}: run is only used at level check or hook; at "${g.level}" the rule is defined, not run`);
      if (!g.lives_in) warnings.push(`${label}: say where a "${g.level}"-level rule is held (lives_in), e.g. CLAUDE.md, a skill, the sandbox config`);
    }
    if (g.strength === 'must' && (g.level === 'prompt' || g.level === 'skill')) {
      gaps.push(`"${g.id}" is a must rule held only by a ${g.level}; a model can ignore it and nothing would show it${g.detects ? '' : '. Say how a break would be noticed (detects), or move it to check or hook'}`);
    }
    if (runs && g.adr) heldByAdr.set(g.adr, true);
  });
  for (const a of adrs) {
    if (a.meta.status !== 'accepted') continue;
    const musts = a.rules.filter(r => r.level === 'must').length;
    if (musts && !heldByAdr.has(a.id)) gaps.push(`ADR ${a.id} (${a.meta.title}) has ${musts} must rule(s) and no check or hook guardrail pointing at it`);
  }
  return { ok: errors.length === 0, errors, warnings, gaps };
}

function readAdrFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(n => n.endsWith('.md')).sort().map(name => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}

// Validate the guardrails and ADRs a folder would put in force. For a draft
// folder, its ADRs are laid over the committed ones.
export function validateMeta(root, dir = join(root, '.glite')) {
  const isDraft = resolve(dir) === resolve(root, DRAFT_DIR);
  const adrFiles = [
    ...(isDraft ? readAdrFiles(join(root, ADR_DIR)) : []),
    ...readAdrFiles(join(dir, 'adr')),
  ];
  const a = validateAdrs(adrFiles);
  let gfile = join(dir, 'guardrails.json');
  if (isDraft && !existsSync(gfile)) gfile = join(root, GUARDRAILS);
  const out = { errors: [...a.errors], warnings: [...a.warnings], gaps: [], adrs: a.adrs, guardrails: null, present: adrFiles.length > 0 || existsSync(gfile) };
  if (existsSync(gfile)) {
    const raw = parseJsonOrNull(readFileSync(gfile, 'utf8'));
    if (!raw) out.errors.push(`${relative(root, gfile)}: invalid JSON`);
    else {
      const g = validateGuardrails(raw, { adrs: a.adrs });
      out.errors.push(...g.errors); out.warnings.push(...g.warnings); out.gaps.push(...g.gaps);
      out.guardrails = raw;
    }
  } else if (a.adrs.length) {
    for (const x of a.adrs) {
      const musts = x.rules.filter(r => r.level === 'must').length;
      if (x.meta.status === 'accepted' && musts) out.gaps.push(`ADR ${x.id} (${x.meta.title}) has ${musts} must rule(s) and no guardrails.json entry`);
    }
  }
  out.ok = out.errors.length === 0;
  return out;
}

function guardMatches(g, ev) {
  if (!RUN_LEVELS.has(g.level) || typeof g.run !== 'string' || !g.run.trim()) return false;
  if (!(g.on ?? []).includes(ev.event)) return false;
  const m = g.match ?? {};
  if (ev.event === 'tool' && m.tools?.length && !m.tools.includes(ev.tool)) return false;
  const paths = (ev.paths ?? []).filter(p => !matches(m.exclude, p));
  if (m.paths?.length && !paths.some(p => matches(m.paths, p))) return false;
  if (!m.paths?.length && m.exclude?.length && ev.paths?.length && !paths.length) return false;
  if (m.command) {
    let re; try { re = new RegExp(m.command); } catch { return false; }
    if (!ev.command || !re.test(ev.command)) return false;
  }
  return true;
}

function runGuard(cwd, g, ev) {
  const secs = g.timeoutSec ?? 10;
  const r = spawnShell(g.run, {
    cwd, encoding: 'utf8', timeout: secs * 1000, maxBuffer: 16 << 20,
    input: JSON.stringify({ ...ev, root: cwd, guard: { id: g.id, rule: g.rule, adr: g.adr ?? null } }),
    env: cleanEnv({ GLITE_GUARD: g.id, GLITE_PROVING: '1' }),
  });
  const who = `guard "${g.id}"${g.adr ? ` (ADR ${g.adr})` : ''}`;
  if (r.error || r.signal) {
    const why = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM' ? `timed out after ${secs}s` : `could not run (${r.error?.message ?? r.signal})`;
    return g.fail === 'open'
      ? { ok: true, warn: `${who} ${why}; allowed because its fail is "open"` }
      : { ok: false, reason: `${who} ${why}, so it fails closed. Rule: ${g.rule}` };
  }
  if (r.status === 0) return { ok: true };
  const msg = `${r.stderr ?? ''}`.trim() || `${r.stdout ?? ''}`.trim() || `exit ${r.status}`;
  return { ok: false, reason: `${who} refused: ${msg.split('\n').slice(-6).join(' ')}. Rule: ${g.rule}` };
}

// Run every guardrail that matches ev, in order; the first refusal wins.
export function runGuards(cfg, ev, cwd) {
  const hits = (cfg?.guardrails ?? []).filter(g => guardMatches(g, ev));
  const warns = [];
  for (const g of hits) {
    // A guard sees only the paths it is about: its exclusions are taken out.
    const keep = p => !matches(g.match?.exclude, p);
    const r = runGuard(cwd, g, { ...ev, paths: (ev.paths ?? []).filter(keep), ...(ev.writes ? { writes: ev.writes.filter(w => keep(w.path)) } : {}) });
    if (r.warn) warns.push(r.warn);
    if (!r.ok) return { ok: false, reason: r.reason, ran: hits.map(h => h.id), warns };
  }
  return { ok: true, ran: hits.map(h => h.id), warns };
}

// Guardrails at commit or push time run in a throwaway worktree holding
// exactly the tree being judged, so they see what is committed, not the
// working copy.
function treeGuards(root, cfg, base, tree, event) {
  if (!cfg) return { ok: true, ran: [], warns: [] };
  const ev = { glite: 1, event, client: 'git', tool: null, toolName: null, paths: changed(root, base, tree), command: null, input: null, phase: phases(root)?.current?.id ?? null, base, tree };
  if (!cfg.guardrails.some(g => guardMatches(g, ev))) return { ok: true, ran: [], warns: [] };
  return withTree(root, committedPlan(root) ?? {}, tree, wt => runGuards(cfg, ev, wt));
}

// ---------- digest (read-only surface-area extraction) ----------

const CONFIG_DEP_RE = /(^|\/)(package\.json|Cargo\.toml|pyproject\.toml|go\.mod|requirements[^/]*\.txt|Dockerfile[^/]*|docker-compose[^/]*|\.env[^/]*|tsconfig\.json|[^/]*\.config\.[a-z0-9]+|schema\.[^/]+|[^/]*\.sql|migrations\/.*)$/i;
const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec|specs)\/|(\.|_)(test|spec)\.[a-z0-9]+$|_test\.go$|(^|\/)test_[^/]*\.py$/i;

function capList(items, limit = 10) {
  const arr = [...items];
  if (arr.length <= limit) return arr.join(', ');
  return `${arr.slice(0, limit).join(', ')} (+${arr.length - limit} more)`;
}

function diffPackageJsonDeps(root, file, baseRev, headRev) {
  const load = rev => {
    if (!rev) return {};
    const r = git(['--no-optional-locks', 'show', `${rev}:${file}`], { cwd: root, allow: true });
    if (!r.ok) return {};
    try {
      const pkg = JSON.parse(r.out);
      return { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    } catch { return {}; }
  };
  const before = load(baseRev), after = load(headRev);
  const out = [];
  for (const [k, v] of Object.entries(after)) {
    if (!(k in before)) out.push(`+${k}@${v}`);
    else if (before[k] !== v) out.push(`~${k}@${v}`);
  }
  for (const k of Object.keys(before)) {
    if (!(k in after)) out.push(`-${k}`);
  }
  return out;
}

export function analyzeRange(root, baseRev, headRev, opts = {}) {
  const doneBefore = opts.doneBefore ?? [];
  const allTestGlobs = opts.testGlobs ?? [];
  const diffArgs = extra => baseRev
    ? ['--no-optional-locks', 'diff', ...extra, '--no-renames', baseRev, headRev]
    : ['--no-optional-locks', 'show', '--format=', ...extra, '--no-renames', headRev];
  const stat = git(diffArgs(['--shortstat']), { cwd: root, allow: true }).out.trim();
  const nameStatusRaw = git(diffArgs(['--name-status']), { cwd: root, allow: true }).out;
  const files = [];
  for (const line of nameStatusRaw.split('\n').filter(Boolean)) {
    const m = line.match(/^([AMDTRCU])\d*\t(.+)$/);
    if (m) files.push({ status: m[1], path: m[2].trim() });
  }
  const configDeps = new Set();
  const depChanges = new Set();
  const retroactive = new Map();
  for (const { path: f } of files) {
    if (matches(PROTECTED_WORK, f)) continue;
    if (CONFIG_DEP_RE.test(f)) {
      configDeps.add(f);
      if (f === 'package.json' || f.endsWith('/package.json')) {
        for (const d of diffPackageJsonDeps(root, f, baseRev, headRev)) depChanges.add(d);
      }
    }
    for (const dp of doneBefore) {
      if (matches(dp.files, f) || matches(dp.tests, f)) {
        if (!retroactive.has(dp.id)) retroactive.set(dp.id, new Set());
        retroactive.get(dp.id).add(f);
      }
    }
  }
  const patch = git(diffArgs(['-U0']), { cwd: root, allow: true, raw: true }).out;
  const exposed = new Set();
  const tests = new Set();
  let curFile = null, isTest = false, prevRustTestAttr = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ b/')) {
      curFile = line.slice(6).trim();
      isTest = matches(allTestGlobs, curFile) || TEST_FILE_RE.test(curFile);
      prevRustTestAttr = false;
      continue;
    }
    if (line.startsWith('+++ ')) { curFile = null; prevRustTestAttr = false; continue; }
    if (!curFile || matches(PROTECTED_WORK, curFile)) continue;
    if (!line.startsWith('+') || line.startsWith('+++')) { prevRustTestAttr = false; continue; }
    const body = line.slice(1);
    if (isTest) {
      let m = body.match(/^\s*(?:test|it)\s*\(\s*(['"`])(.+?)\1/);
      if (m) { tests.add(m[2].trim()); prevRustTestAttr = false; continue; }
      m = body.match(/^\s*(?:async\s+)?def\s+(test_[\w]+)\s*\(/);
      if (m) { tests.add(m[1]); prevRustTestAttr = false; continue; }
      m = body.match(/^\s*func\s+(Test[\w]+)\s*\(/);
      if (m) { tests.add(m[1]); prevRustTestAttr = false; continue; }
      if (/^\s*#\[(?:[\w:]*::)?test\b/.test(body)) { prevRustTestAttr = true; continue; }
      if (prevRustTestAttr) {
        m = body.match(/^\s*(?:async\s+)?fn\s+([\w]+)\s*\(/);
        if (m) tests.add(m[1]);
        prevRustTestAttr = false;
        continue;
      }
      continue;
    }
    let m = body.match(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/);
    if (m) exposed.add(m[1]);
    else if ((m = body.match(/^(?:async\s+)?def\s+([A-Za-z][\w]*)\s*\(/))) exposed.add(m[1]);
    else if ((m = body.match(/^class\s+([A-Za-z][\w]*)/))) exposed.add(m[1]);
    else if ((m = body.match(/^func\s+(?:\([^)]*\)\s+)?([A-Z][\w]*)\s*\(/))) exposed.add(m[1]);
    else if ((m = body.match(/^type\s+([A-Z][\w]*)\b/))) exposed.add(m[1]);
    else if ((m = body.match(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const)\s+([A-Za-z_][\w]*)/))) exposed.add(m[1]);
    const route = body.match(/\b(?:app|router|server|fastify|hono)\.(get|post|put|patch|delete)\s*\(\s*(['"`])([^'"`]+)\2/i);
    if (route) exposed.add(`${route[1].toUpperCase()} ${route[3]}`);
  }
  return { stat, files, exposed: [...exposed], tests: [...tests], configDeps: [...configDeps], depChanges: [...depChanges], retroactive };
}

function formatSurfaceLines(info, prefix = '- ') {
  const lines = [];
  if (info.exposed.length) lines.push(`${prefix}Surface: ${capList(info.exposed.map(s => `\`${s}\``))}`);
  if (info.tests.length) lines.push(`${prefix}Tests: ${capList(info.tests.map(t => `\`${t}\``))}`);
  if (info.depChanges.length || info.configDeps.length) {
    const parts = [];
    if (info.depChanges.length) parts.push(capList(info.depChanges.map(d => `\`${d}\``), 8));
    const nonPkg = info.configDeps.filter(f => !(info.depChanges.length && (f === 'package.json' || f.endsWith('/package.json'))));
    if (nonPkg.length) parts.push(capList(nonPkg.map(f => `\`${f}\``), 6));
    lines.push(`${prefix}Deps/config: ${parts.join('; ')}`);
  }
  if (info.retroactive.size) {
    const items = [...info.retroactive.entries()].map(([id, fs]) => `\`${id}\` (${[...fs].join(', ')})`);
    lines.push(`${prefix}Touched done phases: ${items.join('; ')}`);
  }
  return lines;
}

export function digest(root, opts = {}) {
  const st = phases(root);
  if (!st) return 'no committed .glite/plan.json here';
  const allTestGlobs = st.all.flatMap(p => p.tests ?? []);
  if (opts.since) {
    const info = analyzeRange(root, opts.since, 'HEAD', { testGlobs: allTestGlobs });
    const log = git(['--no-optional-locks', 'log', '--oneline', `${opts.since}..HEAD`], { cwd: root, allow: true }).out;
    const lines = [
      `glite digest: ${opts.since}..HEAD${info.stat ? ` (${info.stat})` : ''}`,
      ...(log ? log.split('\n').map(l => `  ${l}`) : []),
      ...formatSurfaceLines(info),
    ];
    if (!formatSurfaceLines(info).length) lines.push('- No exported symbols, test cases, or config/dep changes detected.');
    return lines.join('\n');
  }
  const donePhases = st.all.filter(p => st.done.has(p.id));
  if (!donePhases.length) return 'glite digest: no phases proven yet.';
  if (opts.phase) {
    const idx = st.all.findIndex(p => p.id === opts.phase);
    if (idx < 0) throw new Error(`unknown phase "${opts.phase}"`);
    const p = st.all[idx];
    if (!st.done.has(p.id)) throw new Error(`phase "${opts.phase}" is not proven yet`);
    const sha = proofCommit(root, 'HEAD', p.id);
    const parent = sha && git(['--no-optional-locks', 'rev-parse', '-q', '--verify', `${sha}^`], { cwd: root, allow: true }).ok ? `${sha}^` : null;
    const doneBefore = st.all.slice(0, idx).filter(x => st.done.has(x.id));
    const info = analyzeRange(root, parent, sha, { doneBefore, testGlobs: allTestGlobs });
    const surf = formatSurfaceLines(info);
    return [
      `glite digest: phase \`${p.id}\` (\`${sha.slice(0, 7)}\`)${p.goal ? ` — ${p.goal}` : ''}${info.stat ? ` [${info.stat}]` : ''}`,
      `Diff: \`git diff ${parent ? `${parent}..${sha}` : sha}\``,
      ...(surf.length ? surf : ['- No exported symbols, test cases, or config/dep changes detected.']),
    ].join('\n');
  }
  if (opts.last) {
    const lastDone = donePhases[donePhases.length - 1];
    const lastIdx = st.all.findIndex(p => p.id === lastDone.id);
    let prevCpIdx = -1;
    for (let i = lastIdx - 1; i >= 0; i--) if (st.all[i].checkpoint && st.done.has(st.all[i].id)) { prevCpIdx = i; break; }
    const slice = st.all.slice(prevCpIdx + 1, lastIdx + 1).filter(p => st.done.has(p.id));
    const doneBefore = prevCpIdx >= 0 ? st.all.slice(0, prevCpIdx + 1).filter(p => st.done.has(p.id)) : [];
    let baseRev = null;
    if (prevCpIdx >= 0) baseRev = proofCommit(root, 'HEAD', st.all[prevCpIdx].id);
    else if (slice.length) {
      const firstSha = proofCommit(root, 'HEAD', slice[0].id);
      if (firstSha && git(['--no-optional-locks', 'rev-parse', '-q', '--verify', `${firstSha}^`], { cwd: root, allow: true }).ok) baseRev = `${firstSha}^`;
    }
    const info = analyzeRange(root, baseRev, 'HEAD', { doneBefore, testGlobs: allTestGlobs });
    const surf = formatSurfaceLines(info);
    return [
      `glite digest (latest slice: ${slice.map(p => `\`${p.id}\``).join(' → ')})${info.stat ? ` [${info.stat}]` : ''}`,
      `Diff: \`git diff ${baseRev ? `${baseRev}..HEAD` : 'HEAD'}\``,
      ...(surf.length ? surf : ['- No exported symbols, test cases, or config/dep changes detected.']),
    ].join('\n');
  }
  const lines = [`glite digest: ${donePhases.length}/${st.all.length} phases proven${st.current ? ` (current: ${st.current.id})` : ' (all done)'}`];
  for (const p of donePhases) {
    const idx = st.all.findIndex(x => x.id === p.id);
    const sha = proofCommit(root, 'HEAD', p.id);
    if (!sha) continue;
    const parent = git(['--no-optional-locks', 'rev-parse', '-q', '--verify', `${sha}^`], { cwd: root, allow: true }).ok ? `${sha}^` : null;
    const doneBefore = st.all.slice(0, idx).filter(x => st.done.has(x.id));
    const info = analyzeRange(root, parent, sha, { doneBefore, testGlobs: allTestGlobs });
    lines.push('', `### \`${p.id}\` (\`${sha.slice(0, 7)}\`)${p.goal ? ` — ${p.goal}` : ''}${info.stat ? ` [${info.stat}]` : ''}`);
    const surf = formatSurfaceLines(info);
    lines.push(...(surf.length ? surf : [`- Files: ${capList(info.files.map(f => `\`${f.path}\``), 8)}`]));
  }
  return lines.join('\n');
}

// ---------- git hooks ----------

// pre-commit: judge the staged change; remember the verdict for commit-msg.
function preCommit(root) {
  const tree = indexTree(root);
  const base = baseTree(root);
  let v = judge(root, base, tree);
  if (v.ok) {
    const g = treeGuards(root, committedGuardrails(root), base, tree, 'commit');
    for (const w of g.warns ?? []) process.stderr.write(`glite: ${w}\n`);
    if (!g.ok) v = { ...v, ok: false, phase: null, reason: g.reason };
    else if (g.ran?.length) v = { ...v, steps: [...(v.steps ?? []), `pass: guardrails ${g.ran.join(', ')}`] };
  }
  writeFileSync(join(stateDir(root), 'verdict.json'), JSON.stringify({ tree, phase: v.phase?.id ?? null, ok: v.ok }));
  if (v.steps?.length) process.stderr.write(v.steps.map(s => `glite: ${s}`).join('\n') + '\n');
  if (!v.ok) { process.stderr.write(`glite: commit refused: ${v.reason}\n`); return 1; }
  process.stderr.write(`glite: ${v.reason}\n`);
  return 0;
}

// commit-msg: stamp the proof, only on the exact tree pre-commit judged.
function commitMsg(root, msgFile) {
  const f = join(stateDir(root), 'verdict.json');
  const tree = indexTree(root);
  let v = null;
  try { v = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  rmSync(f, { force: true });
  if (!v || v.tree !== tree || !v.ok) {
    process.stderr.write('glite: commit refused: pre-commit did not judge this exact change (was it skipped?)\n');
    return 1;
  }
  const cleaned = readFileSync(msgFile, 'utf8').replace(new RegExp(`^${TRAILER}:.*\\r?\\n?`, 'gmi'), '');
  writeFileSync(msgFile, cleaned);
  if (v.phase) git(['interpret-trailers', '--in-place', '--trailer', `${TRAILER}: ${v.phase}`, msgFile], { cwd: root });
  return 0;
}

// post-commit: print a compact progress summary after every Glite-Proof commit,
// and a full report (plus pause marker) at checkpoint phases or plan completion.
function postCommit(root) {
  const st = phases(root);
  if (!st) return 0;
  const rawId = git(['log', '-1', `--format=%(trailers:key=${TRAILER},valueonly,separator=,)`, 'HEAD'], { cwd: root, allow: true }).out.trim();
  const id = rawId.split(',').map(s => s.trim()).filter(Boolean)[0];
  if (!id) return 0;
  const ph = st.all.find(p => p.id === id);
  if (!ph) return 0;
  const sha = git(['rev-parse', 'HEAD'], { cwd: root });
  const short = sha.slice(0, 7);
  const doneCount = st.all.filter(p => st.done.has(p.id)).length;
  const total = st.all.length;
  if (!st.current) {
    process.stderr.write(`glite: [${doneCount}/${total} done] ✓ phase "${id}" proven (${short}) — all phases complete\n${report(root)}\n`);
    return 0;
  }
  if (ph.checkpoint) {
    writeFileSync(join(stateDir(root), 'checkpoint.json'), JSON.stringify({ sha, phase: id }));
    const idx = st.all.findIndex(p => p.id === id);
    let prevCpIdx = -1;
    for (let i = idx - 1; i >= 0; i--) if (st.all[i].checkpoint) { prevCpIdx = i; break; }
    const slice = st.all.slice(prevCpIdx + 1, idx + 1);
    const out = [
      `glite: [${doneCount}/${total} done] ✓ phase "${id}" proven (${short}) — checkpoint reached`,
      report(root),
    ];
    // Actual git delta since the previous checkpoint (or before the first phase in this slice).
    let baseRev = null;
    if (prevCpIdx >= 0) {
      baseRev = proofCommit(root, 'HEAD^', st.all[prevCpIdx].id);
    } else if (slice.length) {
      const firstSha = proofCommit(root, 'HEAD', slice[0].id);
      if (firstSha && git(['rev-parse', '-q', '--verify', `${firstSha}^`], { cwd: root, allow: true }).ok) baseRev = `${firstSha}^`;
    }
    if (baseRev) {
      const stat = git(['diff', '--shortstat', `${baseRev}..HEAD`], { cwd: root, allow: true }).out;
      const log = git(['log', '--oneline', `${baseRev}..HEAD`], { cwd: root, allow: true }).out;
      if (stat || log) {
        out.push(`glite: delta since last checkpoint${stat ? ` (${stat})` : ''}:`);
        if (log) out.push(...log.split('\n').map(l => `  ${l}`));
      }
    }
    const doneBefore = prevCpIdx >= 0 ? st.all.slice(0, prevCpIdx + 1).filter(p => st.done.has(p.id)) : [];
    const surfInfo = analyzeRange(root, baseRev, 'HEAD', { doneBefore, testGlobs: st.all.flatMap(p => p.tests ?? []) });
    const surfLines = formatSurfaceLines(surfInfo, '  - ');
    if (surfLines.length) {
      out.push('glite: surface area since last checkpoint:');
      out.push(...surfLines);
    }
    // Push .glite/plan.md Checkpoint Guide rows + Non-goals verbatim (compaction-proof).
    const docFile = join(root, PLAN_DOC);
    if (existsSync(docFile)) {
      const doc = parsePlanDoc(readFileSync(docFile, 'utf8'));
      const docRows = slice.map(p => {
        const r = doc.rows.get(p.id);
        if (!r) return null;
        return `- ${p.id}: ${r.observable}${!isEmptyCell(r.review) ? ` | Review: ${r.review}` : ''}`;
      }).filter(Boolean);
      if (docRows.length) {
        out.push(`glite: from ${PLAN_DOC} (since last checkpoint):`);
        out.push(...docRows);
      }
      if (doc.nonGoals.length) {
        out.push(`glite: non-goals from ${PLAN_DOC} (confirm held):`);
        out.push(...doc.nonGoals.map(g => `- ${g}`));
      }
    }
    const diffRange = baseRev ? `${baseRev}..HEAD` : 'HEAD';
    out.push(
      `glite: checkpoint reached — first run a fresh read-only \`research\` subagent on \`git diff ${diffRange}\` + \`${PLAN_DOC}\` (unbiased audit: 30s data-flow trace, unplanned assumptions/shortcuts, and 2-3 clickable file:line spots carrying 80% of the logic/risk), then pause and give the user a 4-part Checkpoint Brief before starting phase "${st.current.id}":`,
      `  1) What's newly playable + 30-second trace (plain English since last checkpoint, mapped to ${PLAN_DOC}, with entry-point → side-effects flow)`,
      '  2) Try it yourself (1-2 concrete commands or steps the user can run right now)',
      `  3) Fresh-eyes audit & where to look (subagent findings vs ${PLAN_DOC}, non-goals check, and 2-3 clickable file:line pointers to the core logic)`,
      `  4) Next up (phase "${st.current.id}" — pause for "go on" or course corrections)`,
    );
    process.stderr.write(out.join('\n') + '\n');
    return 0;
  }
  process.stderr.write(`glite: [${doneCount}/${total} done] ✓ phase "${id}" proven (${short})\nglite: next → "${st.current.id}"${st.current.goal ? `: ${st.current.goal}` : ''} (files: ${st.current.files.join(', ')}; tests: ${st.current.tests.join(', ') || 'none'}; check: \`${st.current.check}\`)\n`);
  return 0;
}

// pre-push: verify every commit being pushed from scratch (plan integrity,
// phase order, done-phase regressions, and every Glite-Proof trailer).
function prePush(root, stdin) {
  for (const line of stdin.split('\n').filter(Boolean)) {
    const [, localSha, , remoteSha] = line.split(' ');
    if (/^0+$/.test(localSha)) continue;
    const range = /^0+$/.test(remoteSha) ? [localSha, '--not', '--remotes'] : [`${remoteSha}..${localSha}`];
    const shas = git(['rev-list', '--reverse', ...range], { cwd: root }).split('\n').filter(Boolean);
    for (const sha of shas) {
      const short = sha.slice(0, 7);
      const parent = git(['rev-parse', '-q', '--verify', `${sha}^`], { cwd: root, allow: true });
      const base = parent.ok ? baseTree(root, `${sha}^`) : emptyTree(root);
      const tree = baseTree(root, sha);
      const rev = parent.ok ? `${sha}^` : null;
      const rawId = git(['log', '-1', `--format=%(trailers:key=${TRAILER},valueonly,separator=,)`, sha], { cwd: root }).trim();
      const ids = rawId ? rawId.split(',').map(s => s.trim()).filter(Boolean) : [];
      if (ids.length > 1) {
        process.stderr.write(`glite: push refused: ${short} claims multiple proofs (${ids.join(', ')})\n`);
        return 1;
      }
      const id = ids[0] ?? '';
      const v = judge(root, base, tree, { rev, skipProve: !id });
      if (v.ungoverned) continue;
      if (v.steps?.length) process.stderr.write(v.steps.map(s => `glite: ${short} ${s}`).join('\n') + '\n');
      if (!v.ok) {
        const msg = id && !v.reason.includes('protected') && !v.reason.includes('comes first') && !v.reason.includes('is done')
          ? `${short} does not prove phase "${id}": ${v.reason}`
          : `${short} ${v.reason}`;
        process.stderr.write(`glite: push refused: ${msg}\n`);
        return 1;
      }
      if (id && v.phase?.id !== id) {
        process.stderr.write(`glite: push refused: ${short} claims phase "${id}" but ${v.phase ? `proves "${v.phase.id}"` : 'does not prove it'}\n`);
        return 1;
      }
      if (!id && v.phase) {
        process.stderr.write(`glite: push refused: ${short} changes unfinished phase "${v.phase.id}" without a proof; were the hooks skipped?\n`);
        return 1;
      }
    }
    if (shas.length) {
      const fp = git(['rev-parse', '-q', '--verify', `${shas[0]}^`], { cwd: root, allow: true });
      const baseRev = fp.ok ? fp.out : null;
      const cfg = (baseRev && committedGuardrails(root, baseRev)) || committedGuardrails(root, localSha);
      const g = treeGuards(root, cfg, baseRev ? baseTree(root, baseRev) : emptyTree(root), baseTree(root, localSha), 'push');
      for (const w of g.warns ?? []) process.stderr.write(`glite: ${w}\n`);
      if (!g.ok) { process.stderr.write(`glite: push refused: ${g.reason}\n`); return 1; }
      if (g.ran?.length) process.stderr.write(`glite: pass: guardrails ${g.ran.join(', ')}\n`);
    }
  }
  return 0;
}

// ---------- Agent hooks (shared core + agy / claude / codex adapters) ----------

const WRITE_TOOLS = /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/;
const CLAUDE_WRITE_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const BYPASS = [
  [/--no-ver\w*\b/, 'skipping git hooks (--no-verify)'],
  [/\bcommit\b[^|;&\r\n]*\s-[a-zA-Z]*n[a-zA-Z]*(\s|$)/, 'skipping git hooks (commit -n)'],
  [/\bpush\b[^|;&\r\n]*\s(--force\b|--force-with-lease\b|-[a-zA-Z]*f[a-zA-Z]*(\s|$))/, 'force-pushing history'],
  [/core\.hooksPath/, 'changing core.hooksPath'],
  [/\bgit\s+(\S+\s+)*?(-c(\s|\S+=)|--config-env\b)/, 'running git with -c/--config-env overrides'],
  [/\b(GIT_DIR|GIT_INDEX_FILE|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GLITE_PROVING|GLITE_ALLOW_META)=/, 'overriding git or glite environment'],
  [/\bgit\b[^|;&\r\n]*\b(commit-tree|update-ref|update-index|replace|filter-branch|rebase|reset\s+--soft|--amend)\b/, 'rewriting history or committing around the hooks'],
  [/\$env:(GIT_DIR|GIT_INDEX_FILE|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GLITE_PROVING|GLITE_ALLOW_META)\s*=/i, 'overriding git or glite environment'],
  [/\bglite(?:\.mjs)?\s+(apply-plan|uninstall|init)\b/, 'running a human-only glite lifecycle command'],
];
const GIT_COMMIT_CMD = /\bgit\b[^|;&\r\n]*\bcommit\b/;
const GIT_STEP = String.raw`git\s+(add|commit|push|status|log|diff|show)\b[^;|&<>\x60$\r\n]*`;
const GIT_ONLY = new RegExp(`^${GIT_STEP}(?:[ \\t]*&&[ \\t]*${GIT_STEP})*$`);
// A protected folder named with or without its slash (`cd .glite && ...` too).
// Windows paths use \ and ignore case, so both are accepted everywhere.
const PROTECTED_MENTION = /(\.(?:git|glite|agents|claude|codex)(?=[\\/\s'"`;&|),]|$))/i;
// POSIX writers, then PowerShell cmdlets (anywhere: their names are unambiguous),
// then short aliases and cmd.exe verbs (only where a command starts, so that
// `plan.md` or `copy` inside an argument is not mistaken for one), then .NET.
const MUTATING = new RegExp([
  String.raw`>|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\btee\b|\bchmod\b|\bln\b|\btruncate\b|\bperl\s+-[a-z]*i|writeFile|open\(`,
  String.raw`\b(?:Set|Add|Clear)-Content\b|\bOut-File\b|\b(?:Remove|Move|Copy|New|Rename|Set)-Item(?:Property)?\b|\bTee-Object\b|\bSet-Acl\b|\bExpand-Archive\b|-OutFile\b`,
  String.raw`(?:^|[;&|({'"\r\n]|\bcmd(?:\.exe)?\s+\/[ck]|\b(?:powershell|pwsh)(?:\.exe)?(?:\s+-\w+)*|\b(?:ba|z)?sh\s+-\w*c)\s*&?\s*(?:sc|ac|clc|ni|ri|mi|cpi|rni|si|del|erase|rd|rmdir|md|mkdir|move|copy|xcopy|robocopy|ren|rename|mklink|attrib|icacls|takeown|tee)(?=\s|$)`,
  String.raw`\[(?:System\.)?IO\.(?:File|Directory)\]::\s*(?:Write|Append|Create|Delete|Move|Copy|Replace|Open|SetAttributes)`,
].join('|'), 'i');

function stripBenignRedirects(cmd) {
  return cmd
    .replace(/(?:^|[\s;|&(])(?:[0-9]*&?>>?\s*(?:\/dev\/null|NUL)\b|[0-9]*>&[0-9]+\b)/g, ' ')
    .replace(/=>|->|>=/g, ' ');
}

// Redirects into unprotected files are not what the protection is about:
// `node .glite/glite.mjs guard test ... > out.txt` or a heredoc into src/
// next to a glite command must not read as tampering. Redirects into a
// protected path stay, so they still count as mutating.
function stripSafeRedirects(root, cmd) {
  const re = protectedMentionRe(root);
  // After a cd/pushd, a relative target could be inside a protected folder: strip nothing.
  if (/\b(?:cd|pushd)\b/.test(cmd)) return cmd;
  // Only a plain literal path is known to be safe; $VAR, `...`, ~ or globs could name anything.
  return cmd.replace(/(?:[0-9]?|&)>>?\|?\s*(['"]?)([^\s;&|<>'"()]+)\1/g, (m, _q, target) => (re.test(target) || /[$`~*?[\]{}\\]/.test(target) ? m : ' '));
}

function protectedMentionRe(root) {
  const { repoRel } = resolveHooksDir(root);
  if (!repoRel) return PROTECTED_MENTION;
  const esc = repoRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escAny = esc.replace(/\//g, '[\\/]+');
  return new RegExp(`(\\.(?:git|glite|agents|claude|codex)(?=[\\\\/\\s'"\`;&|),]|$)|${escAny}(?:[\\\\/]|$|\\s|['"]))`, 'i');
}

// Extract all file paths touched by a Codex `apply_patch` payload.
export function patchPaths(text) {
  if (typeof text !== 'string') return [];
  return [...text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map(m => m[1]);
}

// Real path of p, or of its nearest existing parent (a file may not exist yet).
function real(p) {
  let head = p, tail = '';
  for (;;) {
    try { return join((IS_WIN ? realpathSync.native : realpathSync)(head), tail); } catch {}
    const up = resolve(head, '..');
    if (up === head) return p;
    tail = join(basename(head), tail);
    head = up;
  }
}

function relPath(root, p, cwd) {
  if (!p || typeof p !== 'string') return null;
  const abs = real(isAbsolute(p) ? p : resolve(cwd || root, p));
  const r = relative(real(root), abs);
  return r.startsWith('..') ? null : r.split('\\').join('/');
}

// What governs this repo right now: committed phases, committed guardrails,
// or neither yet (bootstrap: initialized, the person is still planning).
function governance(root) {
  const st = phases(root);
  const guards = committedGuardrails(root);
  const bootstrap = !st && !guards && isInitialized(root);
  return { st, guards, bootstrap, governed: Boolean(st || guards || bootstrap) };
}

function checkShell(root, cmd, opts = {}) {
  const { st, bootstrap, governed } = governance(root);
  if (!governed) return { decision: 'allow' };
  const s = String(cmd ?? '');
  for (const [re, what] of BYPASS) if (re.test(s)) return { decision: 'deny', reason: `glite: refused, ${what}. Commits go through the git hooks, which prove the phase.` };
  if (bootstrap && GIT_COMMIT_CMD.test(s)) return { decision: 'deny', reason: 'glite: refused, no plan is committed yet. Ask the person to review .glite/plan.json and run `glite apply-plan` (or `git commit`) from their terminal.' };
  if (protectedMentionRe(root).test(s) && MUTATING.test(stripSafeRedirects(root, stripBenignRedirects(s)))) return { decision: 'deny', reason: "glite: refused, this command changes files and names a protected path (.glite/, .agents/, .claude/, .codex/, .git/); the plan, guardrails and hooks are changed only by the person. Running glite itself is fine: run `node .glite/glite.mjs ...` as its own command, and write your files in a separate command." };
  // agy's sandbox keeps the agent out of .git (hooks and .git/glite included).
  // Leaving the sandbox is allowed only for plain git bookkeeping/push.
  if (opts.bypassSandbox && !GIT_ONLY.test(s.trim())) return { decision: 'deny', reason: 'glite: refused, only plain `git add/commit/push/status/log/diff/show` may run outside the sandbox.' };
  return { decision: 'allow' };
}

function checkWritePaths(root, paths, cwd) {
  const { st, bootstrap, governed } = governance(root);
  if (!governed) return { decision: 'allow' };
  for (const p of paths) {
    const rel = relPath(root, p, cwd);
    if (rel === null) continue;
    if (bootstrap && matches(BOOTSTRAP_WRITABLE, rel)) continue;
    if (!bootstrap && matches(GOVERNED_DRAFT_WRITABLE, rel)) continue;
    if (matches(protectedAllGlobs(root), rel)) return { decision: 'deny', reason: `glite: refused, ${rel} is the plan, a hook or glite's records; only the person changes those.` };
    if (st) {
      const g = governs(st, rel);
      if (g?.kind === 'future') return { decision: 'deny', reason: `glite: refused, ${rel} belongs to phase "${g.phase.id}", but phase "${st.current.id}" comes first. Finish and commit it.` };
    }
  }
  return { decision: 'allow' };
}

// Files a shell command visibly writes: redirects (> >> &>) and tee targets.
// Best effort; anything else (cp, sed -i, a script) is caught at commit.
export function shellWritePaths(cmd) {
  const s = String(cmd ?? '').replace(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?^\s*\2\s*$/gm, ' ');
  const out = new Set();
  for (const m of s.matchAll(/(?:^|[^<>&0-9])(?:[0-9]?|&)>>?\|?\s*(?!&)(['"]?)([^\s;&|<>'"()]+)\1/g)) out.add(m[2]);
  for (const m of s.matchAll(/\btee\s+((?:-[a-z]+\s+)*)([^\s;&|<>]+(?:\s+[^\s;&|<>-][^\s;&|<>]*)*)/g)) for (const f of m[2].split(/\s+/)) out.add(f.replace(/^['"]|['"]$/g, ''));
  // PowerShell writers: the -Path/-FilePath/-LiteralPath value, else the first bare argument.
  for (const m of s.matchAll(/(?:\b(?:Set-Content|Add-Content|Out-File|Tee-Object|New-Item)|(?:^|[|;&({]|\b(?:powershell|pwsh)(?:\.exe)?(?:\s+-\w+)*)\s*(?:sc|ac|ni))(?=\s)([^;|&\r\n]*)/gim)) {
    const toks = [...m[1].matchAll(/(['"])(.*?)\1|(\S+)/g)].map(t => ({ v: t[2] ?? t[3], flag: !t[1] && t[3].startsWith('-') }));
    let target = null;
    for (let i = 0; i < toks.length && !target; i++) {
      if (toks[i].flag && /^-(?:Path|FilePath|LiteralPath)$/i.test(toks[i].v)) target = toks[i + 1]?.v ?? null;
    }
    if (!target) {
      for (let i = 0; i < toks.length; i++) {
        if (toks[i].flag) { if (!/^-(?:Force|Append|NoNewline|NoClobber|Confirm|WhatIf|PassThru)$/i.test(toks[i].v)) i++; continue; }
        target = toks[i].v; break;
      }
    }
    if (target) out.add(target);
  }
  return [...out].filter(f => f && !/^\/dev\//.test(f) && !/^(?:NUL|\$null)$/i.test(f)).map(f => f.replace(/\\/g, '/'));
}

// Split a shell command on ; && || and newlines, outside quotes.
function shellSegments(cmd) {
  const segs = [];
  let cur = '', q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { cur += c; if (c === q && cmd[i - 1] !== '\\') q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === ';' || c === '\n' || ((c === '&' || c === '|') && cmd[i + 1] === c)) {
      segs.push(cur); cur = '';
      if (c !== ';' && c !== '\n') i++;
      continue;
    }
    cur += c;
  }
  segs.push(cur);
  return segs;
}

// What a shell command writes, file by file, with the content when it is
// visible in the command: heredocs (cat/tee > f <<EOF) and echo/printf
// redirects. Other targets (> from a program, tee) come with content null.
export function shellWrites(cmd) {
  const text = String(cmd ?? '');
  const writes = [];
  const targetIn = line => {
    const r = line.match(/(?:^|[^<>&0-9])(?:[0-9]?|&)>>?\|?\s*(['"]?)([^\s;&|<>'"()]+)\1/);
    if (r) return r[2];
    const t = line.match(/\btee\s+(?:-[a-z]+\s+)*([^\s;&|<>]+)/);
    return t ? t[1].replace(/^['"]|['"]$/g, '') : null;
  };
  const rest = text.replace(/([^\n]*?)<<-?\s*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n[ \t]*\3[ \t]*(?=\n|$)/g, (m, head, _q, _tag, tail, body) => {
    const target = targetIn(`${head} ${tail}`);
    if (target) writes.push({ path: target, content: body });
    return `${head.replace(/>>?\|?\s*\S+/g, ' ')} ${tail.replace(/>>?\|?\s*\S+/g, ' ')}`;
  });
  for (const seg of shellSegments(rest)) {
    const e = seg.match(/^\s*(?:echo|printf)\s+([\s\S]*?)\s*(?:[0-9]?|&)>>?\s*(['"]?)([^\s;&|<>'"()]+)\2\s*$/);
    if (e) { writes.push({ path: e[3], content: e[1] }); continue; }
    for (const f of shellWritePaths(seg)) writes.push({ path: f, content: null });
  }
  return writes.filter(w => w.path && !/^\/dev\//.test(w.path) && w.path !== 'NUL');
}

// What a file tool writes, file by file. Edits carry the new text only.
function toolWrites(t) {
  const i = t.input ?? {};
  if (t.toolName === 'apply_patch') {
    const out = [];
    const patch = String(i.command ?? i.input ?? i.patch ?? '');
    for (const part of patch.split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m)) {
      const h = part.match(/^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/m);
      if (!h) continue;
      const moved = part.match(/^\*\*\* Move to: (.+?)\s*$/m);
      const added = part.split('\n').filter(l => l.startsWith('+')).map(l => l.slice(1)).join('\n');
      out.push({ path: moved ? moved[1] : h[1], content: added });
    }
    return out;
  }
  const content = i.content ?? i.Content ?? i.new_string ?? i.CodeContent ?? i.ReplacementContent
    ?? (Array.isArray(i.edits) ? i.edits.map(e => e.new_string ?? '').join('\n') : null)
    ?? (Array.isArray(i.ReplacementChunks) ? i.ReplacementChunks.map(c => c.ReplacementContent ?? '').join('\n') : null);
  return (t.paths ?? []).map(p => ({ path: p, content: typeof content === 'string' ? content : null }));
}

// After glite's own rules allow a tool call, the project's guardrails get a
// say. Every client's call is turned into the same event first.
function toolGuards(root, client, t) {
  const cfg = committedGuardrails(root);
  if (!cfg) return { decision: 'allow' };
  const writes = (t.tool === 'shell' ? shellWrites(t.command) : toolWrites(t))
    .map(w => ({ ...w, path: relPath(root, w.path, t.cwd) })).filter(w => w.path !== null);
  const paths = [...new Set(writes.map(w => w.path))];
  const ev = { glite: 1, event: 'tool', client, tool: t.tool, toolName: t.toolName, paths, writes, command: t.command ?? null, input: t.input ?? null, phase: phases(root)?.current?.id ?? null };
  const r = runGuards(cfg, ev, root);
  return r.ok ? { decision: 'allow' } : { decision: 'deny', reason: `glite: refused by a project guardrail: ${r.reason}. Fix the work to follow the rule; if the rule looks wrong, ask the person instead of working around it.` };
}

// Shared by the adapters: glite's checks, then the project's guardrails.
function checkTool(root, client, t) {
  const own = t.tool === 'shell' ? checkShell(root, t.command ?? '', { bypassSandbox: t.bypassSandbox }) : checkWritePaths(root, t.paths ?? [], t.cwd);
  return own.decision === 'deny' ? own : toolGuards(root, client, t);
}

export function agyPreToolUse(root, ev) {
  const name = ev.toolCall?.name ?? '';
  const args = ev.toolCall?.args ?? {};
  if (name === 'run_command') return checkTool(root, 'agy', { tool: 'shell', toolName: name, command: args.CommandLine ?? args.command ?? '', bypassSandbox: Boolean(args.BypassSandbox), input: args, cwd: ev.cwd });
  if (WRITE_TOOLS.test(name)) return checkTool(root, 'agy', { tool: 'write', toolName: name, paths: [args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.path], input: args, cwd: ev.cwd });
  return { decision: 'allow' };
}

export function report(root) {
  const st = phases(root);
  if (!st) {
    if (existsSync(join(root, PLAN))) return `glite report: uncommitted plan draft at ${PLAN} — review and run \`glite apply-plan\` to activate.`;
    if (existsSync(join(root, DRAFT_PLAN))) return `glite report: uncommitted plan draft at ${DRAFT_PLAN} — review and run \`glite apply-plan\` to activate.`;
    if (isInitialized(root)) return 'glite report: initialized, no plan yet — run `/glite-plan` or create `.glite/plan.json`, then run `glite apply-plan`.';
    return 'no .glite/plan.json here';
  }
  const total = st.all.length;
  const doneCount = st.all.filter(p => st.done.has(p.id)).length;
  const lines = [
    `glite report: ${doneCount}/${total} phases done${st.current ? ` — current: ${st.current.id}` : ' — all done'}`,
    '',
    '| Status | Phase | Proof commit | Goal |',
    '|---|---|---|---|',
  ];
  for (const p of st.all) {
    const isDone = st.done.has(p.id);
    const isCurrent = st.current && p.id === st.current.id;
    const status = isDone ? 'done' : isCurrent ? 'CURRENT' : 'later';
    const tag = p.checkpoint && !isDone ? `${status} (checkpoint)` : status;
    let commitCell = '—';
    if (isDone) {
      const sha = proofCommit(root, 'HEAD', p.id);
      if (sha) {
        const subj = git(['log', '-1', '--format=%s', sha], { cwd: root, allow: true }).out.replace(/\|/g, '\\|');
        commitCell = `\`${sha.slice(0, 7)}\` ${subj}`;
      }
    }
    const goal = (p.goal || '').replace(/\|/g, '\\|');
    lines.push(`| ${tag} | \`${p.id}\` | ${commitCell} | ${goal} |`);
  }
  // Use --no-optional-locks so `report` is 100% read-only inside agy's sandbox
  // (never writes index.lock or loose objects under .git/).
  const statusOut = git(['--no-optional-locks', 'status', '--porcelain', '-uall'], { cwd: root, raw: true });
  const dirty = statusOut.split('\n').filter(Boolean).map(l => l.slice(3));
  lines.push('');
  lines.push(dirty.length ? `Working tree: ${dirty.length} changed file(s): ${dirty.join(', ')}` : 'Working tree: clean');
  if (existsSync(join(root, DRAFT_PLAN))) {
    lines.push(`Pending plan draft: ${DRAFT_PLAN} (run \`glite apply-plan\` to approve and commit)`);
  }
  if (st.current) {
    lines.push(`Next check: \`${st.current.check}\` (files: ${st.current.files.join(', ')}; tests: ${st.current.tests.join(', ') || 'none'})`);
  }
  return lines.join('\n');
}

// The project's committed rules, as the agent should hear them. Prompt-level
// rules are delivered here (that is what holds them); rules that run are
// listed so a refusal is no surprise.
export function guardrailsNote(root) {
  const cfg = committedGuardrails(root);
  if (!cfg?.guardrails?.length) return '';
  const said = cfg.guardrails.filter(g => g.level === 'prompt');
  const run = cfg.guardrails.filter(g => RUN_LEVELS.has(g.level));
  const lines = ['', `Project guardrails (${GUARDRAILS}, set by the person):`];
  for (const g of said) lines.push(`- ${g.strength === 'must' ? 'MUST' : 'should'}: ${g.rule}${g.adr ? ` (ADR ${g.adr})` : ''}`);
  if (run.length) lines.push(`- Enforced by checks that run on ${[...new Set(run.flatMap(g => g.on ?? []))].join('/')}: ${run.map(g => `${g.id} (${g.rule})`).join('; ')}.`);
  lines.push('A refusal from a guardrail is a project rule: fix the work to follow it, or ask the person if it seems wrong. Never work around it.');
  if (run.length) lines.push(`To check a guard yourself, run \`node .glite/glite.mjs guard test <id> --path <file> --content '<text>'\` (or \`--command '<cmd>'\`). Running a guard script directly fails: it expects the event glite sends on stdin.`);
  return lines.join('\n');
}

export function routine(root, opts = {}) {
  const client = opts.client ?? 'agy';
  const st = phases(root);
  const note = guardrailsNote(root);
  if (!st && note) return `glite governs this repository with project guardrails and no phase plan.${note}`;
  if (!st) {
    if (!isInitialized(root)) return null;
    if (existsSync(join(root, PLAN)) || existsSync(join(root, DRAFT_PLAN))) {
      return `glite is initialized here, and an uncommitted plan draft exists (${existsSync(join(root, PLAN)) ? PLAN : DRAFT_PLAN}). It is not active yet — finish editing \`${PLAN}\` / \`${PLAN_DOC}\`, validate with \`node .glite/glite.mjs validate\`, and ask the user to approve and commit it with \`glite apply-plan\`. Do not commit the plan yourself or start implementing phases until it is committed.`;
    }
    return `glite is initialized here with no committed plan yet. Run \`/glite-plan\` (or follow the \`glite-plan\` skill) to interview the user and write \`${PLAN}\` + \`${PLAN_DOC}\`, validate with \`node .glite/glite.mjs validate\`, and ask the user to approve and commit it with \`glite apply-plan\`. Do not commit the plan yourself.`;
  }
  const list = st.all.map(p => `- ${st.done.has(p.id) ? '[done]' : p === st.current ? '[CURRENT]' : '[later]'}${p.checkpoint ? ' [checkpoint]' : ''} ${p.id}${p.goal ? `: ${p.goal}` : ''} (files ${p.files.join(', ')}; tests ${p.tests.join(', ') || 'none'}; check \`${p.check}\`)`).join('\n');
  if (!st.current) return `glite: every phase is done.\n${list}${client === 'agy' ? '\nIf you are tracking phases with `update_steps`, mark all phases done.' : ''}${note}`;
  // Stop nags repeat on every stop: the session already has the phase list and
  // guardrails from SessionStart, so name only the current phase and the routine.
  if (opts.brief) {
    const p = st.current;
    return `Current phase: "${p.id}"${p.goal ? ` (${p.goal})` : ''}: files ${p.files.join(', ')}; tests ${p.tests.join(', ') || 'none'}; check \`${p.check}\`. Routine: test that fails, code until \`${p.check}\` passes, then \`git add -A && git commit -m "${p.id}: <what>"\`. \`node .glite/glite.mjs status\` shows the whole plan and guardrails.`;
  }
  const cpNote = st.current.checkpoint ? ` Phase "${st.current.id}" is a checkpoint: once committed, summarize progress and stop for user review.` : '';
  const docNote = existsSync(join(root, PLAN_DOC)) ? ` Read \`${PLAN_DOC}\` before editing — it holds the locked decisions, non-goals, and design specs.` : '';
  const trackNote = client === 'agy' ? ' Mirror the phases above in `update_steps` (done / in_progress / pending) and update it as each phase is committed so the user sees live progress.' : '';
  return `glite governs this repository. Phases run in order; only the current one may be worked on.\n${list}\n\nCurrent phase: "${st.current.id}".${cpNote}${docNote}${trackNote} Routine: 1) write a test for it (in its tests) that fails now; 2) run \`${st.current.check}\` and see it fail; 3) write the code (in its files) until it passes; 4) commit with plain \`git add -A && git commit -m "<phase>: <what>"\`. The commit hook proves the phase: the check must pass with your change and fail with the code put back. If a commit is refused, read why and fix the work; never bypass hooks or edit .glite/, .agents/, .claude/, .codex/ or .git/.${note}`;
}

export function checkStop(root, sessionKey = 'none', client = 'agy', opts = {}) {
  const st = phases(root);
  if (!st || !st.current) return { decision: 'stop' };
  const base = baseTree(root);
  const tree = workTree(root);
  const headSha = git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root, allow: true }).out;
  const dirtyFiles = changed(root, base, tree);
  // Pause cleanly when the agent wrote a Day-2 plan draft under .glite/draft/:
  // it is waiting for the person to apply it, even with phase work in progress.
  const draftFiles = dirtyFiles.filter(f => f.startsWith(`${DRAFT_DIR}/`));
  if (draftFiles.length) {
    const other = dirtyFiles.length - draftFiles.length;
    return { decision: 'stop', reason: `glite: plan draft ready in ${DRAFT_DIR}/ — review and run \`glite apply-plan\` from your terminal (or remove ${DRAFT_DIR}/ to resume phase "${st.current.id}")${other ? `; ${other} other changed file${other === 1 ? '' : 's'} stay uncommitted` : ''}` };
  }
  // Pause at a checkpoint phase when just committed and working tree is clean.
  // sticky (Claude Code, Codex): the pause holds across stops until the user
  // replies (releaseCheckpoint), so waiting on background work does not use it up.
  // Otherwise (agy, which skips Stop while not fullyIdle): the first stop uses it.
  const cpFile = join(stateDir(root), 'checkpoint.json');
  if (existsSync(cpFile)) {
    let cp = null;
    try { cp = JSON.parse(readFileSync(cpFile, 'utf8')); } catch {}
    if (cp && cp.sha === headSha && !dirtyFiles.length && !cp.released) {
      if (!opts.sticky) rmSync(cpFile, { force: true });
      return { decision: 'stop', reason: `glite: checkpoint reached after phase "${cp.phase}" (${headSha.slice(0, 7)}); pausing for review before phase "${st.current.id}"\n\n${report(root)}` };
    }
    if (!cp || cp.sha !== headSha || cp.released) rmSync(cpFile, { force: true });
  }
  // Cap stops that make no progress (and total stops on a single phase).
  // Progress is judged by the work itself: HEAD, working tree, and phase count.
  const f = join(stateDir(root), 'stops.json');
  let n = {};
  try { n = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  const key = sessionKey ?? 'none';
  const sig = `${headSha}:${tree}`;
  const prev = n[key] ?? {};
  const count = prev.sig === sig ? (prev.count ?? 0) + 1 : 1;
  const total = prev.doneCount === st.done.size ? (prev.total ?? 0) + 1 : 1;
  n[key] = { sig, count, doneCount: st.done.size, total }; writeFileSync(f, JSON.stringify(n));
  if (count > STOP_CAP) return { decision: 'stop', reason: `glite: stopping after ${STOP_CAP} continuations without progress; phase "${st.current.id}" is still not proven\n\n${report(root)}` };
  if (total > STOP_TOTAL_CAP) return { decision: 'stop', reason: `glite: stopping after ${STOP_TOTAL_CAP} continuations without completing phase "${st.current.id}"\n\n${report(root)}` };
  const go = reason => ({ decision: 'continue', reason: `glite: not done. ${reason}\n\n${routine(root, { client, brief: true })}` });
  if (!dirtyFiles.length) return go(`Phase "${st.current.id}" has no commit proving it yet, and nothing is in progress. Start it.`);
  const v = judge(root, base, tree);
  if (!v.ok) return go(`${v.reason}.\n${(v.steps ?? []).join('\n')}`);
  if (v.phase) return go(`Your change proves phase "${v.phase.id}" but is not committed. Commit it: git add -A && git commit -m "${v.phase.id}: ..."`);
  return go('You have uncommitted changes. Commit them, then carry on with the current phase.');
}

// Prompts the harness writes on its own (background task or subagent reports,
// messages from other sessions, scheduled wakeups) arrive as UserPromptSubmit
// wrapped in a leading tag, and Codex turns a Stop block into a prompt that
// starts with "glite:". Neither is the user answering a checkpoint.
export function isAutomatedPrompt(prompt) {
  const p = String(prompt ?? '').trimStart();
  return /^<[a-z][\w-]*[\s>]/i.test(p) || p.startsWith('glite:');
}

// The user replied: the checkpoint pause is over, so the next stop enforces
// the current phase again.
export function releaseCheckpoint(root, prompt) {
  if (isAutomatedPrompt(prompt)) return;
  const cpFile = join(stateDir(root), 'checkpoint.json');
  if (!existsSync(cpFile)) return;
  let cp = null;
  try { cp = JSON.parse(readFileSync(cpFile, 'utf8')); } catch {}
  if (!cp) { rmSync(cpFile, { force: true }); return; }
  if (!cp.released) writeFileSync(cpFile, JSON.stringify({ ...cp, released: true }));
}

export function agyStop(root, ev) {
  if (ev.rootConversationId && ev.conversationId && ev.conversationId !== ev.rootConversationId) {
    return { decision: 'stop' };
  }
  // Yield cleanly without consuming checkpoint.json or STOP_CAP while waiting
  // for a background task or subagent to finish.
  if (ev.fullyIdle === false) return { decision: 'stop' };
  return checkStop(root, ev.conversationId ?? 'none', 'agy');
}

export function agy(root, ev) {
  const isSubagent = Boolean(ev.rootConversationId && ev.conversationId && ev.conversationId !== ev.rootConversationId);
  switch (ev.hookEventName) {
    case 'PreToolUse': return agyPreToolUse(root, ev);
    case 'Stop': return agyStop(root, ev);
    case 'SessionStart':
      if (isSubagent) return {};
      // Clear any checkpoint marker left by an earlier session or manual commit.
      rmSync(join(stateDir(root), 'checkpoint.json'), { force: true });
      // fall through to inject initial routine
    case 'PreInvocation': {
      if (isSubagent) return {};
      const text = routine(root, { client: 'agy' });
      if (!text) return {};
      // Inject only when it changes: injected steps stay in history.
      const f = join(stateDir(root), 'injected.json');
      let seen = {};
      try { seen = JSON.parse(readFileSync(f, 'utf8')); } catch {}
      const key = ev.conversationId ?? 'none';
      if (seen[key] === text) return {};
      seen[key] = text; writeFileSync(f, JSON.stringify(seen));
      return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
    }
    case 'PostInvocation': return { injectSteps: [], terminationBehavior: '' };
    default: return {};
  }
}

export function claude(root, ev) {
  const eventName = ev.hook_event_name ?? '';
  if (eventName === 'PreToolUse') {
    const name = ev.tool_name ?? '';
    const input = ev.tool_input ?? {};
    let res = { decision: 'allow' };
    if (name === 'Bash') res = checkTool(root, 'claude', { tool: 'shell', toolName: name, command: input.command ?? '', input, cwd: ev.cwd });
    else if (CLAUDE_WRITE_TOOLS.test(name)) res = checkTool(root, 'claude', { tool: 'write', toolName: name, paths: [input.file_path ?? input.notebook_path ?? input.path], input, cwd: ev.cwd });
    if (res.decision === 'deny') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: res.reason } };
    }
    return null;
  }
  if (eventName === 'SessionStart') {
    if (ev.agent_id) return null;
    if (!ev.source || ev.source === 'startup') rmSync(join(stateDir(root), 'checkpoint.json'), { force: true });
    const text = routine(root, { client: 'claude' });
    return text ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } } : null;
  }
  if (eventName === 'UserPromptSubmit') {
    if (!ev.agent_id) releaseCheckpoint(root, ev.prompt);
    return null;
  }
  if (eventName === 'Stop') {
    if (ev.agent_id) return null;
    const res = checkStop(root, ev.session_id ?? 'claude', 'claude', { sticky: true });
    if (res.decision === 'continue') return { decision: 'block', reason: res.reason };
    return null;
  }
  return null;
}

export function codex(root, ev) {
  const eventName = ev.hook_event_name ?? '';
  if (eventName === 'PreToolUse') {
    const name = ev.tool_name ?? '';
    const input = ev.tool_input ?? {};
    let res = { decision: 'allow' };
    if (name === 'Bash' || name === 'shell' || name === 'exec_command') {
      const cmd = Array.isArray(input.command) ? input.command.join(' ') : (input.command ?? input.cmd ?? '');
      res = checkTool(root, 'codex', { tool: 'shell', toolName: name, command: cmd, input, cwd: ev.cwd });
    } else if (name === 'apply_patch') {
      const text = input.command ?? input.input ?? input.patch ?? '';
      res = checkTool(root, 'codex', { tool: 'write', toolName: name, paths: patchPaths(text), input, cwd: ev.cwd });
    } else if (CLAUDE_WRITE_TOOLS.test(name) || WRITE_TOOLS.test(name)) {
      res = checkTool(root, 'codex', { tool: 'write', toolName: name, paths: [input.file_path ?? input.path ?? input.Path], input, cwd: ev.cwd });
    }
    if (res.decision === 'deny') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: res.reason } };
    }
    return null;
  }
  if (eventName === 'SessionStart') {
    if (ev.agent_id || ev.is_subagent) return null;
    rmSync(join(stateDir(root), 'checkpoint.json'), { force: true });
    const text = routine(root, { client: 'codex' });
    return text ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } } : null;
  }
  if (eventName === 'UserPromptSubmit') {
    if (!ev.agent_id && !ev.is_subagent) releaseCheckpoint(root, ev.prompt);
    return null;
  }
  if (eventName === 'Stop') {
    if (ev.agent_id || ev.is_subagent) return null;
    const res = checkStop(root, ev.session_id ?? ev.thread_id ?? 'codex', 'codex', { sticky: true });
    if (res.decision === 'continue') return { decision: 'block', reason: res.reason };
    return null;
  }
  return null;
}

// ---------- init and status ----------

const SKILL = `---
name: glite
description: Work a glite-governed repository (it has .glite/plan.json) phase by phase, each proven by a failing-then-passing test and committed.
---

# glite

This repository's work is a list of phases in \`.glite/plan.json\`. They run in order.

1. \`node .glite/glite.mjs status\` shows the current phase, its files, its tests and its check. If \`.glite/plan.md\` exists, read it first for locked decisions, non-goals, and design specs.
2. Mirror the phases in \`update_steps\` (\`done\` / \`in_progress\` / \`pending\`) so the user sees a live plan checklist in \`agy\`, updating it after each committed phase.
3. Write a test for the current phase in its tests. It must fail without your code.
4. Write the code, in the phase's files only, until the check passes.
5. Commit: \`git add -A && git commit -m "<phase>: <what>"\`. The commit hook proves the phase:
   the check passes with the change, and fails with the code put back.
6. Repeat for the next phase until every phase is done.

## Checkpoint Brief (required when a \`"checkpoint": true\` phase commits)
Before writing the brief, invoke a **fresh read-only subagent** (\`research\` in \`agy\`, read-only \`Agent\` in Claude Code, or a read-only subagent in Codex — fresh eyes, not the builder) on the exact \`git diff <prev-checkpoint>..HEAD\` range printed by \`post-commit\` plus \`.glite/plan.md\`. Ask it for: (a) a 30-second data-flow trace, (b) any unplanned assumptions, shortcuts, new deps, or sharp edges, and (c) the 2–3 exact \`file:line\` spots carrying 80% of the logic/risk.

Then pause and present this 4-part Checkpoint Brief before starting the next phase:
1. **What's newly playable + 30-second trace** — plain English since the last checkpoint, mapped to \`.glite/plan.md\`, with the entry-point → side-effects flow (not a raw file dump).
2. **Try it yourself** — 1–2 concrete commands or steps the user can run right now.
3. **Fresh-eyes audit & where to look** — the \`research\` subagent's unplanned choices/shortcuts/drift check vs \`.glite/plan.md\`, confirmation that non-goals held, and **2–3 clickable \`file:line\` links** to the core logic worth reading directly.
4. **Next up** — the next \`phase.id\`, then pause for \`"go on"\` or course corrections.

If a commit or a tool call is refused, read the reason and fix the work. A refusal that names a
project guardrail (\`.glite/guardrails.json\`, with its ADR in \`.glite/adr/\`) is a rule the person set:
follow it, or ask them if it looks wrong. Never skip hooks (\`--no-verify\`), and never edit
\`.glite/\`, \`.agents/\` or \`.git/\`.
`;

const STATUS_SKILL = `---
name: glite-status
description: Show a read-only report of all glite phases, proof commits, current phase, and working tree status.
---

# glite-status

Show the user where this repository is in its \`.glite/plan.json\` phases.

1. Run \`node .glite/glite.mjs report\` (read-only; do not modify files or commit anything).
2. Present the phase report table clearly to the user.
3. Mirror the phases in \`update_steps\` (\`done\` / \`in_progress\` / \`pending\`) so the live checklist matches.
`;

const REVIEW_SKILL = `---
name: glite-review
description: Give the user a fast, unbiased walkthrough of what changed across glite phases (combining deterministic \`glite digest\` git facts with a fresh read-only \`research\` subagent audit). Use whenever the user runs /glite-review or asks to understand, review, or catch up on what was built.
---

# glite-review

Help the user understand what changed and why in ~2 minutes — **read-only**, never edit files or commit anything.

## 1. Extract deterministic git facts
Run \`node .glite/glite.mjs digest\` (or \`node .glite/glite.mjs digest --last\` if the user only asked about the latest slice, or \`--phase <id>\` / \`--since <rev>\`). This gives zero-hallucination facts from git: exposed exports/routes, test names, dependency/config touches, and any retroactive edits to earlier done phases.

## 2. Run a fresh-eyes read-only subagent
Invoke a read-only subagent (\`research\` in \`agy\`, read-only \`Agent\` in Claude Code, or a read-only subagent in Codex — fresh context, no sunk-cost bias from writing the code) with:
- The diff range(s) from \`glite digest\` (or \`git diff\`)
- \`.glite/plan.md\` (if present) for locked decisions and non-goals
Ask the subagent to inspect the actual diff and return ONLY:
1. **30-second trace:** how data flows from entry point → side effects (≤5 crisp bullets).
2. **Unplanned choices & sharp edges:** assumptions not in \`plan.md\`, shortcuts, error-handling gaps, new abstractions/deps, or subtle risks.
3. **Read these 2–3 spots:** exact \`file:line\` ranges for the 30–50 lines carrying 80% of the logic or risk.

## 3. Present the Comprehension Brief
Synthesize both layers concisely for the user:
1. **How it works (30-second trace)** — plain English entry-point → side-effects flow.
2. **Surface area & ripples** — exposed exports/routes, deps/config changes, test coverage, and any retroactive edits to earlier phases (straight from \`glite digest\`).
3. **Fresh-eyes findings** — unplanned assumptions, shortcuts, drift vs \`.glite/plan.md\`, and confirmation of non-goals.
4. **Read these 2–3 spots** — clickable \`file://\` links with line ranges so the user knows the exact few lines worth reading directly, plus 1–2 commands to try it themselves.
`;

const PLAN_ONTOLOGY = `# Planning ontology (bundled by glite init)
primitives:
  intent:   objective + constraints + success criteria + non-goals + mode
  action:   preconditions + expected effect + verification
  scope:    context a claim, constraint, or phase holds in
dependency:
  requires: hard; phase B cannot work without phase A
  uses:     soft; replaceable
epistemics:
  basis:    [observed, reported, inferred, assumed]
  status:   [unverified, verified, disputed, refuted]
  modality: [actual, desired, hypothetical]
  rules:
    - inspect the repo first (basis: observed) before asking the user
    - only ask about basis: assumed decisions with real materiality
    - every phase check turns modality: desired into actual/verified
concepts:
  surface_area: boundary where a system is used or extended (CLI, hook, skill, UI, file contract)
  signal:       information that changes a decision (not more information)
  materiality:  big enough to change a conclusion, phase boundary, or check
  worth:        gain justifies the lift (effort, tokens, complexity, upkeep)
write_policy:
  free:    read-only inspection and plan validation
  confirm: plans, definitions, and protected metadata require user confirmation
decision:   # an ADR in .glite/adr/NNNN-slug.md; same fields as gmod's docs/adr
  fields:   id, title, status (proposed|accepted|superseded|deprecated), scope (globs), supersedes, date
  sections: Context, Decision, Rules ("- must: ..." / "- should: ...")
guardrail:  # an entry in .glite/guardrails.json
  rule:     what must or should hold
  strength: must | should
  level:    prompt | skill | check | hook | sandbox   # weakest -> strongest
  lives_in: where a prompt/skill/sandbox rule is held (CLAUDE.md, a skill, sandbox config)
  detects:  how a break would show up, or none
  run:      for check/hook only, the command glite runs (keep it in .glite/guards/)
  rules:
    - pick the strongest level that is cheap; don't ask a model not to do what a hook can block
    - a must rule held only by a prompt or skill is a gap; record it as one, don't hide it
    - defining a rule does not force wiring it; its level is what is honest
`;

const PLAN_SKILL = `---
name: glite-plan
description: Interactively design and validate a paired .glite/plan.json + .glite/plan.md phase plan using an epistemic interview (bundled planning ontology + vertical slicing). Use whenever the user asks to plan a feature, create or update .glite/plan.json, break work into glite phases, grill requirements before coding, or runs /glite-plan.
---

# glite-plan

Turn a rough goal into two paired artifacts — **never write production code** during this skill:
- **\`.glite/plan.json\`**: thin machine rails only (\`id\`, concise \`goal\`, \`files\`, \`tests\`, \`check\`, optional \`checkpoint\`).
- **\`.glite/plan.md\`**: human design spec + interview record (required for any 3+ phase plan; automatically protected under \`.glite/**\`).

**Single source of truth:** never duplicate \`files\` globs or \`check\` commands in \`plan.md\`. Reference phases only by \`phase.id\`.

## Where to write
- **Initial plan (no plan committed in \`HEAD\` yet):** write directly to \`.glite/plan.json\` and \`.glite/plan.md\`.
- **Updating an already-committed plan:** write proposed updates to \`.glite/draft/plan.json\` and \`.glite/draft/plan.md\` (the committed plan stays locked until the user applies the draft).

## 1. Silent recon (\`basis: observed\`)
Inspect the repo first (structure, language, test runner, existing \`.glite/plan.json\` and \`.glite/plan.md\`). Follow the bundled ontology in [references/ontology.yaml](./references/ontology.yaml) (\`intent\`, \`action\`, \`epistemics\`, \`write_policy\`, \`surface area\`, \`signal\`, \`materiality\`, \`worth\`). Never ask the user anything the repo already answers.

## 2. Proportional epistemic interview (\`intent\`)
Close the 5 \`intent\` slots before slicing phases:
- **objective**: what changes and why
- **constraints**: stack, boundaries, compatibility, cost/time limits
- **success criteria**: concrete observable behavior (push back on vague goals like "fast" or "clean")
- **non-goals**: what is explicitly out of scope
- **mode**: \`build\` (pause at checkpoints for review) vs \`unattended\` (omit checkpoints so \`glite\`'s \`Stop\` hook runs phase-to-phase automatically; \`/goal\` is optional)

**Questioning rules:**
- Only ask about \`basis: assumed\` choices with real **materiality** (decisions that change phase boundaries, \`surface area\`, files, or checks). Skip low-signal trivia.
- Scale depth to ambiguity: 0–1 rounds for small clear tasks, 2–3 tight rounds for larger or ambiguous work.
- Ask 1–3 focused questions per round (prefer \`ask_question\` when available) and **always lead with a \`(Recommended)\` default** so the user can accept or veto fast.

## 3. Vertical phase slicing (\`action\` + \`dependency.requires\`)
Slice into ordered, thin vertical phases mapped to \`action\` (\`preconditions\` → phase order by hard \`requires\`; \`expected effect\` → concise \`goal\` + \`files\`; \`verification\` → \`tests\` + \`check\`):
- Every \`check\` must turn \`modality: desired\` into \`actual\`/\`verified\` AND **fail when \`files\` are reverted while \`tests\` are kept**. For brand-new files, specify behavioral assertions (not just an import check).
- On 4+ phase plans in \`build\` mode, add \`"checkpoint": true\` at major surface-area boundaries so \`glite\` pauses with a full report for review. Omit checkpoints in unattended mode.

## 4. Transcribe \`.glite/plan.md\` (5 fixed sections)
Never leave interview decisions stranded in chat. Write \`.glite/plan.md\` (or \`.glite/draft/plan.md\` when updating a governed repo) with these 5 concise sections:
1. **Worth & Objective** — 1–2 lines on what changes and why the lift is worth it.
2. **Decisions & Epistemics** — every interview answer logged as \`basis: confirmed\`, plus remaining \`basis: inferred\`/\`assumed\` choices marked explicitly so the user can veto them.
3. **Non-goals & Constraints** — explicit out-of-scope boundaries so fresh implementing agents don't drift.
4. **Design Substance** — concrete domain specs a human needs to judge before coding (schemas, maps/diagrams, state machines, API contracts).
5. **Checkpoint Guide** — table of every \`phase.id\` → what is observable/playable when it lands and what to verify at each checkpoint.

## 5. Validate and confirm (\`write_policy: confirm\`)
1. Validate both artifacts together via \`node .glite/glite.mjs validate\` (or \`node .glite/glite.mjs validate .glite/draft/plan.json\` for an update) and fix all errors/warnings — every \`phase.id\` in \`plan.json\` must appear in \`plan.md\`.
2. Show the user the \`Worth & Objective\` summary, any remaining \`basis: assumed\` items, the paired plan artifacts, and tell them to run \`glite apply-plan\` from their terminal to approve and commit it.
3. Wait for explicit confirmation. Never run \`glite apply-plan\`, commit the plan yourself, or start implementing phases until the user approves and commits the plan.

## 6. Standing rules (optional)
If the interview surfaced decisions that must hold beyond this plan (a boundary, a library, a data format), offer the \`glite-guardrails\` interview to record them as ADRs and guardrails in the same draft, so \`glite apply-plan\` approves both together.
`;

const GUARDRAILS_SKILL = `---
name: glite-guardrails
description: Help the user turn the decisions they already hold into ADRs and guardrails (.glite/adr/, .glite/guardrails.json), each with an honest enforcement level, through a short interview that says why each question is asked. Use when the user runs /glite-guardrails, asks to set up guardrails, rules, ADRs or architecture decisions, or wants agents prevented from undoing a decision.
---

# glite-guardrails

Never write production code here. You write drafts; the person approves them with \`glite apply-plan\`.

## Open with the why (say this, in your own words)
"These questions turn decisions you already hold into rules agents can't quietly break. Each answer decides where a rule lives and how strongly it is held: from a line in a prompt (weakest) to a check that blocks the commit or the tool call (strongest). Skip any you don't have an answer for; skipping is recorded, not guessed."

## 1. Silent recon first
Read the repo before asking: README, CLAUDE.md / AGENTS.md, lint and CI config, existing \`.glite/adr/\` and \`.glite/guardrails.json\`, and any existing hooks. Propose candidates you found (basis: observed) so the person confirms rather than invents. Follow [references/ontology.yaml](../glite-plan/references/ontology.yaml) (\`decision\`, \`guardrail\`).

## 2. The interview
Ask 1–3 at a time, each with a (Recommended) answer, and show the "why" line with each question.

| # | Question | Why we ask (show this) | Becomes |
|---|---|---|---|
| 1 | Which decisions would hurt if an agent quietly reversed them? | Only decisions worth protecting become ADRs; the rest is noise that dilutes the ones that matter. | ADR candidates |
| 2 | Which files does each one apply to? | A rule without a scope is applied everywhere or nowhere. Scope is also the blast radius. | ADR \`scope\`, guard \`match.paths\` |
| 3 | Must or should? | A must needs enforcement; a should can stay as guidance. This decides how much machinery it earns. | \`strength\` |
| 4 | How would you notice it was broken? | If nothing would show it, the rule is unenforced today. The answer usually names the check or hook to write. | \`detects\` |
| 5 | What's the cheapest strong way to hold it: prompt, skill, check, hook, sandbox? | Don't ask a model not to do what code can block. Cheap and strong beats strong and slow. | \`level\`, \`lives_in\` / \`run\` |
| 6 | What should it explicitly still allow? | A guard that blocks legitimate work gets turned off. Naming the allowed cases keeps it trusted. | \`match.exclude\` |
| 7 | What would make you revisit it? | Decisions age. Naming the trigger keeps history (supersedes) instead of silent edits. | ADR Context |

Levels, weakest to strongest: \`prompt\` (glite says it to the agent every session), \`skill\` (in a skill's instructions), \`check\` (a command run at commit/push), \`hook\` (a command run before the tool call, in agy, Claude Code and Codex alike), \`sandbox\` (the client's own permissions). A must rule left at prompt or skill is fine if the person chooses it; it is listed as a gap.

## 3. Write drafts
Where to write: if nothing is committed yet (no \`.glite/plan.json\` or \`.glite/guardrails.json\` in HEAD), write \`.glite/adr/\`, \`.glite/guardrails.json\` and \`.glite/guards/\` directly; otherwise write the same paths under \`.glite/draft/\`.

ADR (\`adr/NNNN-lowercase-slug.md\`, same format as gmod):
\`\`\`
---
id: 0001
title: All SQL goes through the repository layer
status: accepted
scope: src/**
date: YYYY-MM-DD
---

## Context
Why this was decided, and what would make us revisit it.

## Decision
What we do.

## Rules
- must: No module outside src/db/ builds SQL strings
- should: Queries are named after what they return
\`\`\`

Guardrail (\`guardrails.json\`):
\`\`\`json
{ "guardrails": [
  { "id": "no-raw-sql", "adr": "0001", "rule": "No SQL strings outside src/db/",
    "strength": "must", "level": "hook", "detects": "the guard script greps the change",
    "on": ["tool", "commit"], "match": { "paths": ["src/**"], "exclude": ["src/db/**"] },
    "run": "sh .glite/guards/no-raw-sql.sh", "fail": "closed", "timeoutSec": 10 },
  { "id": "tone", "rule": "User-facing errors say what to do next", "strength": "should",
    "level": "prompt", "lives_in": "glite routine" }
]}
\`\`\`

A guard script (in \`guards/\`) reads one JSON event on stdin: \`{event: tool|commit|push, client, tool: write|shell, toolName, paths, command, input, phase, root, guard}\`. At tool time \`input\` is the raw tool input (new content included) and \`root\` is the repo; at commit/push \`root\` is a checkout of exactly what is being committed. Exit 0 to allow; exit non-zero to refuse, printing the reason on stderr. Keep scripts fast and dependency-free.

## 4. Validate and hand over
1. Run \`node .glite/glite.mjs validate\` (or \`validate .glite/draft/plan.json\`) and fix every ERROR. Read the GAP lines back to the person; they are choices to confirm, not errors.
2. Try each guard with one event it should refuse and one it should allow: \`node .glite/glite.mjs guard test <id> --path src/x.js --content '...'\` (or \`--command '...'\`, \`--event commit\`). Don't run a guard script directly: it expects the event glite sends on stdin.
3. Show \`node .glite/glite.mjs guard list\`, then tell the person to run \`glite apply-plan\` from their terminal. Never apply or commit it yourself.
`;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// A file system without exec bits (Windows) stages scripts as 100644; a guard
// script starting with #! would then not run when checked out on Mac or Linux.
function markScriptsExecutable(root, dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { markScriptsExecutable(root, p); continue; }
    let head = '';
    try { head = readFileSync(p).subarray(0, 2).toString(); } catch {}
    if (head === '#!' || /\.(sh|bash)$/.test(e.name)) git(['update-index', '--chmod=+x', '--', relative(root, p).split(sep).join('/')], { cwd: root, allow: true });
  }
}

const HOOK_BLOCK_RE = new RegExp(`^${escapeRe(HOOK_BLOCK_START)}[\\s\\S]*?^${escapeRe(HOOK_BLOCK_END)}\\r?\\n?`, 'm');

function chainedHookBlock(h, hookRunner, portable) {
  const lines = [HOOK_BLOCK_START];
  if (portable) {
    lines.push(`_glite_runner="$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git rev-parse --git-common-dir 2>/dev/null)/glite/glite.mjs"`);
    if (h === 'pre-push') {
      lines.push(
        'if [ -f "$_glite_runner" ]; then',
        '  _glite_in=$(mktemp)',
        '  cat > "$_glite_in"',
        '  node "$_glite_runner" hook pre-push "$@" < "$_glite_in" || { _glite_rc=$?; rm -f "$_glite_in"; exit $_glite_rc; }',
        '  exec < "$_glite_in"',
        '  rm -f "$_glite_in"',
        'fi',
      );
    } else {
      lines.push(`[ -f "$_glite_runner" ] && { node "$_glite_runner" hook ${h} "$@" || exit $?; }`);
    }
  } else if (h === 'pre-push') {
    lines.push(
      '_glite_in=$(mktemp)',
      'cat > "$_glite_in"',
      `node ${JSON.stringify(hookRunner)} hook pre-push "$@" < "$_glite_in" || { _glite_rc=$?; rm -f "$_glite_in"; exit $_glite_rc; }`,
      'exec < "$_glite_in"',
      'rm -f "$_glite_in"',
    );
  } else {
    lines.push(`node ${JSON.stringify(hookRunner)} hook ${h} "$@" || exit $?`);
  }
  lines.push(HOOK_BLOCK_END);
  return lines.join('\n') + '\n';
}

function standaloneHookScript(h, hookRunner, portable) {
  if (portable) {
    return [
      '#!/bin/sh',
      HOOK_MARKER,
      `_glite_runner="$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git rev-parse --git-common-dir 2>/dev/null)/glite/glite.mjs"`,
      `[ -f "$_glite_runner" ] && exec node "$_glite_runner" hook ${h} "$@"`,
      'exit 0',
      '',
    ].join('\n');
  }
  return `#!/bin/sh\n${HOOK_MARKER}\nexec node ${JSON.stringify(hookRunner)} hook ${h} "$@"\n`;
}

function injectChainedBlock(existingContent, block) {
  if (HOOK_BLOCK_RE.test(existingContent)) return existingContent.replace(HOOK_BLOCK_RE, block);
  if (existingContent.startsWith('#!')) {
    const nl = existingContent.indexOf('\n');
    if (nl === -1) return `${existingContent}\n${block}`;
    return `${existingContent.slice(0, nl + 1)}${block}${existingContent.slice(nl + 1)}`;
  }
  return `#!/bin/sh\n${block}${existingContent}`;
}

function removeIfEmpty(dir) {
  try { if (readdirSync(dir).length === 0) rmdirSync(dir); } catch {}
}

function isGliteEntry(entry, hookSub) {
  return Array.isArray(entry?.hooks) && entry.hooks.some(h => typeof h?.command === 'string' && h.command.includes(`hook ${hookSub}`));
}

function mergeHookFile(file, hookSub, entriesByEvent, opts = {}) {
  let obj = {};
  if (existsSync(file)) {
    try { obj = JSON.parse(readFileSync(file, 'utf8')); }
    catch { if (!opts.force) throw new Error(`refusing to overwrite invalid JSON in ${file}; fix it or pass --force`); }
  }
  const hooks = (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) ? { ...obj.hooks } : {};
  for (const [ev, newEntry] of Object.entries(entriesByEvent)) {
    const prev = Array.isArray(hooks[ev]) ? hooks[ev].filter(e => !isGliteEntry(e, hookSub)) : [];
    hooks[ev] = [...prev, newEntry];
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...obj, hooks }, null, 2) + '\n');
}

function unmergeHookFile(file, hookSub) {
  if (!existsSync(file)) return;
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'));
    if (!obj || typeof obj !== 'object' || !obj.hooks || typeof obj.hooks !== 'object') return;
    let changedAny = false;
    for (const ev of Object.keys(obj.hooks)) {
      if (!Array.isArray(obj.hooks[ev])) continue;
      const kept = obj.hooks[ev].filter(e => !isGliteEntry(e, hookSub));
      if (kept.length !== obj.hooks[ev].length) changedAny = true;
      if (kept.length) obj.hooks[ev] = kept;
      else delete obj.hooks[ev];
    }
    if (!changedAny) return;
    if (Object.keys(obj.hooks).length === 0) delete obj.hooks;
    if (Object.keys(obj).length === 0) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  } catch {}
}

function writeSkills(skillsRoot) {
  mkdirSync(join(skillsRoot, 'glite'), { recursive: true });
  mkdirSync(join(skillsRoot, 'glite-status'), { recursive: true });
  mkdirSync(join(skillsRoot, 'glite-review'), { recursive: true });
  mkdirSync(join(skillsRoot, 'glite-plan', 'references'), { recursive: true });
  mkdirSync(join(skillsRoot, 'glite-guardrails'), { recursive: true });
  writeFileSync(join(skillsRoot, 'glite-guardrails', 'SKILL.md'), GUARDRAILS_SKILL);
  writeFileSync(join(skillsRoot, 'glite', 'SKILL.md'), SKILL);
  writeFileSync(join(skillsRoot, 'glite-status', 'SKILL.md'), STATUS_SKILL);
  writeFileSync(join(skillsRoot, 'glite-review', 'SKILL.md'), REVIEW_SKILL);
  writeFileSync(join(skillsRoot, 'glite-plan', 'SKILL.md'), PLAN_SKILL);
  writeFileSync(join(skillsRoot, 'glite-plan', 'references', 'ontology.yaml'), PLAN_ONTOLOGY);
}

function parseClients(raw) {
  if (!raw || raw === 'all') return [...ALL_CLIENTS];
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (list.includes('all')) return [...ALL_CLIENTS];
  const invalid = list.filter(c => !ALL_CLIENTS.includes(c));
  if (invalid.length) throw new Error(`unknown client(s): ${invalid.join(', ')} (expected: ${ALL_CLIENTS.join(', ')} or all)`);
  return [...new Set(list)];
}

export function init(root, opts = {}) {
  const clients = parseClients(opts.clients);
  if (!opts.allowNested) {
    const nested = findNestedGitRepos(root);
    if (nested.length) {
      throw new Error(
        `detected nested git repo(s) under ${root}: ${nested.join(', ')}.\n` +
        `glite governs one git repo per session — hooks in ${root} will not govern commits inside nested repos.\n` +
        `Run \`cd ${nested[0]} && glite init\` (and launch your agent there), or pass --allow-nested to initialize ${root} anyway.`
      );
    }
  }
  const { dir: hooksDir, custom: customHooksPath, repoRel: hooksRepoRel } = resolveHooksDir(root);
  const hookRunner = join(gitDir(root), 'glite', 'glite.mjs').split(sep).join('/');
  const portable = Boolean(hooksRepoRel);
  const hooksFile = join(root, '.agents', 'hooks.json');
  let existingAgy = {};
  if (clients.includes('agy') && existsSync(hooksFile)) {
    try { existingAgy = JSON.parse(readFileSync(hooksFile, 'utf8')); }
    catch { if (!opts.force) throw new Error(`refusing to overwrite invalid JSON in ${hooksFile}; fix it or pass --force`); }
  }
  const src = readFileSync(SELF);
  mkdirSync(join(root, '.glite'), { recursive: true });
  const local = join(root, '.glite', 'glite.mjs');
  if (resolve(SELF) !== resolve(local)) writeFileSync(local, src);
  // Keep the executed hook copy inside .git/glite/ so workspace sandboxes
  // prevent agents from overwriting the hook runner via node -e / python -c.
  mkdirSync(join(gitDir(root), 'glite'), { recursive: true });
  if (resolve(SELF) !== resolve(hookRunner)) writeFileSync(hookRunner, src);
  mkdirSync(hooksDir, { recursive: true });
  const installedClients = [];
  if (clients.includes('agy')) {
    const cmd = `node ${JSON.stringify(hookRunner)} hook agy`;
    const gliteHooks = {
      SessionStart: [{ type: 'command', command: cmd, timeout: 30 }],
      PreInvocation: [{ type: 'command', command: cmd, timeout: 30 }],
      PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: cmd, timeout: 30 }] }],
      Stop: [{ type: 'command', command: cmd, timeout: 600 }],
    };
    mkdirSync(join(root, '.agents'), { recursive: true });
    writeFileSync(hooksFile, JSON.stringify({ ...existingAgy, glite: gliteHooks }, null, 2) + '\n');
    installedClients.push('agy (.agents/hooks.json)');
  }
  if (clients.includes('agy') || clients.includes('codex')) {
    writeSkills(join(root, '.agents', 'skills'));
  }
  if (clients.includes('claude')) {
    const claudeCmd = `node ${JSON.stringify(hookRunner)} hook claude`;
    mergeHookFile(join(root, '.claude', 'settings.json'), 'claude', {
      SessionStart: { matcher: '', hooks: [{ type: 'command', command: claudeCmd, timeout: 30 }] },
      PreToolUse: { matcher: 'Bash|Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: claudeCmd, timeout: 30 }] },
      UserPromptSubmit: { hooks: [{ type: 'command', command: claudeCmd, timeout: 30 }] },
      Stop: { matcher: '', hooks: [{ type: 'command', command: claudeCmd, timeout: 600 }] },
    }, opts);
    writeSkills(join(root, '.claude', 'skills'));
    installedClients.push('claude (.claude/settings.json)');
  }
  if (clients.includes('codex')) {
    const codexCmd = `node ${JSON.stringify(hookRunner)} hook codex`;
    mergeHookFile(join(root, '.codex', 'hooks.json'), 'codex', {
      SessionStart: { hooks: [{ type: 'command', command: codexCmd, timeout: 30 }] },
      PreToolUse: { matcher: 'Bash|apply_patch', hooks: [{ type: 'command', command: codexCmd, timeout: 30 }] },
      UserPromptSubmit: { hooks: [{ type: 'command', command: codexCmd, timeout: 30 }] },
      Stop: { hooks: [{ type: 'command', command: codexCmd, timeout: 600 }] },
    }, opts);
    installedClients.push('codex (.codex/hooks.json)');
  }
  const chained = [];
  for (const h of GIT_HOOKS) {
    const f = join(hooksDir, h);
    const hasFile = existsSync(f);
    const cur = hasFile ? readFileSync(f, 'utf8') : '';
    const isStandalone = hasFile && cur.includes(HOOK_MARKER) && !cur.includes(HOOK_BLOCK_START);
    if (!opts.force && hasFile && !isStandalone) {
      writeFileSync(f, injectChainedBlock(cur, chainedHookBlock(h, hookRunner, portable)));
      chained.push(h);
    } else {
      writeFileSync(f, standaloneHookScript(h, hookRunner, portable));
    }
    chmodSync(f, 0o755);
  }
  const hookSummary = customHooksPath
    ? `git hooks in ${customHooksPath} (${GIT_HOOKS.join(', ')}${chained.length ? `; chained: ${chained.join(', ')}` : ''})`
    : `git hooks (${GIT_HOOKS.join(', ')}${chained.length ? `; chained: ${chained.join(', ')}` : ''})`;
  const planActive = git(['cat-file', '-e', `HEAD:${PLAN}`], { cwd: root, allow: true }).ok;
  const nextStep = planActive
    ? (() => {
      const meta = ['.glite/glite.mjs', '.agents/hooks.json', '.claude/settings.json', '.codex/hooks.json'];
      const dirty = changed(root, baseTree(root), workTree(root)).filter(f => meta.includes(f));
      return `The committed plan stays active.${dirty.length ? ` Commit the updated glite files on their own with: GLITE_ALLOW_META=1 git commit -m "glite: update" -- ${dirty.join(' ')}` : ''}`;
    })()
    : existsSync(join(root, PLAN))
    ? 'Review .glite/plan.json, then run `glite apply-plan` (or `git add -A && git commit -m "plan"`) to activate.'
    : 'Next: launch `agy`, `claude`, or `codex` here and run `/glite-plan` (or create `.glite/plan.json`), then run `glite apply-plan` to lock and commit it.';
  return `glite set up in ${root}: .git/glite/glite.mjs, ${installedClients.join(', ')}, skills ({glite,glite-status,glite-review,glite-plan,glite-guardrails}), ${hookSummary}.\n${nextStep}`;
}

export function uninstall(root, opts = {}) {
  const { dir: hooksDir } = resolveHooksDir(root);
  const unchained = [], removedHooks = [];
  for (const h of GIT_HOOKS) {
    const f = join(hooksDir, h);
    if (!existsSync(f)) continue;
    const cur = readFileSync(f, 'utf8');
    if (HOOK_BLOCK_RE.test(cur)) {
      writeFileSync(f, cur.replace(HOOK_BLOCK_RE, ''));
      unchained.push(h);
    } else if (cur.includes(HOOK_MARKER)) {
      rmSync(f, { force: true });
      removedHooks.push(h);
    }
  }
  rmSync(join(gitDir(root), 'glite'), { recursive: true, force: true });
  const hooksFile = join(root, '.agents', 'hooks.json');
  if (existsSync(hooksFile)) {
    try {
      const parsed = JSON.parse(readFileSync(hooksFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && 'glite' in parsed) {
        delete parsed.glite;
        if (Object.keys(parsed).length === 0) rmSync(hooksFile, { force: true });
        else writeFileSync(hooksFile, JSON.stringify(parsed, null, 2) + '\n');
      }
    } catch {}
  }
  unmergeHookFile(join(root, '.claude', 'settings.json'), 'claude');
  unmergeHookFile(join(root, '.codex', 'hooks.json'), 'codex');
  for (const base of ['.agents', '.claude']) {
    for (const s of ['glite', 'glite-status', 'glite-review', 'glite-plan', 'glite-guardrails']) {
      rmSync(join(root, base, 'skills', s), { recursive: true, force: true });
    }
    removeIfEmpty(join(root, base, 'skills'));
    removeIfEmpty(join(root, base));
  }
  removeIfEmpty(join(root, '.codex'));
  rmSync(join(root, '.glite', 'glite.mjs'), { force: true });
  rmSync(join(root, DRAFT_DIR), { recursive: true, force: true });
  const kept = [];
  for (const f of [PLAN, PLAN_DOC, GUARDRAILS, ADR_DIR, GUARDS_DIR]) {
    if (!existsSync(join(root, f))) continue;
    if (opts.purge) rmSync(join(root, f), { recursive: true, force: true });
    else kept.push(f);
  }
  removeIfEmpty(join(root, '.glite'));
  const parts = [];
  if (removedHooks.length) parts.push(`removed hooks (${removedHooks.join(', ')})`);
  if (unchained.length) parts.push(`unchained hooks (${unchained.join(', ')})`);
  parts.push('removed .git/glite, agent hook entries (.agents/.claude/.codex), .glite/glite.mjs');
  if (kept.length) parts.push(`kept ${kept.join(', ')} (pass --purge to remove)`);
  return `glite uninstalled from ${root}: ${parts.join('; ')}.`;
}

function copyDir(src, dst) {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const a = join(src, e.name), b = join(dst, e.name);
    if (e.isDirectory()) { mkdirSync(b, { recursive: true }); copyDir(a, b); }
    else { mkdirSync(dst, { recursive: true }); writeFileSync(b, readFileSync(a)); chmodSync(b, statSync(a).mode & 0o777); }
  }
}

function printMeta(m) {
  for (const w of m.warnings) console.log(`WARN: ${w}`);
  for (const g of m.gaps) console.log(`GAP: ${g}`);
  for (const e of m.errors) console.error(`ERROR: ${e}`);
}

export function applyPlan(root, args = []) {
  let srcPath = null, docPath = null, message = null, noCommit = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--doc' && args[i + 1]) { docPath = args[++i]; continue; }
    if ((a === '-m' || a === '--message') && args[i + 1]) { message = args[++i]; continue; }
    if (a === '--no-commit') { noCommit = true; continue; }
    if (!a.startsWith('-') && !srcPath) srcPath = a;
  }
  const destPlan = join(root, PLAN);
  const destDoc = join(root, PLAN_DOC);
  const draftDir = join(root, DRAFT_DIR);
  const draftPlan = join(root, DRAFT_PLAN);
  const draftDoc = join(root, DRAFT_DOC);
  const hasDraft = existsSync(draftDir) && readdirSync(draftDir).length > 0;
  const fromDraft = !srcPath && hasDraft;
  const effectivePlan = srcPath ? resolve(root, srcPath) : (fromDraft && existsSync(draftPlan) ? draftPlan : destPlan);
  const meta = validateMeta(root, fromDraft ? draftDir : join(root, '.glite'));
  if (!existsSync(effectivePlan) && !(meta.present && !srcPath)) {
    throw new Error(`no plan found at ${DRAFT_PLAN} or ${PLAN} (and no guardrails or ADRs to apply)`);
  }
  let parsed = null, docText = null, rawText = null, effectiveDoc = null;
  const res = { ok: true, errors: [], warnings: [] };
  if (existsSync(effectivePlan)) {
    effectiveDoc = docPath ? resolve(root, docPath) : null;
    if (!effectiveDoc) {
      if (srcPath) {
        const sibling = /\.json$/i.test(effectivePlan) ? effectivePlan.replace(/\.json$/i, '.md') : null;
        if (sibling && existsSync(sibling)) effectiveDoc = sibling;
      } else if (fromDraft && effectivePlan === draftPlan) {
        if (existsSync(draftDoc)) effectiveDoc = draftDoc;
        else if (existsSync(destDoc)) effectiveDoc = destDoc;
      } else if (existsSync(destDoc)) {
        effectiveDoc = destDoc;
      }
    }
    rawText = readFileSync(effectivePlan, 'utf8');
    try { parsed = JSON.parse(rawText); } catch (e) {
      console.error(`glite: invalid JSON in ${effectivePlan}: ${e.message}`);
      return 1;
    }
    docText = effectiveDoc ? readFileSync(effectiveDoc, 'utf8') : null;
    Object.assign(res, validatePlan(parsed, { docText, checkDoc: true }));
    for (const w of res.warnings) console.log(`WARN: ${w}`);
    for (const n of res.notes ?? []) console.log(`note: ${n}`);
    for (const e of res.errors) console.error(`ERROR: ${e}`);
  }
  printMeta(meta);
  if (!res.ok || !meta.ok) {
    console.error(`NOT OK: ${res.errors.length + meta.errors.length} error(s); plan not applied`);
    return 1;
  }
  mkdirSync(join(root, '.glite'), { recursive: true });
  if (rawText !== null && resolve(effectivePlan) !== resolve(destPlan)) writeFileSync(destPlan, rawText);
  if (effectiveDoc && resolve(effectiveDoc) !== resolve(destDoc)) writeFileSync(destDoc, docText);
  if (fromDraft) {
    // Promote every other drafted file (guardrails.json, adr/, guards/) over .glite/.
    for (const e of readdirSync(draftDir, { withFileTypes: true })) {
      if (e.name === 'plan.json' || e.name === 'plan.md') continue;
      const a = join(draftDir, e.name), b = join(root, '.glite', e.name);
      if (e.isDirectory()) { mkdirSync(b, { recursive: true }); copyDir(a, b); }
      else { writeFileSync(b, readFileSync(a)); chmodSync(b, statSync(a).mode & 0o777); }
    }
  }
  const nPhases = parsed?.phases?.length ?? 0;
  const what = [nPhases ? `${nPhases} phase${nPhases === 1 ? '' : 's'}` : null, meta.guardrails ? `${meta.guardrails.guardrails.length} guardrail(s)` : null, meta.adrs.length ? `${meta.adrs.length} ADR(s)` : null].filter(Boolean).join(', ');
  const wasCommitted = Boolean(committedPlan(root) || committedGuardrails(root));
  if (existsSync(join(root, DRAFT_DIR))) rmSync(join(root, DRAFT_DIR), { recursive: true, force: true });
  const stagePaths = ['.glite'];
  if (!wasCommitted) {
    for (const d of ['.agents', '.claude', '.codex']) if (existsSync(join(root, d))) stagePaths.push(d);
  }
  git(['add', '-A', '--', ...stagePaths], { cwd: root });
  if (IS_WIN) markScriptsExecutable(root, join(root, '.glite', 'guards'));
  const changedMeta = git(['status', '--porcelain', '--', ...stagePaths], { cwd: root });
  if (!changedMeta) {
    console.log(`glite: plan is already committed and up to date (${what})`);
    return 0;
  }
  if (noCommit) {
    console.log(`glite: validated and staged ${stagePaths.join(', ')} (${what}). Commit with:\n  GLITE_ALLOW_META=1 git commit -m ${JSON.stringify(message ?? (wasCommitted ? 'plan: update' : 'plan'))}`);
    return 0;
  }
  // Check for unrelated already-staged files so we don't sweep them into the plan commit.
  const allStatus = git(['status', '--porcelain', '-uall'], { cwd: root, raw: true }).split('\n').filter(Boolean);
  const unrelatedStaged = allStatus.filter(line => {
    const idx = line[0];
    if (idx === ' ' || idx === '?') return false;
    const p = line.slice(3).split(' -> ').pop();
    return !stagePaths.some(sp => p === sp || p.startsWith(`${sp}/`));
  });
  const hasHead = git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root, allow: true }).ok;
  if (unrelatedStaged.length && !hasHead) {
    throw new Error('other files are already staged on an unborn branch; unstage them or re-run `glite apply-plan --no-commit`');
  }
  const commitMsgText = message ?? (parsed ? (wasCommitted ? 'plan: update' : 'plan') : 'guardrails');
  const commitArgs = unrelatedStaged.length
    ? ['commit', '--only', '-m', commitMsgText, '--', ...stagePaths]
    : ['commit', '-m', commitMsgText];
  git(commitArgs, { cwd: root, env: { ...process.env, GLITE_ALLOW_META: '1' } });
  const sha = git(['rev-parse', '--short', 'HEAD'], { cwd: root });
  console.log(`glite: applied and committed ${parsed ? 'plan' : 'guardrails'} (${what}, ${sha})`);
  return 0;
}

// ---------- guard CLI ----------

// The guardrails a person is working on: the draft if there is one, else the
// working copy of .glite/ (which may be ahead of what is committed).
function workingMeta(root) {
  const draft = join(root, DRAFT_DIR);
  if (existsSync(join(draft, 'guardrails.json')) || existsSync(join(draft, 'adr'))) return { meta: validateMeta(root, draft), where: DRAFT_DIR };
  return { meta: validateMeta(root), where: '.glite' };
}

// Which clients' hooks are installed here: a guardrail only reaches a client
// whose hook file calls glite. Git hooks cover commit and push for everyone.
// Codex runs a project's hooks only after the person approves them in Codex;
// it records that in $CODEX_HOME/config.toml under [hooks.state."<file>:<event>:..."].
// Read-only check; null when it can't tell.
export function codexHooksApproved(root) {
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  let text;
  try { text = readFileSync(join(home, 'config.toml'), 'utf8'); } catch { return null; }
  const want = real(join(root, '.codex', 'hooks.json'));
  const norm = p => (IS_WIN ? p.split('/').join('\\').toLowerCase() : p);
  for (const m of text.matchAll(/^\[hooks\.state\."(.+?[\\/]\.codex[\\/]hooks\.json):pre_tool_use:/gm)) {
    const p = m[1].replace(/\\\\/g, '\\');
    if (norm(p) === norm(want) || norm(real(p)) === norm(want)) return true;
  }
  return false;
}

export function clientCoverage(root) {
  const has = (f, needle) => { try { return readFileSync(join(root, f), 'utf8').includes(needle); } catch { return false; } };
  const on = [], off = [], pending = [];
  for (const [c, f] of [['agy', '.agents/hooks.json'], ['claude', '.claude/settings.json'], ['codex', '.codex/hooks.json']]) {
    if (!has(f, `hook ${c}`)) off.push(c);
    else if (c === 'codex' && codexHooksApproved(root) === false) pending.push(c);
    else on.push(c);
  }
  return { on, off, pending };
}

function coverageLine(root) {
  const { on, off, pending } = clientCoverage(root);
  return `Tool-time guards reach: ${on.length ? on.join(', ') : 'no client'}${off.length ? `. NOT installed for ${off.join(', ')}: those clients run unguarded until commit; run \`glite init --clients all\` to add them` : ''}${pending.length ? `. Codex: installed but NOT approved in Codex yet, so Codex skips them (\`codex exec\` included): open \`codex\` here once and approve glite's hooks` : ''}. Commit and push checks apply to every client.`;
}

function guardCli(root, sub, rest) {
  const { meta, where } = workingMeta(root);
  if (!sub || sub === 'list') {
    if (!meta.present) { console.log(`no guardrails or ADRs yet. Run \`/glite-guardrails\` in your agent to set them up, or write ${GUARDRAILS} by hand.`); return 0; }
    const committed = committedGuardrails(root);
    const lines = [`glite guardrails (${where}${where === '.glite' && !committed ? ', not committed yet' : ''}):`, '', '| Rule | Strength | Level | Runs on | ADR | Detects |', '|---|---|---|---|---|---|'];
    for (const g of meta.guardrails?.guardrails ?? []) {
      const esc = x => String(x ?? '—').replace(/\|/g, '\\|');
      lines.push(`| \`${esc(g.id)}\` ${esc(g.rule)} | ${esc(g.strength)} | ${esc(g.level)} | ${RUN_LEVELS.has(g.level) ? esc((g.on ?? []).join(', ')) : '—'} | ${esc(g.adr)} | ${esc(g.detects)} |`);
    }
    if (meta.adrs.length) {
      lines.push('', 'ADRs:');
      for (const a of meta.adrs) lines.push(`- ${a.id} ${a.meta.title} [${a.meta.status}] scope: ${a.meta.scope || '—'} (${a.rules.filter(r => r.level === 'must').length} must, ${a.rules.filter(r => r.level === 'should').length} should)`);
    }
    lines.push('', coverageLine(root));
    console.log(lines.join('\n'));
    printMeta(meta);
    return meta.ok ? 0 : 1;
  }
  if (sub === 'test') {
    // Either an event file (or - for stdin), or plain flags that build one.
    const [id, ...more] = rest;
    let evFile = null;
    const flagEv = { paths: [] };
    for (let i = 0; i < more.length; i++) {
      const a = more[i], v = more[i + 1];
      if (a === '--path' && v !== undefined) { flagEv.paths.push(v); i++; }
      else if (a === '--content' && v !== undefined) { flagEv.input = { ...(flagEv.input ?? {}), content: v }; i++; }
      else if (a === '--command' && v !== undefined) { flagEv.command = v; flagEv.tool = 'shell'; i++; }
      else if (a === '--event' && v !== undefined) { flagEv.event = v; i++; }
      else if (a === '--tool' && v !== undefined) { flagEv.tool = v; i++; }
      else if (a === '--') continue; // end of options, nothing to read
      else if (!evFile) evFile = a;
    }
    const g = meta.guardrails?.guardrails.find(x => x.id === id);
    if (!g) { console.error(`glite: no guardrail "${id}" in ${where}/guardrails.json`); return 2; }
    if (!RUN_LEVELS.has(g.level)) { console.log(`"${id}" is level "${g.level}": it is defined, not run, so there is nothing to test.`); return 0; }
    let ev = { ...flagEv };
    if (!flagEv.paths.length) delete ev.paths;
    if (evFile) {
      const text = evFile === '-' ? readStdin() : readFileSync(evFile, 'utf8');
      const fromFile = parseJsonOrNull(text);
      if (!fromFile) { console.error('glite: the event is not valid JSON'); return 2; }
      ev = { ...fromFile, ...ev };
    }
    ev = { glite: 1, event: (g.on ?? ['tool'])[0], client: 'test', tool: 'write', toolName: null, paths: [], command: null, input: null, phase: phases(root)?.current?.id ?? null, ...ev };
    ev.paths = (ev.paths ?? []).map(p => relPath(root, p, root)).filter(p => p !== null);
    if (!guardMatches(g, ev)) { console.log(`skip: "${id}" does not match this event (on: ${(g.on ?? []).join(', ')}; match: ${JSON.stringify(g.match ?? {})}), so it would not run.`); return 0; }
    const r = runGuard(root, g, ev);
    if (r.warn) console.log(`WARN: ${r.warn}`);
    console.log(r.ok ? `allow: "${id}" allowed this event` : `deny: ${r.reason}`);
    return r.ok ? 0 : 1;
  }
  console.error('usage: glite guard [list] | glite guard test <id> [event.json|-] [--path file]... [--content text] [--command cmd] [--event tool|commit|push] [--tool write|shell]');
  return 2;
}

// ---------- main ----------

function readStdin() { try { return readFileSync(0, 'utf8'); } catch { return ''; } }

function log(root, ev, out) {
  if (!process.env.GLITE_LOG && !existsSync(join(gitDir(root), 'glite', 'log'))) return;
  appendFileSync(join(stateDir(root), 'events.jsonl'), JSON.stringify({ at: new Date().toISOString(), ev, out }) + '\n');
}

export function main(argv) {
  const [cmd, sub, ...rest] = argv;
  if (cmd === 'hook' && sub === 'agy') {
    // Never exit non-zero and never print nothing: agy treats both as a
    // failure, and an empty PreToolUse answer as a deny.
    let ev = {};
    try {
      ev = JSON.parse(readStdin() || '{}');
      const root = repoRoot(ev.cwd || ev.workspacePaths?.[0] || process.cwd());
      const out = agy(root, ev);
      log(root, ev, out);
      process.stdout.write(JSON.stringify(out));
    } catch (e) {
      const out = ev.hookEventName === 'PreToolUse' ? { decision: 'deny', reason: `glite hook failed: ${e.message}` }
        : ev.hookEventName === 'Stop' ? { decision: 'stop' } : {};
      process.stdout.write(JSON.stringify(out));
    }
    return 0;
  }
  if (cmd === 'hook' && (sub === 'claude' || sub === 'codex')) {
    let ev = {};
    try {
      ev = JSON.parse(readStdin() || '{}');
      const root = repoRoot(ev.cwd || process.cwd());
      const out = sub === 'claude' ? claude(root, ev) : codex(root, ev);
      log(root, ev, out);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
      return 0;
    } catch (e) {
      if (ev.hook_event_name === 'PreToolUse') {
        process.stderr.write(`glite hook failed: ${e.message}\n`);
        return 2;
      }
      return 0;
    }
  }
  if (cmd === 'validate') {
    const args = [sub, ...rest].filter(Boolean);
    let target = null, docPath = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--doc' && args[i + 1]) { docPath = args[++i]; continue; }
      if (!target) target = args[i];
    }
    const resolvedTarget = target === '-' ? null : target ? target : join(repoRoot(), PLAN);
    // Guardrails and ADRs that sit beside the plan (in .glite/ or .glite/draft/) are checked too.
    let meta = null;
    if (resolvedTarget) {
      const r = (() => { try { return repoRoot(dirname(resolve(resolvedTarget))); } catch { return null; } })();
      const dir = dirname(resolve(resolvedTarget));
      if (r && (resolve(dir) === resolve(r, '.glite') || resolve(dir) === resolve(r, DRAFT_DIR))) meta = validateMeta(r, dir);
      if (!existsSync(resolvedTarget) && meta?.present) {
        printMeta(meta);
        console.log(meta.ok ? `ok: valid guardrails and ADRs (no plan; ${meta.guardrails?.guardrails.length ?? 0} guardrail(s), ${meta.adrs.length} ADR(s), ${meta.gaps.length} gap(s))` : `NOT OK: ${meta.errors.length} error(s)`);
        return meta.ok ? 0 : 1;
      }
    }
    const text = target === '-' ? readStdin() : readFileSync(resolvedTarget, 'utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { console.error(`glite: invalid JSON: ${e.message}`); return 1; }
    const autoDoc = !docPath && resolvedTarget && /\.json$/i.test(resolvedTarget) ? resolvedTarget.replace(/\.json$/i, '.md') : null;
    const effectiveDoc = docPath ?? (autoDoc && existsSync(autoDoc) ? autoDoc : null);
    const docText = effectiveDoc ? readFileSync(effectiveDoc, 'utf8') : null;
    const res = validatePlan(parsed, { docText, checkDoc: Boolean(resolvedTarget || docPath) });
    for (const w of res.warnings) console.log(`WARN: ${w}`);
    for (const n of res.notes ?? []) console.log(`note: ${n}`);
    for (const e of res.errors) console.error(`ERROR: ${e}`);
    if (meta?.present) printMeta(meta);
    const ok = res.ok && (!meta || meta.ok);
    const metaNote = meta?.present ? `; ${meta.guardrails?.guardrails.length ?? 0} guardrail(s), ${meta.adrs.length} ADR(s), ${meta.gaps.length} gap(s)` : '';
    console.log(ok ? `ok: valid plan (${parsed.phases.length} phase${parsed.phases.length === 1 ? '' : 's'}${effectiveDoc ? `, paired with ${effectiveDoc}` : ''}${metaNote})` : `NOT OK: ${res.errors.length + (meta?.errors.length ?? 0)} error(s)`);
    return ok ? 0 : 1;
  }
  const root = repoRoot();
  if (cmd === 'hook') {
    if (process.env.GLITE_PROVING) return 0; // a check that itself commits must not recurse
    if (sub === 'pre-commit') return preCommit(root);
    if (sub === 'commit-msg') return commitMsg(root, rest[0]);
    if (sub === 'post-commit') return postCommit(root);
    if (sub === 'pre-push') return prePush(root, readStdin());
    throw new Error(`unknown hook ${sub}`);
  }
  const flags = [sub, ...rest].filter(Boolean);
  if (cmd === 'init') {
    let clients = null;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--clients' && flags[i + 1]) clients = flags[++i];
      else if (flags[i].startsWith('--clients=')) clients = flags[i].slice('--clients='.length);
    }
    console.log(init(root, { force: flags.includes('--force'), allowNested: flags.includes('--allow-nested'), clients }));
    return 0;
  }
  if (cmd === 'uninstall') {
    console.log(uninstall(root, { purge: flags.includes('--purge') }));
    return 0;
  }
  if (cmd === 'apply-plan') return applyPlan(root, flags);
  if (cmd === 'status' || !cmd) {
    console.log(routine(root) ?? 'no .glite/plan.json here');
    if (committedGuardrails(root)) console.log(`\n${coverageLine(root)}`);
    return 0;
  }
  if (cmd === 'report') { console.log(report(root)); return 0; }
  if (cmd === 'digest') {
    let since = null, phase = null, last = false;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--last') last = true;
      else if (flags[i] === '--since' && flags[i + 1]) since = flags[++i];
      else if (flags[i] === '--phase' && flags[i + 1]) phase = flags[++i];
    }
    console.log(digest(root, { since, phase, last }));
    return 0;
  }
  if (cmd === 'guard') return guardCli(root, sub, rest);
  if (cmd === 'prove') {
    const v = judge(root, baseTree(root), workTree(root));
    console.log([...(v.steps ?? []), `${v.ok ? 'ok' : 'NOT OK'}: ${v.reason}`].join('\n'));
    return v.ok ? 0 : 1;
  }
  console.error('usage: glite init [--clients agy,claude,codex|all] [--allow-nested] [--force] | uninstall [--purge] | apply-plan [file] [--doc file] [-m msg] [--no-commit] | status | report | digest [--last|--since rev|--phase id] | validate [file|-] [--doc file] | guard [list | test <id> [event.json|-] [--path f] [--content t] [--command c] [--event e]] | prove | hook <agy|claude|codex|pre-commit|commit-msg|post-commit|pre-push>');
  return 2;
}

const isMain = () => { try { return realpathSync.native(process.argv[1]) === realpathSync.native(SELF); } catch { return false; } };
if (process.argv[1] && isMain()) {
  // exitCode, not exit(): exit() can drop output still queued for a pipe.
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`glite: ${e.message}`); process.exitCode = 1; }
}
