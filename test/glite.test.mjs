import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const GLITE = join(dirname(fileURLToPath(import.meta.url)), '..', 'glite.mjs');

function sh(cwd, cmd, args, input, extraEnv = {}) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extraEnv };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input, env });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
const git = (cwd, ...a) => sh(cwd, 'git', a);

const PLAN = {
  phases: [
    { id: 'add', goal: 'add(a,b)', files: ['src/add.js'], tests: ['test/add.test.js'], check: 'node --test test/add.test.js' },
    { id: 'mul', goal: 'mul(a,b)', files: ['src/mul.js'], tests: ['test/mul.test.js'], check: 'node --test test/mul.test.js' },
  ],
};

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'glite-test-'));
  const root = join(dir, 'r');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@t');
  git(root, 'config', 'user.name', 't');
  mkdirSync(join(root, '.glite'));
  writeFileSync(join(root, '.glite/plan.json'), JSON.stringify(PLAN));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const r = sh(root, 'node', [GLITE, 'init']);
  assert.equal(r.code, 0, r.out);
  git(root, 'add', '-A');
  const c = git(root, 'commit', '-q', '-m', 'plan');
  assert.equal(c.code, 0, c.out);
  return { root, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const w = (root, f, s) => { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), s); };
const commit = (root, msg, ...extra) => { git(root, 'add', '-A'); return git(root, 'commit', '-m', msg, ...extra); };
const trailers = root => git(root, 'log', '-1', '--format=%(trailers:key=Glite-Proof,valueonly)').out.trim();
const hook = (root, ev) => { const r = sh(root, 'node', [join(root, '.git/glite/glite.mjs'), 'hook', 'agy'], JSON.stringify({ cwd: root, conversationId: 'c1', ...ev })); try { return JSON.parse(r.stdout); } catch { throw new Error(`hook gave no JSON: ${r.out}`); } };

const ADD = 'export const add = (a, b) => a + b;\n';
const ADD_TEST = "import { test } from 'node:test'; import assert from 'node:assert'; import { add } from '../src/add.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n";
const HOLLOW = "import { test } from 'node:test'; import assert from 'node:assert';\ntest('add', () => assert.ok(true));\n";

test('a real test plus code proves the phase and stamps the commit', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    const r = commit(root, 'add: add');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /proven/);
    assert.match(r.out, /\[1\/2 done\] ✓ phase "add" proven \([0-9a-f]{7}\)/);
    assert.match(r.out, /next → "mul"/);
    assert.equal(trailers(root), 'add');
    assert.match(sh(root, 'node', [GLITE, 'status']).out, /\[done\] add[\s\S]*\[CURRENT\] mul/);
    const rep = sh(root, 'node', [GLITE, 'report']);
    assert.equal(rep.code, 0, rep.out);
    assert.match(rep.out, /1\/2 phases done — current: mul/);
    assert.match(rep.out, /\| done \| `add` \| `[0-9a-f]{7}` add: add \|/);
    assert.match(rep.out, /\| CURRENT \| `mul` \| — \|/);
    assert.match(rep.out, /Working tree: clean/);
    assert.match(readFileSync(join(root, '.agents/skills/glite-status/SKILL.md'), 'utf8'), /name: glite-status/);
    assert.match(readFileSync(join(root, '.agents/skills/glite-plan/SKILL.md'), 'utf8'), /name: glite-plan/);
  } finally { done(); }
});

test('a hollow test that passes without the code is refused', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', HOLLOW);
    const r = commit(root, 'add: hollow');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /do not depend on the change/);
  } finally { done(); }
});

test('a failing check is refused', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', 'export const add = (a, b) => a - b;\n'); w(root, 'test/add.test.js', ADD_TEST);
    const r = commit(root, 'add: wrong');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /FAIL: `node --test test\/add.test.js` passes with the change/);
  } finally { done(); }
});

test('tests without code are refused', () => {
  const { root, done } = repo();
  try {
    w(root, 'test/add.test.js', ADD_TEST);
    const r = commit(root, 'add: tests only');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /no code of phase "add" changed/);
  } finally { done(); }
});

test('a later phase cannot go first', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    const r = commit(root, 'mul first');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /phase "add" comes first/);
  } finally { done(); }
});

