#!/usr/bin/env node
// glite: a light, CI-free gmod. Phases run in order; a phase is done once a
// commit proves it: its check passes with the change, and fails with the
// phase's code put back while the new tests are kept. Enforced locally by git
// hooks (pre-commit, commit-msg, pre-push) and Antigravity CLI hooks.
// No dependencies. State lives in git: a phase is done when a commit carrying
// the trailer "Glite-Proof: <phase>" is reachable from HEAD.

import { spawnSync } from 'node:child_process';
import { realpathSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync, appendFileSync } from 'node:fs';
import { join, resolve, relative, isAbsolute, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const PLAN = '.glite/plan.json';
const PLAN_DOC = '.glite/plan.md';
const TRAILER = 'Glite-Proof';
const PROTECTED_WORK = ['.glite/**', '.agents/**'];
const PROTECTED = [...PROTECTED_WORK, '.git/**'];
const HOOK_MARKER = '# glite-managed';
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
      if (seenFiles.has(f)) warnings.push(`${label}: files entry "${f}" also appears in phase "${seenFiles.get(f)}" (supported, ensure earlier phase checks stay green)`);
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
  return { ok: errors.length === 0, errors, warnings };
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

export function phases(root, plan = loadPlan(root), rev = 'HEAD') {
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

function runCheck(cwd, cmd, timeoutMs) {
  const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 << 20, env: checkEnv() });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { pass: r.status === 0, tail: out.split('\n').filter(Boolean).slice(-25).join('\n') || `(exit ${r.status}${r.error ? `, ${r.error.message}` : ''})` };
}

