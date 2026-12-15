# glite

**Keep AI coding agents honest, on your own machine.**

glite works with Antigravity (`agy`), Claude Code and Codex. You give it a plan and a few house rules; it makes sure the agent actually follows them, step by step, with proof. One file, no dependencies, no cloud, no CI needed.

---

## Why you'd want it

Coding agents are fast, but on longer jobs they cut corners:

- they **skip ahead** to the fun part,
- they write **tests that prove nothing** (`assert.ok(true)`),
- they **forget your decisions** once the conversation gets long,
- they **quietly undo things** you settled earlier ("all SQL lives in `src/db/`"),
- they **stop halfway** and say "done".

Asking nicely in a prompt doesn't fix this. glite doesn't ask, it checks.

## What glite does for you

| You get | How |
|---|---|
| **Work happens in order** | Your plan is a list of steps (phases). The agent can't touch a later step's files until the current one is done. |
| **"Done" means proven** | A step only counts when its test passes *with* the new code and fails *without* it. Fake tests are refused at commit. |
| **Your rules stick** | Write a rule once ("no SQL outside `src/db/`"). glite checks it before the agent's edits and again at every commit, in all three agents. |
| **The agent can't edit the referee** | The plan, the rules and glite's hooks are off-limits to the agent. Only you change them. |
| **You stay in the loop** | At checkpoints you choose, the agent pauses and gives you a 2-minute brief: what changed, how to try it, where to look. |
| **It doesn't quit early** | If the agent tries to stop with work unfinished, glite sends it back (with a limit, so it can't loop forever). |

---

## How it works, in one picture

```
 you                      the agent                         glite
 ───                      ─────────                         ─────
 plan the steps   ──►     works on the current step  ──►    checks every edit against
 + house rules                                              the plan and your rules
                          commits                    ──►    proves the step (test fails
                                                            without the code, passes with it)
 review at a      ◄──     pauses with a short brief  ◄──    checkpoint reached
 checkpoint, "go on"
```

Everything is recorded in plain git. There's no hidden state file to fiddle with.

---

## Quick start

**1. Install** (needs Node 20+ and git; macOS, Linux or Windows)

```sh
git clone git@github.com:soundheart-studios/glite.git
cd glite && npm link        # gives you a `glite` command
```

**2. Set it up in your project**

```sh
cd your-project
glite init
```

This adds glite's hooks for all three agents and for git. Your existing hooks and settings are kept.

**3. Make a plan, with the agent's help**

Open your agent in the project and run **`/glite-plan`**. It looks at your code, asks you a few short questions, and writes the plan. Want house rules too? Run **`/glite-guardrails`** (see below).

**4. Approve it**

```sh
glite apply-plan
```

Nothing is enforced until you run this. It's your sign-off.

**5. Let the agent work**

Start `agy`, `claude` or `codex` in the project and tell it to go. glite does the rest.

> **Using Codex?** Codex only runs a project's hooks after you approve them once. Open `codex` in the project and accept glite's hooks when asked. `glite guard list` tells you if this is still pending.

---

## House rules (guardrails)

Phases are about *this job*. Guardrails are rules that should hold *all the time*, like "SQL only lives in `src/db/`" or "tests never call the network".

**The easy way:** run `/glite-guardrails` in your agent. It reads your repo and asks seven short questions. Each one comes with the reason it's being asked, for example "How would you notice this rule was broken?" It then writes the rules for you to approve with `glite apply-plan`.

**What a rule looks like:**

```json
{ "id": "no-raw-sql",
  "rule": "No SQL strings outside src/db/",
  "strength": "must",
  "level": "hook",
  "on": ["tool", "commit"],
  "match": { "paths": ["src/**"], "exclude": ["src/db/**"] },
  "run": "node .glite/guards/no-raw-sql.mjs" }
```

**How strongly each rule is held** is something you pick, and glite is honest about it:

