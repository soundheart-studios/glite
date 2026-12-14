# Changelog

## v0.1.0 — 2026-12-14

First release. One file, no dependencies, Node 20+.

- **Phases with proof.** A plan of ordered phases; the agent can't touch a later phase's files, and a phase counts only when its test fails without the code and passes with it.
- **House rules (guardrails and ADRs).** Checked before the agent's edits and again at every commit.
- **Three agents.** Adapters for Antigravity (`agy`), Claude Code and Codex, plus plain `git`.
- **Checkpoints.** The agent pauses at phases you choose with a short brief, and the pause holds until you reply.
- **No early quitting.** Stop is refused while work is unfinished, with a limit, and is safe for subagents.
- **Plan drafts and a digest.** Draft a plan beside work in progress; `init` handles committed plans and linked worktrees.