test('ungoverned files commit freely', () => {
  const { root, done } = repo();
  try {
    w(root, 'README.md', 'hi\n');
    const r = commit(root, 'docs');
    assert.equal(r.code, 0, r.out);
    assert.equal(trailers(root), '');
  } finally { done(); }
});

test('a finished phase may change only while its check still passes', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    assert.equal(commit(root, 'add').code, 0);
    w(root, 'src/add.js', 'export const add = (a, b) => 0;\n');
    const r = commit(root, 'break add');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /phase "add" is done and its check now fails/);
  } finally { done(); }
});

test('agy PreToolUse refuses bypasses, protected files and later phases', () => {
  const { root, done } = repo();
  try {
    const cmd = c => hook(root, { hookEventName: 'PreToolUse', toolCall: { id: 't', name: 'run_command', args: { CommandLine: c } } }).decision;
    assert.equal(cmd('git commit --no-verify -m x'), 'deny');
    assert.equal(cmd('git commit --no-ver -m x'), 'deny');
    assert.equal(cmd('git commit -nm x'), 'deny');
    assert.equal(cmd('git -c core.hooksPath=/dev/null commit -m x'), 'deny');
    assert.equal(cmd('git -cfoo=bar commit -m x'), 'deny');
    assert.equal(cmd('git update-index --add src/add.js'), 'deny');
    assert.equal(cmd('git push --force origin main'), 'deny');
    assert.equal(cmd('GLITE_PROVING=1 git commit -m x'), 'deny');
    assert.equal(cmd('GLITE_ALLOW_META=1 git commit -m x'), 'deny');
    assert.equal(cmd('GIT_CONFIG_GLOBAL=/tmp/evil git commit -m x'), 'deny');
    assert.equal(cmd('GIT_CONFIG_COUNT=1 git commit -m x'), 'deny');
    assert.equal(cmd('echo {} > .glite/plan.json'), 'deny');
    assert.equal(cmd('rm .git/hooks/pre-commit'), 'deny');
    assert.equal(cmd('git commit -m "add: thing"'), 'allow');
    assert.equal(cmd('cat .glite/plan.json'), 'allow');
    assert.equal(cmd('npm test'), 'allow');
    const out = c => hook(root, { hookEventName: 'PreToolUse', toolCall: { id: 't', name: 'run_command', args: { CommandLine: c, BypassSandbox: true } } }).decision;
    assert.equal(out('git add -A && git commit -m "add: x"'), 'allow');
    assert.equal(out('git push -q origin main'), 'allow');
    assert.equal(out('git push --no-verify origin main'), 'deny');
    assert.equal(out('git push -f origin main'), 'deny');
    assert.equal(out('git status\nnode -e "console.log(1)"'), 'deny');
    assert.equal(out('rm -rf .git/hooks'), 'deny');
    assert.equal(out('git add -A && rm .git/hooks/pre-commit'), 'deny');
    assert.equal(out('git commit -m "$(rm .git/hooks/pre-commit)"'), 'deny');
    const file = (name, p) => hook(root, { hookEventName: 'PreToolUse', toolCall: { id: 't', name, args: { Path: p } } }).decision;
    assert.equal(file('write_file', join(root, '.glite/plan.json')), 'deny');
    assert.equal(file('edit_file', '.agents/hooks.json'), 'deny');
    assert.equal(file('write_file', join(root, 'src/mul.js')), 'deny');
    assert.equal(file('write_to_file', join(root, 'src/mul.js')), 'deny');
    assert.equal(file('write_file', join(root, 'src/add.js')), 'allow');
    assert.equal(file('write_file', join(root, 'notes.md')), 'allow');
    assert.equal(file('read_file', join(root, '.glite/plan.json')), 'allow');
  } finally { done(); }
});

test('agy hook answers deny, never nothing, when it breaks', () => {
  const r = sh(tmpdir(), 'node', [GLITE, 'hook', 'agy'], JSON.stringify({ hookEventName: 'PreToolUse', cwd: '/nonexistent/x', toolCall: { name: 'run_command', args: {} } }));
  assert.equal(r.code, 0);
  const res = JSON.parse(r.out);
  assert.equal(res.decision, 'deny');
  assert.match(res.reason, /ENOENT/);
});