| Level | What it means |
|---|---|
| `prompt` | The agent is told the rule at the start of every session. |
| `skill` | The rule is written into one of the agent's skills. |
| `check` | Your script runs at every commit and push. |
| `hook` | Your script runs **before** the agent's edit happens, in every agent. |
| `sandbox` | The agent's own permission settings enforce it. |

If a "must" rule only lives in a prompt, glite marks it as a **gap**, so you know where you're relying on good behaviour.

**Your check script** is any command. glite tells it what the agent is about to do. Exit `0` to allow; exit anything else to refuse, and whatever you print becomes the reason the agent sees. Try a rule without an agent:

```sh
glite guard test no-raw-sql --path src/users.js --content 'const q = "SELECT 1"'
# deny: guard "no-raw-sql" refused: raw SQL outside src/db/ ...
```

Each rule can point to a short decision record (an ADR in `.glite/adr/`) explaining *why* it exists. These use the same format as gmod.

---

## Everyday commands

| Command | What it's for |
|---|---|
| `glite init` | Set glite up in a project |
| `glite apply-plan` | Approve a new or changed plan and rules |
| `glite report` | Where are we? Steps done, current step, proof commits |
| `glite guard list` | Your rules, their strength, any gaps, and which agents they reach |
| `glite guard test <rule> …` | Try one rule against a made-up edit |
| `glite validate` | Check the plan and rules for mistakes before approving |
| `glite uninstall` | Remove glite (keeps your plan and rules) |

In your agent:

| Command | What it's for |
|---|---|
| `/glite-plan` | Plan the work with you |
| `/glite-guardrails` | Turn your decisions into house rules |
| `/glite-review` | A 2-minute walkthrough of what changed |
| `/glite-status` | The progress table |

---

## Good to know

