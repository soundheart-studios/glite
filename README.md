# glite

**Local, CI-free phase enforcement and red-green test proofs for Antigravity (`agy`), Claude Code (`claude`), and OpenAI Codex (`codex`).**

One file ([glite.mjs](./glite.mjs)), zero dependencies, Node 20+.

---

## Why glite?

Markdown checklists are polite suggestions — on multi-step work, coding agents routinely skip ahead, write hollow tests (`assert.ok(true)`), drift past non-goals after compaction, or stop halfway through.

`glite` turns a plan into **locally enforced rails** for `agy`, Claude Code, and Codex CLI using two layers: git hooks and native client lifecycle hooks.

- **Real red-before-green proofs:** A commit is accepted only if the phase's `check` **passes** with the change, and **fails** in a throwaway `git worktree` when the phase's code files are reverted while keeping the new tests. Hollow tests and tests-without-code are refused automatically.
- **Strict phase order & regression guards:** Later-phase files cannot be edited or committed before the current phase is proven. Finished phases stay green (and editing a done phase's tests re-verifies they still fail without its code). State lives strictly in `Glite-Proof: <phase>` git commit trailers — no mutable state file to tamper with.
- **Compaction-proof human checkpoints & fresh-eyes visibility:** Mark key phases `"checkpoint": true` in `.glite/plan.json`. When a checkpoint lands, `glite` automatically pushes the git delta, a deterministic **surface-area digest** (exposed exports/routes, test names, dependency/config touches, and retroactive edits to done phases), and the matching `.glite/plan.md` rows & non-goals — then has a fresh read-only `research` subagent audit the diff before pausing with a 4-part **Checkpoint Brief** and exact `file:line` pointers so you can review in 2 minutes before saying `"go on"`.
- **Interactive planning built in (`/glite-plan`):** Instead of hand-writing JSON, run `/glite-plan` in `agy`. Gemini inspects the repo first, asks only high-signal questions with recommended defaults, writes paired `.glite/plan.json` (machine rails) + `.glite/plan.md` (human design spec, locked decisions, non-goals, checkpoint guide), and lints both before you commit.

---

## Install

Clone the repo and pick whichever setup you prefer (requires Node 20+ and Git):

```sh
git clone git@github.com:soundheart-studios/glite.git
cd glite
```

**Option A — Global `glite` command via `npm link` (recommended):**
```sh
npm link
```

**Option B — Symlink directly into `PATH` (no npm needed):**
```sh
chmod +x glite.mjs
mkdir -p ~/.local/bin
ln -sf "$PWD/glite.mjs" ~/.local/bin/glite
```

**Option C — Zero install:** just run `node /path/to/glite/glite.mjs <command>`.

---

## Quick Start (`agy`, `claude`, or `codex`)

1. **Initialize inside your git repository:**
   ```sh
   cd your-project
   glite init
   ```
   This installs `.glite/glite.mjs`, a sandbox-protected hook copy at `.git/glite/glite.mjs`, git hooks (`pre-commit`, `commit-msg`, `post-commit`, `pre-push`), client hooks for **all three CLIs** (`.agents/hooks.json` for `agy`, `.claude/settings.json` for Claude Code, `.codex/hooks.json` for Codex — merged non-destructively), and the skills (`glite`, `glite-plan`, `glite-status`, `glite-review`). Pass `--clients agy` / `--clients claude,codex` to limit which client configs are written.
   *(If your repo already has custom git hooks or uses `core.hooksPath`, `glite init` automatically chains alongside them without overwriting existing scripts, and `glite uninstall` cleanly unchains them.)*

2. **Create your plan** (either interactively or by hand):
   - **Interactive:** launch `agy` inside your repo and run `/glite-plan` to design and write `.glite/plan.json` + `.glite/plan.md` directly and validate them with `glite validate`. *(Until the initial plan is committed, `/glite-plan` can write `.glite/plan.{json,md}` directly while `glite` keeps `.git/`, `.agents/`, and `git commit` locked.)*
   - **By hand:** create `.glite/plan.json`:
     ```json
     {
       "phases": [
         {
           "id": "clamp",
           "goal": "clamp(x, lo, hi) limits x to [lo, hi]",
           "files": ["src/clamp.js"],
           "tests": ["test/clamp.test.js"],
           "check": "node --test test/clamp.test.js",
           "checkpoint": true
         }
       ],
       "link": ["node_modules"],
       "timeoutSec": 300
     }
     ```

3. **Approve and commit the plan yourself** (humans own the plan):
   ```sh
   glite apply-plan
   ```
   This validates `.glite/plan.json` (+ `.glite/plan.md`) and commits them so governance snaps active. *(To update an already-committed plan later, run `/glite-plan` — it drafts into `.glite/draft/` — then review and run `glite apply-plan` again. Or edit by hand and commit with `GLITE_ALLOW_META=1 git commit ...`.)*

4. **Launch `agy` in the repository root:**
   ```sh
   agy
   ```
   Antigravity loads `.agents/hooks.json` from the launch directory. Gemini automatically receives the current phase routine, mirrors phases in `update_steps`, proves each phase in order, pauses at checkpoints, and stamps `Glite-Proof: <phase>` commits.

---

## Commands & `agy` Slash Commands

| Command | Where | What it does |
|---|---|---|
| `glite init [--clients agy,claude,codex\|all] [--allow-nested] [--force]` | Terminal | Sets up `.glite/`, `.git/glite/`, git hooks (automatically chaining into existing/`core.hooksPath` hooks), client hooks (`.agents/`, `.claude/`, `.codex/`), and skills |
| `glite apply-plan [file] [-m msg] [--no-commit]` | Terminal | Validates and commits an initial plan (`.glite/plan.*`) or promotes a Day-2 draft (`.glite/draft/plan.*`) with `GLITE_ALLOW_META=1` |
| `glite uninstall [--purge]` | Terminal | Removes or unchains `glite` hooks, `.git/glite/`, `.agents` entries, and runner (keeps `plan.*` unless `--purge`) |
| `glite status` | Terminal | Prints phase list, current phase, and agent routine |
| `glite report` | Terminal or `!glite report` in `agy` | Instant read-only phase table, proof SHAs, and working-tree status |
| `glite digest [--last\|--since rev\|--phase id]` | Terminal or `!glite digest` in `agy` | Read-only surface-area digest from git: exposed exports/routes, test names, deps/config, and retroactive edits to done phases |
| `glite validate [file\|-] [--doc file]` | Terminal | Lints `plan.json` and cross-checks companion `plan.md` (phase IDs, non-goals, checkpoint review guidance) |
| `glite prove` | Terminal | Runs the commit-gate proof against the current working tree without committing |
| `/glite-plan` | `agy` | Epistemic planning interview → paired `.glite/plan.json` + `.glite/plan.md` |
| `/glite-status` | `agy` | Runs `glite report` and syncs `update_steps` |
| `/glite-review` | `agy` | Combines `glite digest` with a fresh-eyes `research` subagent audit into a 2-minute Comprehension Brief (`file:line` pointers + shortcuts) |
| `/make-skill` | `agy` (in this repo) | Intentional `SKILL.md` bundle creator grounded in `ontology/` |

---

## How Enforcement Works

| Layer | Hook | Rule |
|---|---|---|
| **Git** | `pre-commit` + `commit-msg` | Current phase must pass with the change and fail with its code reverted. Later-phase files are refused. Done phases cannot regress or have their tests hollowed out. `.glite/**` and `.agents/**` require `GLITE_ALLOW_META=1`. Trailer stamped via `git interpret-trailers` only on the judged tree. |
| **Git** | `post-commit` | Prints a 2-line milestone after each proven commit; at `"checkpoint": true` phases, pushes the git delta, `.glite/plan.md` slice rows & non-goals, and the 4-part Checkpoint Brief contract; prints the full report on completion. |
| **Git** | `pre-push` | Re-verifies every pushed commit from scratch (plan integrity, phase order, done-phase regressions, and every `Glite-Proof` commit). Acts as the local stand-in for CI. |
| **Antigravity (`agy`)** | `PreToolUse` | Blocks `--no-ver*`, `commit -n`, `push --force/-f`, `core.hooksPath`, `git -c`/`--config-env`, `GIT_*=`/`GLITE_*=` overrides, `update-index`, history rewrites, and writes to `.glite/`, `.agents/`, `.git/`, or later phases. Restricts `BypassSandbox` to single-line `git add/commit/push/status/log/diff/show` so `agy`'s sandbox protects `.git/hooks` and `.git/glite/glite.mjs`. |
| **Antigravity (`agy`)** | `Stop` | Keeps Gemini working until every phase is proven and committed, pausing once at each `"checkpoint": true` phase. Stops with a status report after 3 no-progress continuations or 12 per phase. |
| **Antigravity (`agy`)** | `SessionStart` / `PreInvocation` | Injects the current phase routine (and `.glite/plan.md` pointer) only when it changes. |

---

## Bundled Ontology & Skill Creation

This repository includes a lightweight planning ontology in [ontology/model.yaml](./ontology/model.yaml) and [ontology/lexicon.yaml](./ontology/lexicon.yaml) (defining `intent`, `action`, `epistemics`, `write_policy`, `surface area`, `signal`, `materiality`, and `worth`), plus a reusable `/make-skill` bundle in [.agents/skills/make-skill/](./.agents/skills/make-skill/SKILL.md). `glite init` bundles the planning subset directly into `.agents/skills/glite-plan/references/ontology.yaml` so initialized repositories stay self-contained.

---

## Running Tests & Self-Validation

```sh
npm test   # runs 33 unit tests covering proofs, hooks, checkpoints, digest/review, agy/claude/codex adapters, bootstrap/apply-plan, chaining, and bypass probes
```

See [PLAN.md](./PLAN.md) for the architecture notes, Antigravity hook contract findings, and live self-validation procedure.

---

## Limits

Local hooks are strong guardrails, not a remote CI server: anything running with full user shell access outside the sandbox can ultimately tamper with local git state. Revert-based proof also checks dependency on the change rather than semantic test completeness (for a brand-new file, even an import-only test fails when the file is deleted). `Glite-Proof` trailers are designed so a remote CI check can re-verify them later if needed.