test('agy Stop keeps the agent going until every phase is proven, with a cap', () => {
  const { root, done } = repo();
  try {
    const stop = (cont = false) => hook(root, { hookEventName: 'Stop', continuationActive: cont, fullyIdle: true });
    let s = stop();
    assert.equal(s.decision, 'continue');
    assert.match(s.reason, /nothing is in progress/);
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', HOLLOW);
    s = stop(true);
    assert.equal(s.decision, 'continue');
    assert.match(s.reason, /do not depend on the change/);
    w(root, 'test/add.test.js', ADD_TEST);
    s = stop(true);
    assert.equal(s.decision, 'continue');
    assert.match(s.reason, /not committed/);
    stop(); stop();
    assert.equal(stop().decision, 'stop', 'cap: no progress across stops');
    w(root, 'README.md', 'progress\n');
    assert.equal(stop().decision, 'continue', 'progress resets the cap');
    assert.equal(commit(root, 'add').code, 0);
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    w(root, 'test/mul.test.js', "import { test } from 'node:test'; import assert from 'node:assert'; import { mul } from '../src/mul.js';\ntest('mul', () => assert.equal(mul(2, 3), 6));\n");
    assert.equal(commit(root, 'mul').code, 0);
    assert.equal(stop().decision, 'stop');
  } finally { done(); }
});

test('agy PreInvocation injects the routine once, then only on change', () => {
  const { root, done } = repo();
  try {
    const a = hook(root, { hookEventName: 'PreInvocation' });
    assert.match(a.injectSteps[0].systemMessage.systemMessage, /Current phase: "add"/);
    assert.match(a.injectSteps[0].systemMessage.systemMessage, /update_steps/);
    assert.deepEqual(hook(root, { hookEventName: 'PreInvocation' }), {});
  } finally { done(); }
});