- **Changing the plan later:** run `/glite-plan` again. The agent writes a draft in `.glite/draft/`, and `glite apply-plan` swaps it in once you're happy.
- **Shell tricks:** glite sees files the agent writes with its editor, with `>`/`>>`/`tee`, with heredocs, and with PowerShell (`Set-Content`, `Out-File`, `Add-Content`, `New-Item`). Anything sneakier (a `cp`, a script) is still caught at commit.
- **Windows:** install [Git for Windows](https://git-scm.com/download/win). glite runs your checks and house rules with its `sh` and Unix tools, and finds them next to `git` even when they aren't on your PATH, so checks like `npm test` or `grep` work from PowerShell or cmd. PowerShell and cmd writes to glite's files are refused just like `rm` or `>`.
- **Existing git hooks:** glite chains alongside them, including `core.hooksPath` setups, and `glite uninstall` unchains cleanly.
- **Pushing changes to the plan or rules:** you'll need `GLITE_ALLOW_META=1` on the push as well as the commit. That's on purpose: it marks a human decision.
- **It's local:** a determined person with a shell can always get around local hooks. glite is there to keep agents honest, not to stop you.

---

## Reference

<details>
<summary><b>The plan file</b> (<code>.glite/plan.json</code>)</summary>

```json
{
  "phases": [
    { "id": "clamp",
      "goal": "clamp(x, lo, hi) limits x to [lo, hi]",
      "files": ["src/clamp.js"],
      "tests": ["test/clamp.test.js"],
      "check": "node --test test/clamp.test.js",
      "checkpoint": true }
  ],
  "link": ["node_modules"],
  "timeoutSec": 300
}
```

| Field | Meaning |
|---|---|
| `id`, `goal` | Name of the step and what it achieves |
| `files` | The code this step may change (globs) |
| `tests` | Its tests (globs) |
| `check` | Command that must fail without the code and pass with it |
| `checkpoint` | Pause for your review after this step |
| `link` | Folders shared into the proof sandbox (default `node_modules`) |
| `timeoutSec` | Time limit for each check (default 300) |

`.glite/plan.md` is the human side: decisions, non-goals and what to look at at each checkpoint. `/glite-plan` writes both.
</details>

<details>
<summary><b>Guardrail fields</b> (<code>.glite/guardrails.json</code>)</summary>

| Field | Meaning |
|---|---|
| `id`, `rule` | Short name and the rule in plain words |
| `strength` | `must` or `should` |
| `level` | `prompt`, `skill`, `check`, `hook` or `sandbox` |
| `adr` | The decision record behind it, e.g. `"0001"` |
| `detects` | How a break would be noticed |
| `lives_in` | Where a `prompt`/`skill`/`sandbox` rule is held |
| `run` | Command to run (`check`/`hook` only). Keep scripts in `.glite/guards/` so agents can't edit them |
| `on` | When to run: `tool` (before an edit), `commit`, `push` |
| `match` | `paths`, `exclude` (globs), `tools` (`write`, `shell`), `command` (regex). Unrelated edits start nothing |
| `fail` | `closed` (default: a crashing or slow script refuses) or `open` |
| `timeoutSec` | Default 10 |

ADRs are `.glite/adr/NNNN-slug.md`: frontmatter (`id`, `title`, `status`, `scope`, `supersedes`, `date`), then `## Context`, `## Decision` and `## Rules` with `- must:` / `- should:` lines.
</details>

<details>
<summary><b>What your check script receives</b></summary>

One JSON object on stdin, the same shape for every agent:

| Field | Meaning |
|---|---|
| `event` | `tool`, `commit` or `push` |
| `client` | `agy`, `claude`, `codex` or `git` |
| `tool` | `write` or `shell` (tool events) |
| `paths` | Files involved, with your `exclude` already removed |
| `writes` | `[{path, content}]`: what each file will contain, when visible (`content` is `null` if glite can't see it) |
| `command`, `input` | The shell command, and the agent's raw tool input |
| `phase` | The current step |
| `root` | Where to read files. At commit/push it's a clean copy of exactly what's being committed |
| `guard` | The rule being checked (`id`, `rule`, `adr`) |
</details>

<details>
<summary><b>What glite enforces, layer by layer</b></summary>

| Where | What happens |
|---|---|
| **Before each agent edit** (agy, Claude Code, Codex) | Refuses later-step files, glite's own files, hook-skipping tricks (`--no-verify`, `-c core.hooksPath`, history rewrites…), then runs your `hook` rules |
| **Session start** | Tells the agent the current step, its routine and your `prompt` rules |
| **When the agent tries to stop** | Sends it back if a step is unfinished; pauses once at checkpoints; gives up after 3 stuck tries (12 per step) |
| **git commit** | Proves the step, refuses changes to later steps or to the plan/rules, keeps finished steps passing, runs your `check` rules, stamps `Glite-Proof: <step>` |
| **git push** | Re-proves every pushed commit from scratch and runs your `push` rules (your local CI) |
</details>

<details>
<summary><b>All commands and flags</b></summary>

```
glite init [--clients agy,claude,codex|all] [--allow-nested] [--force]
glite apply-plan [file] [--doc file] [-m msg] [--no-commit]
glite uninstall [--purge]
glite status | report
glite digest [--last | --since <rev> | --phase <id>]
glite validate [file | -] [--doc file]
glite prove
glite guard [list]
glite guard test <id> [event.json | -] [--path f]... [--content t] [--command c] [--event tool|commit|push] [--tool write|shell]
```
</details>

---

## For contributors

```sh
npm test      # 53 tests: proofs, hooks, checkpoints, all three agents, guardrails, plan drafts, bypass attempts
```

[PLAN.md](./PLAN.md) has the design notes, what's been verified live in each agent, and how to re-run that validation. [ontology/](./ontology) holds the shared vocabulary the planning and guardrail interviews follow.

**Limits, honestly:** local hooks are strong guardrails, not a locked vault. Anyone with full shell access can get around them. The proof shows a test *depends on* the code, not that the test is thorough. `Glite-Proof` trailers are designed so a CI server could re-check them later.

## License

MIT. See [LICENSE](./LICENSE). To report a security problem, see [SECURITY.md](./SECURITY.md).