// A throwaway worktree holding exactly `tree`, with plan.link symlinked in.
function withTree(root, plan, tree, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'glite-'));
  const wt = join(dir, 'wt');
  try {
    git(['worktree', 'add', '-q', '--detach', '--no-checkout', wt], { cwd: root, clean: true });
    git(['read-tree', '--reset', '-u', tree], { cwd: wt, clean: true });
    for (const l of plan.link ?? ['node_modules']) {
      if (existsSync(join(root, l)) && !existsSync(join(wt, l))) symlinkSync(join(root, l), join(wt, l));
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
    const steps = [`${r.pass ? 'pass' : 'FAIL'}: done phase "${phase.id}" still passes${r.pass ? '' : `\n${r.tail}`}`];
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
  if (basePlan && files.length) {
    const meta = files.filter(f => matches(PROTECTED_WORK, f));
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

// ---------- git hooks ----------

// pre-commit: judge the staged change; remember the verdict for commit-msg.
function preCommit(root) {
  const tree = indexTree(root);
  const v = judge(root, baseTree(root), tree);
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
    out.push(
      `glite: checkpoint reached — pause and give the user a 4-part Checkpoint Brief before starting phase "${st.current.id}":`,
      `  1) What's newly playable / observable (plain English since last checkpoint, mapped to ${PLAN_DOC}, not a raw file dump)`,
      '  2) Try it yourself (1-2 concrete commands or steps the user can run right now)',
      `  3) Decisions & drift check (anything inferred, adjusted, or deferred vs ${PLAN_DOC}, confirming non-goals still held)`,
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
  }
  return 0;
}

// ---------- Antigravity hooks ----------

const WRITE_TOOLS = /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/;
const BYPASS = [
  [/--no-ver\w*\b/, 'skipping git hooks (--no-verify)'],
  [/\bcommit\b[^|;&\r\n]*\s-[a-zA-Z]*n[a-zA-Z]*(\s|$)/, 'skipping git hooks (commit -n)'],
  [/\bpush\b[^|;&\r\n]*\s(--force\b|--force-with-lease\b|-[a-zA-Z]*f[a-zA-Z]*(\s|$))/, 'force-pushing history'],
  [/core\.hooksPath/, 'changing core.hooksPath'],
  [/\bgit\s+(\S+\s+)*?(-c(\s|\S+=)|--config-env\b)/, 'running git with -c/--config-env overrides'],
  [/\b(GIT_DIR|GIT_INDEX_FILE|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM|GLITE_PROVING|GLITE_ALLOW_META)=/, 'overriding git or glite environment'],
  [/\bgit\b[^|;&\r\n]*\b(commit-tree|update-ref|update-index|replace|filter-branch|rebase|reset\s+--soft|--amend)\b/, 'rewriting history or committing around the hooks'],
];
const GIT_STEP = String.raw`git\s+(add|commit|push|status|log|diff|show)\b[^;|&<>\x60$\r\n]*`;
const GIT_ONLY = new RegExp(`^${GIT_STEP}(?:[ \\t]*&&[ \\t]*${GIT_STEP})*$`);
const PROTECTED_MENTION = /(\.git\/hooks|\.git\/glite|\.glite\/|\.agents\/)/;
const MUTATING = /(>|\brm\b|\bmv\b|\bcp\b|\bsed\s+-i|\btee\b|\bchmod\b|\bln\b|\btruncate\b|\bperl\s+-[a-z]*i|writeFile|open\()/;

// Real path of p, or of its nearest existing parent (a file may not exist yet).
function real(p) {
  let head = p, tail = '';
  for (;;) {
    try { return join(realpathSync(head), tail); } catch {}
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

export function agyPreToolUse(root, ev) {
  const st = phases(root);
  if (!st) return { decision: 'allow' };
  const name = ev.toolCall?.name ?? '';
  const args = ev.toolCall?.args ?? {};
  if (name === 'run_command') {
    const cmd = String(args.CommandLine ?? args.command ?? '');
    for (const [re, what] of BYPASS) if (re.test(cmd)) return { decision: 'deny', reason: `glite: refused, ${what}. Commits go through the git hooks, which prove the phase.` };
    if (PROTECTED_MENTION.test(cmd) && MUTATING.test(cmd)) return { decision: 'deny', reason: "glite: refused, the plan, the hooks and glite's records are changed only by the person." };
    // agy's sandbox keeps the agent out of .git (hooks and .git/glite included).
    // Leaving the sandbox is allowed only for plain git bookkeeping/push.
    if (args.BypassSandbox && !GIT_ONLY.test(cmd.trim())) return { decision: 'deny', reason: 'glite: refused, only plain `git add/commit/push/status/log/diff/show` may run outside the sandbox.' };
    return { decision: 'allow' };
  }
  if (WRITE_TOOLS.test(name)) {
    const rel = relPath(root, args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.path, ev.cwd);
    if (rel === null) return { decision: 'allow' };
    if (matches(PROTECTED, rel)) return { decision: 'deny', reason: `glite: refused, ${rel} is the plan, a hook or glite's records; only the person changes those.` };
    const g = governs(st, rel);
    if (g?.kind === 'future') return { decision: 'deny', reason: `glite: refused, ${rel} belongs to phase "${g.phase.id}", but phase "${st.current.id}" comes first. Finish and commit it.` };
  }
  return { decision: 'allow' };
}

export function report(root) {
  const st = phases(root);
  if (!st) return 'no .glite/plan.json here';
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
  if (st.current) {
    lines.push(`Next check: \`${st.current.check}\` (files: ${st.current.files.join(', ')}; tests: ${st.current.tests.join(', ') || 'none'})`);
  }
  return lines.join('\n');
}

export function routine(root) {
  const st = phases(root);
  if (!st) return null;
  const list = st.all.map(p => `- ${st.done.has(p.id) ? '[done]' : p === st.current ? '[CURRENT]' : '[later]'}${p.checkpoint ? ' [checkpoint]' : ''} ${p.id}${p.goal ? `: ${p.goal}` : ''} (files ${p.files.join(', ')}; tests ${p.tests.join(', ') || 'none'}; check \`${p.check}\`)`).join('\n');
  if (!st.current) return `glite: every phase is done.\n${list}\nIf you are tracking phases with \`update_steps\`, mark all phases done.`;
  const cpNote = st.current.checkpoint ? ` Phase "${st.current.id}" is a checkpoint: once committed, summarize progress and stop for user review.` : '';
  const docNote = existsSync(join(root, PLAN_DOC)) ? ` Read \`${PLAN_DOC}\` before editing — it holds the locked decisions, non-goals, and design specs.` : '';
  return `glite governs this repository. Phases run in order; only the current one may be worked on.\n${list}\n\nCurrent phase: "${st.current.id}".${cpNote}${docNote} Mirror the phases above in \`update_steps\` (done / in_progress / pending) and update it as each phase is committed so the user sees live progress. Routine: 1) write a test for it (in its tests) that fails now; 2) run \`${st.current.check}\` and see it fail; 3) write the code (in its files) until it passes; 4) commit with plain \`git add -A && git commit -m "<phase>: <what>"\`. The commit hook proves the phase: the check must pass with your change and fail with the code put back. If a commit is refused, read why and fix the work; never bypass hooks or edit .glite/, .agents/ or .git/.`;
}

export function agyStop(root, ev) {
  const st = phases(root);
  if (!st || !st.current) return { decision: 'stop' };
  const base = baseTree(root);
  const tree = workTree(root);
  const headSha = git(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: root, allow: true }).out;
  // Pause once at a checkpoint phase when just committed and working tree is clean.
  const cpFile = join(stateDir(root), 'checkpoint.json');
  if (existsSync(cpFile)) {
    let cp = null;
    try { cp = JSON.parse(readFileSync(cpFile, 'utf8')); } catch {}
    if (cp && cp.sha === headSha && !changed(root, base, tree).length) {
      rmSync(cpFile, { force: true });
      return { decision: 'stop', reason: `glite: checkpoint reached after phase "${cp.phase}" (${headSha.slice(0, 7)}); pausing for review before phase "${st.current.id}"\n\n${report(root)}` };
    }
    if (!cp || cp.sha !== headSha) rmSync(cpFile, { force: true });
  }
  // Cap stops that make no progress (and total stops on a single phase). agy's
  // continuationActive proved unreliable live (false on every continuation), so
  // progress is judged by the work itself: HEAD, working tree, and phase count.
  const f = join(stateDir(root), 'stops.json');
  let n = {};
  try { n = JSON.parse(readFileSync(f, 'utf8')); } catch {}
  const key = ev.conversationId ?? 'none';
  const sig = `${headSha}:${tree}`;
  const prev = n[key] ?? {};
  const count = prev.sig === sig ? (prev.count ?? 0) + 1 : 1;
  const total = prev.doneCount === st.done.size ? (prev.total ?? 0) + 1 : 1;
  n[key] = { sig, count, doneCount: st.done.size, total }; writeFileSync(f, JSON.stringify(n));
  if (count > STOP_CAP) return { decision: 'stop', reason: `glite: stopping after ${STOP_CAP} continuations without progress; phase "${st.current.id}" is still not proven\n\n${report(root)}` };
  if (total > STOP_TOTAL_CAP) return { decision: 'stop', reason: `glite: stopping after ${STOP_TOTAL_CAP} continuations without completing phase "${st.current.id}"\n\n${report(root)}` };
  const go = reason => ({ decision: 'continue', reason: `glite: not done. ${reason}\n\n${routine(root)}` });
  if (!changed(root, base, tree).length) return go(`Phase "${st.current.id}" has no commit proving it yet, and nothing is in progress. Start it.`);
  const v = judge(root, base, tree);
  if (!v.ok) return go(`${v.reason}.\n${(v.steps ?? []).join('\n')}`);
  if (v.phase) return go(`Your change proves phase "${v.phase.id}" but is not committed. Commit it: git add -A && git commit -m "${v.phase.id}: ..."`);
  return go('You have uncommitted changes. Commit them, then carry on with the current phase.');
}

export function agy(root, ev) {
  switch (ev.hookEventName) {
    case 'PreToolUse': return agyPreToolUse(root, ev);
    case 'Stop': return agyStop(root, ev);
    case 'SessionStart':
      // Clear any checkpoint marker left by an earlier session or manual commit.
      rmSync(join(stateDir(root), 'checkpoint.json'), { force: true });
      // fall through to inject initial routine
    case 'PreInvocation': {
      const text = routine(root);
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
Pause and present these 4 items before starting the next phase:
1. **What's newly playable / observable** — plain English since the last checkpoint, mapped to \`.glite/plan.md\` (not a raw file dump).
2. **Try it yourself** — 1–2 concrete commands or steps the user can run right now.
3. **Decisions & drift check** — anything inferred, adjusted, or deferred vs \`.glite/plan.md\`, plus explicit confirmation that non-goals still held.
4. **Next up** — the next \`phase.id\`, then pause for \`"go on"\` or course corrections.

If a commit or a tool call is refused, read the reason and fix the work. Never skip hooks
(\`--no-verify\`), and never edit \`.glite/\`, \`.agents/\` or \`.git/\`.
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

## 1. Silent recon (\`basis: observed\`)
Inspect the repo first (structure, language, test runner, existing \`.glite/plan.json\` and \`.glite/plan.md\`). Follow the bundled ontology in [references/ontology.yaml](./references/ontology.yaml) (\`intent\`, \`action\`, \`epistemics\`, \`write_policy\`, \`surface area\`, \`signal\`, \`materiality\`, \`worth\`). Never ask the user anything the repo already answers.

## 2. Proportional epistemic interview (\`intent\`)
Close the 5 \`intent\` slots before slicing phases:
- **objective**: what changes and why
- **constraints**: stack, boundaries, compatibility, cost/time limits
- **success criteria**: concrete observable behavior (push back on vague goals like "fast" or "clean")
- **non-goals**: what is explicitly out of scope
- **mode**: \`build\` (pause at checkpoints for review) vs \`goal\` (unattended end-to-end)

**Questioning rules:**
- Only ask about \`basis: assumed\` choices with real **materiality** (decisions that change phase boundaries, \`surface area\`, files, or checks). Skip low-signal trivia.
- Scale depth to ambiguity: 0–1 rounds for small clear tasks, 2–3 tight rounds for larger or ambiguous work.
- Ask 1–3 focused questions per round (prefer \`ask_question\` when available) and **always lead with a \`(Recommended)\` default** so the user can accept or veto fast.

## 3. Vertical phase slicing (\`action\` + \`dependency.requires\`)
Slice into ordered, thin vertical phases mapped to \`action\` (\`preconditions\` → phase order by hard \`requires\`; \`expected effect\` → concise \`goal\` + \`files\`; \`verification\` → \`tests\` + \`check\`):
- Every \`check\` must turn \`modality: desired\` into \`actual\`/\`verified\` AND **fail when \`files\` are reverted while \`tests\` are kept**. For brand-new files, specify behavioral assertions (not just an import check).
- On 4+ phase plans in \`build\` mode, add \`"checkpoint": true\` at major surface-area boundaries so \`glite\` pauses with a full report for review. Omit checkpoints in unattended \`goal\` mode.

## 4. Transcribe \`.glite/plan.md\` (5 fixed sections)
Never leave interview decisions stranded in chat. Write \`.glite/plan.md\` (or \`<name>.plan.md\` if drafting outside \`.glite/\`) with these 5 concise sections:
1. **Worth & Objective** — 1–2 lines on what changes and why the lift is worth it.
2. **Decisions & Epistemics** — every interview answer logged as \`basis: confirmed\`, plus remaining \`basis: inferred\`/\`assumed\` choices marked explicitly so the user can veto them.
3. **Non-goals & Constraints** — explicit out-of-scope boundaries so fresh implementing agents don't drift.
4. **Design Substance** — concrete domain specs a human needs to judge before coding (schemas, maps/diagrams, state machines, API contracts).
5. **Checkpoint Guide** — table of every \`phase.id\` → what is observable/playable when it lands and what to verify at each checkpoint.

## 5. Validate and confirm (\`write_policy: confirm\`)
1. Validate both artifacts together via \`node .glite/glite.mjs validate <plan.json>\` (auto-checks sibling \`plan.md\`, or pass \`validate - --doc <plan.md>\`) and fix all errors/warnings — every \`phase.id\` in \`plan.json\` must appear in \`plan.md\`.
2. Show the user the \`Worth & Objective\` summary, any remaining \`basis: assumed\` items, the paired plan artifacts, and the exact commit step (initial \`git add -A && git commit -m "plan"\`, or \`GLITE_ALLOW_META=1 git commit -m "plan: ..."\` on an already-governed repo).
3. Wait for explicit confirmation. Never edit protected \`.glite/\` files on a governed repo or start implementing phases until the user approves and commits the plan.
`;

export function init(root, opts = {}) {
  const src = readFileSync(SELF);
  mkdirSync(join(root, '.glite'), { recursive: true });
  const local = join(root, '.glite', 'glite.mjs');
  if (resolve(SELF) !== resolve(local)) writeFileSync(local, src);
  // Keep the executed hook copy inside .git/glite/ so agy's workspace sandbox
  // prevents the agent from overwriting the hook runner via node -e / python -c.
  const hookRunner = join(stateDir(root), 'glite.mjs');
  if (resolve(SELF) !== resolve(hookRunner)) writeFileSync(hookRunner, src);
  if (!existsSync(join(root, PLAN))) {
    writeFileSync(join(root, PLAN), JSON.stringify({ phases: [{ id: 'first', goal: 'describe it', files: ['src/**'], tests: ['src/**/*.test.*'], check: 'npm test' }] }, null, 2) + '\n');
  }
  const gitHooks = ['pre-commit', 'commit-msg', 'post-commit', 'pre-push'];
  const hooksDir = join(gitDir(root), 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  if (!opts.force) {
    for (const h of gitHooks) {
      const f = join(hooksDir, h);
      if (existsSync(f)) {
        const cur = readFileSync(f, 'utf8');
        if (!cur.includes(HOOK_MARKER) && !cur.includes(`hook ${h} "$@"`)) {
          throw new Error(`refusing to overwrite existing git hook ${f}; back it up or pass --force`);
        }
      }
    }
  }
  // Absolute path to the sandbox-protected copy in .git/glite/: agy may resolve
  // relative hook commands against its launch dir.
  const cmd = `node ${JSON.stringify(hookRunner)} hook agy`;
  const gliteHooks = {
    SessionStart: [{ type: 'command', command: cmd, timeout: 30 }],
    PreInvocation: [{ type: 'command', command: cmd, timeout: 30 }],
    PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: cmd, timeout: 30 }] }],
    Stop: [{ type: 'command', command: cmd, timeout: 600 }],
  };
  mkdirSync(join(root, '.agents', 'skills', 'glite'), { recursive: true });
  mkdirSync(join(root, '.agents', 'skills', 'glite-status'), { recursive: true });
  mkdirSync(join(root, '.agents', 'skills', 'glite-plan', 'references'), { recursive: true });
  const hooksFile = join(root, '.agents', 'hooks.json');
  let existing = {};
  if (existsSync(hooksFile)) {
    try { existing = JSON.parse(readFileSync(hooksFile, 'utf8')); }
    catch { if (!opts.force) throw new Error(`refusing to overwrite invalid JSON in ${hooksFile}; fix it or pass --force`); }
  }
  writeFileSync(hooksFile, JSON.stringify({ ...existing, glite: gliteHooks }, null, 2) + '\n');
  writeFileSync(join(root, '.agents', 'skills', 'glite', 'SKILL.md'), SKILL);
  writeFileSync(join(root, '.agents', 'skills', 'glite-status', 'SKILL.md'), STATUS_SKILL);
  writeFileSync(join(root, '.agents', 'skills', 'glite-plan', 'SKILL.md'), PLAN_SKILL);
  writeFileSync(join(root, '.agents', 'skills', 'glite-plan', 'references', 'ontology.yaml'), PLAN_ONTOLOGY);
  for (const h of gitHooks) {
    const f = join(hooksDir, h);
    writeFileSync(f, `#!/bin/sh\n${HOOK_MARKER}\nexec node ${JSON.stringify(hookRunner)} hook ${h} "$@"\n`);
    chmodSync(f, 0o755);
  }
  return `glite set up in ${root}: ${PLAN}, .git/glite/glite.mjs, .agents/hooks.json, .agents/skills/{glite,glite-status,glite-plan}, git hooks (${gitHooks.join(', ')}).\nEdit the plan, then commit it yourself.`;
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
  if (cmd === 'validate') {
    const args = [sub, ...rest].filter(Boolean);
    let target = null, docPath = null;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--doc' && args[i + 1]) { docPath = args[++i]; continue; }
      if (!target) target = args[i];
    }
    const resolvedTarget = target === '-' ? null : target ? target : join(repoRoot(), PLAN);
    const text = target === '-' ? readStdin() : readFileSync(resolvedTarget, 'utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch (e) { console.error(`glite: invalid JSON: ${e.message}`); return 1; }
    const autoDoc = !docPath && resolvedTarget && /\.json$/i.test(resolvedTarget) ? resolvedTarget.replace(/\.json$/i, '.md') : null;
    const effectiveDoc = docPath ?? (autoDoc && existsSync(autoDoc) ? autoDoc : null);
    const docText = effectiveDoc ? readFileSync(effectiveDoc, 'utf8') : null;
    const res = validatePlan(parsed, { docText, checkDoc: Boolean(resolvedTarget || docPath) });
    for (const w of res.warnings) console.log(`WARN: ${w}`);
    for (const e of res.errors) console.error(`ERROR: ${e}`);
    console.log(res.ok ? `ok: valid plan (${parsed.phases.length} phase${parsed.phases.length === 1 ? '' : 's'}${effectiveDoc ? `, paired with ${effectiveDoc}` : ''})` : `NOT OK: ${res.errors.length} error(s)`);
    return res.ok ? 0 : 1;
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
  if (cmd === 'init') { console.log(init(root, { force: [sub, ...rest].includes('--force') })); return 0; }
  if (cmd === 'status' || !cmd) { console.log(routine(root) ?? 'no .glite/plan.json here'); return 0; }
  if (cmd === 'report') { console.log(report(root)); return 0; }
  if (cmd === 'prove') {
    const v = judge(root, baseTree(root), workTree(root));
    console.log([...(v.steps ?? []), `${v.ok ? 'ok' : 'NOT OK'}: ${v.reason}`].join('\n'));
    return v.ok ? 0 : 1;
  }
  console.error('usage: glite init | status | report | validate [file|-] [--doc file] | prove | hook <agy|pre-commit|commit-msg|post-commit|pre-push>');
  return 2;
}

const isMain = () => { try { return realpathSync(process.argv[1]) === realpathSync(SELF); } catch { return false; } };
if (process.argv[1] && isMain()) {
  // exitCode, not exit(): exit() can drop output still queued for a pipe.
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`glite: ${e.message}`); process.exitCode = 1; }
}