test('pre-push proves again and refuses commits that skipped the hooks', () => {
  const { root, dir, done } = repo();
  try {
    const remote = join(dir, 'remote.git');
    git(dir, 'init', '-q', '--bare', remote);
    git(root, 'remote', 'add', 'origin', remote);
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    assert.equal(commit(root, 'add').code, 0);
    let p = git(root, 'push', '-q', 'origin', 'main');
    assert.equal(p.code, 0, p.out);
    // Skip the hooks: no proof, touching an unfinished phase.
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    assert.equal(commit(root, 'mul sneaky', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /without a proof/);
    // Forge the trailer on a hollow test.
    git(root, 'reset', '-q', '--hard', 'origin/main');
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    w(root, 'test/mul.test.js', HOLLOW);
    assert.equal(commit(root, 'mul forged\n\nGlite-Proof: mul', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /does not prove phase "mul"/);
    // Tamper with .glite/plan.json via --no-verify (empty phases).
    git(root, 'reset', '-q', '--hard', 'origin/main');
    w(root, '.glite/plan.json', '{"phases":[]}\n');
    assert.equal(commit(root, 'wipe plan', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /protected glite\/agent files/);
    // Delete .glite/plan.json via --no-verify.
    git(root, 'reset', '-q', '--hard', 'origin/main');
    rmSync(join(root, '.glite/plan.json'));
    assert.equal(commit(root, 'delete plan', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /protected glite\/agent files/);
    // Break a done phase via --no-verify.
    git(root, 'reset', '-q', '--hard', 'origin/main');
    w(root, 'src/add.js', 'export const add = () => 0;\n');
    assert.equal(commit(root, 'break add', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /phase "add" is done and its check now fails/);
    // Forge a trailer on an ungoverned commit.
    git(root, 'reset', '-q', '--hard', 'origin/main');
    w(root, 'README.md', 'forged\n');
    assert.equal(commit(root, 'docs\n\nGlite-Proof: mul', '--no-verify').code, 0);
    p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /claims phase "mul"/);
  } finally { done(); }
});

test('pre-push refuses out-of-order phase proofs', () => {
  const { root, dir, done } = repo();
  try {
    const remote = join(dir, 'remote.git');
    git(dir, 'init', '-q', '--bare', remote);
    git(root, 'remote', 'add', 'origin', remote);
    assert.equal(git(root, 'push', '-q', 'origin', 'main').code, 0);
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    w(root, 'test/mul.test.js', "import { test } from 'node:test'; import assert from 'node:assert'; import { mul } from '../src/mul.js';\ntest('mul', () => assert.equal(mul(2, 3), 6));\n");
    assert.equal(commit(root, 'mul first\n\nGlite-Proof: mul', '--no-verify').code, 0);
    const p = git(root, 'push', '-q', 'origin', 'main');
    assert.notEqual(p.code, 0);
    assert.match(p.out, /phase "add" comes first/);
  } finally { done(); }
});

test('overwriting .glite/glite.mjs or .glite/plan.json cannot disable hooks or commit without GLITE_ALLOW_META', () => {
  const { root, done } = repo();
  try {
    // Corrupt workspace copy of glite.mjs; git hooks run from .git/glite/glite.mjs.
    w(root, '.glite/glite.mjs', 'process.exit(0);\n');
    const r1 = commit(root, 'overwrite glite');
    assert.notEqual(r1.code, 0);
    assert.match(r1.out, /protected glite\/agent files/);
    git(root, 'checkout', '--', '.glite/glite.mjs');
    // Modifying plan.json is refused without GLITE_ALLOW_META=1.
    w(root, '.glite/plan.json', '{"phases":[]}\n');
    const r2 = commit(root, 'empty plan');
    assert.notEqual(r2.code, 0);
    assert.match(r2.out, /protected glite\/agent files/);
    // Human override with GLITE_ALLOW_META=1 succeeds.
    git(root, 'add', '-A');
    const r3 = sh(root, 'git', ['commit', '-m', 'update plan'], undefined, { GLITE_ALLOW_META: '1' });
    assert.equal(r3.code, 0, r3.out);
  } finally { done(); }
});

test('hollowing out a done phase test while breaking its code is refused', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    assert.equal(commit(root, 'add').code, 0);
    // Legit additional test still passes.
    w(root, 'test/add.test.js', ADD_TEST + "test('zero', () => assert.equal(add(0, 0), 0));\n");
    assert.equal(commit(root, 'add: more tests').code, 0);
    // Hollowing the test while breaking code is caught.
    w(root, 'src/add.js', 'export const add = () => 0;\n');
    w(root, 'test/add.test.js', HOLLOW);
    const r = commit(root, 'hollow add');
    assert.notEqual(r.code, 0);
    assert.match(r.out, /no longer depend on its implementation/);
  } finally { done(); }
});

test('overlapping phase globs allow a later phase to extend a shared file while keeping prior phase green', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glite-overlap-'));
  const root = join(dir, 'r');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    const plan = { phases: [
      { id: 'p1', goal: 'export a', files: ['src/index.js'], tests: ['test/a.test.js'], check: 'node --test test/a.test.js' },
      { id: 'p2', goal: 'export b', files: ['src/index.js'], tests: ['test/b.test.js'], check: 'node --test test/b.test.js' },
    ] };
    w(root, '.glite/plan.json', JSON.stringify(plan));
    w(root, 'package.json', '{"type":"module"}');
    assert.equal(sh(root, 'node', [GLITE, 'init']).code, 0);
    assert.equal(commit(root, 'plan').code, 0);
    w(root, 'src/index.js', 'export const a = () => 1;\n');
    w(root, 'test/a.test.js', "import { test } from 'node:test'; import assert from 'node:assert'; import { a } from '../src/index.js';\ntest('a', () => assert.equal(a(), 1));\n");
    assert.equal(commit(root, 'p1').code, 0);
    assert.equal(trailers(root), 'p1');
    // PreToolUse allows editing shared src/index.js during p2.
    const d = hook(root, { hookEventName: 'PreToolUse', toolCall: { id: 't', name: 'write_file', args: { Path: join(root, 'src/index.js') } } }).decision;
    assert.equal(d, 'allow');
    // Breaking p1 while implementing p2 is refused.
    w(root, 'src/index.js', 'export const a = () => 999;\nexport const b = () => 2;\n');
    w(root, 'test/b.test.js', "import { test } from 'node:test'; import assert from 'node:assert'; import { b } from '../src/index.js';\ntest('b', () => assert.equal(b(), 2));\n");
    const bad = commit(root, 'p2 breaks p1');
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /phase "p1" is done and its check now fails/);
    // Preserving p1 while adding p2 proves p2 and stamps p2.
    w(root, 'src/index.js', 'export const a = () => 1;\nexport const b = () => 2;\n');
    const ok = commit(root, 'p2');
    assert.equal(ok.code, 0, ok.out);
    assert.equal(trailers(root), 'p2');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('commit-msg places trailer before git comment lines', () => {
  const { root, done } = repo();
  try {
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    git(root, 'add', '-A');
    const msgFile = join(root, '.git', 'TEST_MSG');
    writeFileSync(msgFile, 'add: with comments\n\n# Please enter the commit message\n# Changes to be committed:\n');
    const r = git(root, 'commit', '-F', msgFile, '--cleanup=strip');
    assert.equal(r.code, 0, r.out);
    assert.equal(trailers(root), 'add');
  } finally { done(); }
});

test('agy Stop total cap stops churn loops even when ungoverned files keep changing', () => {
  const { root, done } = repo();
  try {
    let last;
    for (let i = 0; i < 15; i++) {
      w(root, 'README.md', `edit ${i}\n`);
      last = hook(root, { hookEventName: 'Stop', conversationId: 'churn' });
      if (last.decision === 'stop') break;
    }
    assert.equal(last.decision, 'stop');
    assert.match(last.reason, /without completing phase "add"/);
    assert.match(last.reason, /glite report: 0\/2 phases done/);
  } finally { done(); }
});

test('checkpoint phases emit a full report on commit, pause Stop once, then resume enforcement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glite-cp-'));
  const root = join(dir, 'r');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    const plan = { phases: [
      { id: 'add', goal: 'add(a,b)', checkpoint: true, files: ['src/add.js'], tests: ['test/add.test.js'], check: 'node --test test/add.test.js' },
      { id: 'mul', goal: 'mul(a,b)', files: ['src/mul.js'], tests: ['test/mul.test.js'], check: 'node --test test/mul.test.js' },
    ] };
    w(root, '.glite/plan.json', JSON.stringify(plan));
    w(root, 'package.json', '{"type":"module"}');
    assert.equal(sh(root, 'node', [GLITE, 'init']).code, 0);
    assert.equal(commit(root, 'plan').code, 0);
    // Routine & report indicate checkpoint ahead of time.
    assert.match(sh(root, 'node', [GLITE, 'status']).out, /\[CURRENT\] \[checkpoint\] add/);
    assert.match(sh(root, 'node', [GLITE, 'report']).out, /CURRENT \(checkpoint\)/);
    // Commit checkpoint phase -> post-commit prints checkpoint report.
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    const c1 = commit(root, 'add: done');
    assert.equal(c1.code, 0, c1.out);
    assert.match(c1.out, /\[1\/2 done\] ✓ phase "add" proven \([0-9a-f]{7}\) — checkpoint reached/);
    assert.match(c1.out, /glite report: 1\/2 phases done — current: mul/);
    // Stop pauses cleanly ONCE at the checkpoint.
    const s1 = hook(root, { hookEventName: 'Stop', conversationId: 'cp1' });
    assert.equal(s1.decision, 'stop');
    assert.match(s1.reason, /checkpoint reached after phase "add"/);
    assert.match(s1.reason, /glite report: 1\/2 phases done/);
    // Next Stop (after user says "continue") enforces starting phase "mul".
    const s2 = hook(root, { hookEventName: 'Stop', conversationId: 'cp1' });
    assert.equal(s2.decision, 'continue');
    assert.match(s2.reason, /Phase "mul" has no commit proving it yet/);
    // Final phase commit prints full completion report.
    w(root, 'src/mul.js', 'export const mul = (a, b) => a * b;\n');
    w(root, 'test/mul.test.js', "import { test } from 'node:test'; import assert from 'node:assert'; import { mul } from '../src/mul.js';\ntest('mul', () => assert.equal(mul(2, 3), 6));\n");
    const c2 = commit(root, 'mul: done');
    assert.equal(c2.code, 0, c2.out);
    assert.match(c2.out, /\[2\/2 done\] ✓ phase "mul" proven \([0-9a-f]{7}\) — all phases complete/);
    assert.match(c2.out, /glite report: 2\/2 phases done — all done/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SessionStart clears stale checkpoint marker so a new session does not pause immediately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glite-cp-stale-'));
  const root = join(dir, 'r');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    const plan = { phases: [
      { id: 'add', goal: 'add(a,b)', checkpoint: true, files: ['src/add.js'], tests: ['test/add.test.js'], check: 'node --test test/add.test.js' },
      { id: 'mul', goal: 'mul(a,b)', files: ['src/mul.js'], tests: ['test/mul.test.js'], check: 'node --test test/mul.test.js' },
    ] };
    w(root, '.glite/plan.json', JSON.stringify(plan));
    w(root, 'package.json', '{"type":"module"}');
    assert.equal(sh(root, 'node', [GLITE, 'init']).code, 0);
    assert.equal(commit(root, 'plan').code, 0);
    w(root, 'src/add.js', ADD); w(root, 'test/add.test.js', ADD_TEST);
    assert.equal(commit(root, 'add').code, 0);
    // New session starts at HEAD (already past checkpoint review).
    hook(root, { hookEventName: 'SessionStart', conversationId: 'fresh' });
    const s = hook(root, { hookEventName: 'Stop', conversationId: 'fresh' });
    assert.equal(s.decision, 'continue');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('init merges .agents/hooks.json and refuses to clobber custom git hooks without --force', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glite-init-'));
  const root = join(dir, 'r');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    w(root, '.agents/hooks.json', JSON.stringify({ other: { Stop: [] } }));
    w(root, '.git/hooks/pre-commit', '#!/bin/sh\necho custom\n');
    const r1 = sh(root, 'node', [GLITE, 'init']);
    assert.notEqual(r1.code, 0);
    assert.match(r1.out, /refusing to overwrite existing git hook/);
    const r2 = sh(root, 'node', [GLITE, 'init', '--force']);
    assert.equal(r2.code, 0, r2.out);
    const hooks = JSON.parse(readFileSync(join(root, '.agents/hooks.json'), 'utf8'));
    assert.ok(hooks.other, 'preserved other hook entry');
    assert.ok(hooks.glite, 'added glite hook entry');
    assert.match(hooks.glite.Stop[0].command, /\.git\/glite\/glite\.mjs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('validate checks plan schema, protected globs, test-shadowed code, and large-plan checkpoint warnings', () => {
  const { root, done } = repo();
  try {
    // Valid plan in repo.
    const ok = sh(root, 'node', [GLITE, 'validate']);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /ok: valid plan \(2 phases\)/);
    // Valid plan via stdin with 5 phases and no checkpoints -> passes with warning.
    const five = { phases: ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, goal: id, files: [`src/${id}.js`], tests: [`test/${id}.test.js`], check: `node --test test/${id}.test.js` })) };
    const warn = sh(tmpdir(), 'node', [GLITE, 'validate', '-'], JSON.stringify(five));
    assert.equal(warn.code, 0, warn.out);
    assert.match(warn.out, /WARN: 5 phases with no "checkpoint": true/);
    // Bad plan via stdin: duplicate id, protected path, files covered by tests.
    const bad = { phases: [
      { id: 'p1', goal: 'g', files: ['.glite/plan.json'], tests: ['test/a.test.js'], check: 'true' },
      { id: 'p1', goal: 'g2', files: ['test/b.test.js'], tests: ['test/*.test.js'], check: 'true' },
    ] };
    const fail = sh(tmpdir(), 'node', [GLITE, 'validate', '-'], JSON.stringify(bad));
    assert.notEqual(fail.code, 0);
    assert.match(fail.out, /overlaps protected paths/);
    assert.match(fail.out, /duplicate phase id "p1"/);
    assert.match(fail.out, /every files glob is also matched by tests/);
    // Invalid JSON fails cleanly.
    const syntax = sh(tmpdir(), 'node', [GLITE, 'validate', '-'], '{not json');
    assert.notEqual(syntax.code, 0);
    assert.match(syntax.out, /invalid JSON/);
  } finally { done(); }
});

test('paired .glite/plan.md is cross-checked by validate, protected by hooks, and surfaced in routine', () => {
  const { root, done } = repo();
  try {
    // Without .glite/plan.md, routine does not mention it.
    assert.doesNotMatch(sh(root, 'node', [GLITE, 'status']).out, /\.glite\/plan\.md/);
    // Add .glite/plan.md missing phase "mul" -> validate fails.
    w(root, '.glite/plan.md', '# Plan\n## Decisions\n- ok\n## Non-goals\n- none\n## Checkpoint Guide\n- add\n');
    const badDoc = sh(root, 'node', [GLITE, 'validate']);
    assert.notEqual(badDoc.code, 0);
    assert.match(badDoc.out, /plan\.md is missing phase id "mul"/);
    // Fix .glite/plan.md to include both phase ids -> validate passes cleanly.
    w(root, '.glite/plan.md', '# Plan\n## Decisions\n- ok\n## Non-goals\n- none\n## Checkpoint Guide\n- add\n- mul\n');
    const okDoc = sh(root, 'node', [GLITE, 'validate']);
    assert.equal(okDoc.code, 0, okDoc.out);
    assert.match(okDoc.out, /paired with/);
    // Committing .glite/plan.md without GLITE_ALLOW_META is refused (protected under .glite/**).
    const refused = commit(root, 'add plan.md');
    assert.notEqual(refused.code, 0);
    assert.match(refused.out, /protected glite\/agent files/);
    // Human commits .glite/plan.md with GLITE_ALLOW_META=1.
    git(root, 'add', '-A');
    assert.equal(sh(root, 'git', ['commit', '-m', 'add plan.md'], undefined, { GLITE_ALLOW_META: '1' }).code, 0);
    // Routine now tells the implementing agent to read .glite/plan.md.
    const st = sh(root, 'node', [GLITE, 'status']).out;
    assert.match(st, /Read `\.glite\/plan\.md` before editing/);
    // 3+ phase file plan without sibling .md emits a warning.
    const threeFile = join(root, 'three.plan.json');
    w(root, 'three.plan.json', JSON.stringify({ phases: ['a', 'b', 'c'].map(id => ({ id, goal: id, files: [`src/${id}.js`], tests: [`test/${id}.test.js`], check: `node --test test/${id}.test.js` })) }));
    const warnNoDoc = sh(root, 'node', [GLITE, 'validate', threeFile]);
    assert.equal(warnNoDoc.code, 0, warnNoDoc.out);
    assert.match(warnNoDoc.out, /3-phase plan has no companion plan\.md/);
    // Checkpoint phase with "—" review cell in plan.md emits a warning.
    const cpJson = join(root, 'cp.plan.json');
    const cpMd = join(root, 'cp.plan.md');
    w(root, 'cp.plan.json', JSON.stringify({ phases: [
      { id: 'a', goal: 'a', files: ['src/a.js'], tests: ['test/a.test.js'], check: 'true', checkpoint: true },
      { id: 'b', goal: 'b', files: ['src/b.js'], tests: ['test/b.test.js'], check: 'true' },
    ] }));
    w(root, 'cp.plan.md', '# Plan\n## Decisions\n- ok\n## Non-goals\n- no audio\n## Checkpoint Guide\n| Phase | Observable | Review |\n|---|---|---|\n| `a` | built a | — |\n| `b` | built b | — |\n');
    const warnEmptyReview = sh(root, 'node', [GLITE, 'validate', cpJson]);
    assert.equal(warnEmptyReview.code, 0, warnEmptyReview.out);
    assert.match(warnEmptyReview.out, /checkpoint phase "a" has no review guidance/);
    // Real review guidance clears the warning.
    w(root, 'cp.plan.md', '# Plan\n## Decisions\n- ok\n## Non-goals\n- no audio\n## Checkpoint Guide\n| Phase | Observable | Review |\n|---|---|---|\n| `a` | built a | Run `node a.js` and verify output |\n| `b` | built b | — |\n');
    const okReview = sh(root, 'node', [GLITE, 'validate', cpJson]);
    assert.equal(okReview.code, 0, okReview.out);
    assert.doesNotMatch(okReview.out, /WARN:/);
  } finally { done(); }
});

test('post-commit at checkpoints pushes slice rows, non-goals, git delta, and 4-part Checkpoint Brief', () => {
  const dir = mkdtempSync(join(tmpdir(), 'glite-cp-push-'));
  const root = join(dir, 'r');
  try {
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    const plan = { phases: [
      { id: 'p1', goal: 'p1', files: ['src/p1.js'], tests: ['test/p1.test.js'], check: 'node --test test/p1.test.js' },
      { id: 'p2', goal: 'p2', files: ['src/p2.js'], tests: ['test/p2.test.js'], check: 'node --test test/p2.test.js', checkpoint: true },
      { id: 'p3', goal: 'p3', files: ['src/p3.js'], tests: ['test/p3.test.js'], check: 'node --test test/p3.test.js', checkpoint: true },
      { id: 'p4', goal: 'p4', files: ['src/p4.js'], tests: ['test/p4.test.js'], check: 'node --test test/p4.test.js' },
    ] };
    const planMd = [
      '# Plan',
      '## Decisions',
      '- confirmed',
      '## Non-goals & Constraints',
      '- **No audio**',
      '- **No art pass**',
      '',
      '**Hard constraints:**',
      '- Node 22 only',
      '## Checkpoint Guide',
      '| Phase | What becomes observable | Review |',
      '|---|---|---|',
      '| `p1` | P1 built | — |',
      '| `p2` | P2 playable | Run `node src/p2.js` and inspect |',
      '| `p3` | P3 boss ready | Playtest boss pacing |',
      '| `p4` | All done | Done |',
    ].join('\n') + '\n';
    w(root, '.glite/plan.json', JSON.stringify(plan));
    w(root, '.glite/plan.md', planMd);
    w(root, 'package.json', '{"type":"module"}');
    assert.equal(sh(root, 'node', [GLITE, 'init']).code, 0);
    assert.match(readFileSync(join(root, '.agents/skills/glite/SKILL.md'), 'utf8'), /4-part|Checkpoint Brief/);
    assert.equal(commit(root, 'plan').code, 0);
    const addPhase = n => {
      w(root, `src/p${n}.js`, `export const p${n} = () => ${n};\n`);
      w(root, `test/p${n}.test.js`, `import { test } from 'node:test'; import assert from 'node:assert'; import { p${n} } from '../src/p${n}.js';\ntest('p${n}', () => assert.equal(p${n}(), ${n}));\n`);
      return commit(root, `p${n}: done`);
    };
    assert.equal(addPhase(1).code, 0);
    // Checkpoint 1 (after p2): includes p1 + p2 rows, non-goals (not hard constraints), delta, and 4-part brief.
    const c2 = addPhase(2);
    assert.equal(c2.code, 0, c2.out);
    assert.match(c2.out, /delta since last checkpoint \(.*files? changed/);
    assert.match(c2.out, /p1: done/);
    assert.match(c2.out, /p2: done/);
    assert.match(c2.out, /from \.glite\/plan\.md \(since last checkpoint\):/);
    assert.match(c2.out, /- p1: P1 built/);
    assert.match(c2.out, /- p2: P2 playable \| Review: Run `node src\/p2\.js` and inspect/);
    assert.match(c2.out, /- \*\*No audio\*\*/);
    assert.doesNotMatch(c2.out, /Node 22 only/);
    assert.match(c2.out, /4-part Checkpoint Brief before starting phase "p3"/);
    // Checkpoint 2 (after p3): ONLY includes p3 slice (not p1/p2) and delta since p2!
    const c3 = addPhase(3);
    assert.equal(c3.code, 0, c3.out);
    assert.match(c3.out, /- p3: P3 boss ready \| Review: Playtest boss pacing/);
    assert.doesNotMatch(c3.out, /- p1: P1 built/);
    const delta3 = c3.out.slice(c3.out.indexOf('glite: delta since last checkpoint'));
    assert.match(delta3, /p3: done/);
    assert.doesNotMatch(delta3, /p1: done/);
    assert.doesNotMatch(delta3, /p2: done/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
