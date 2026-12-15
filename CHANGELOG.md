# Changelog

## v0.2.0 — 2026-12-14

- **Windows support.** Checks and house rules run with Git for Windows' `sh` and Unix tools, found next to `git` even when they are not on PATH; a missing `sh` says to install Git for Windows. Tested on Windows 11 with Git's default install, and in CI on `windows-latest`.
- **PowerShell and cmd can't touch glite's files.** `Set-Content`, `Out-File`, `Remove-Item`, `Copy-Item`, `New-Item`, their aliases (`sc`, `ri`, …), `del`, `copy`, `.NET [IO.File]` writes and `$env:GLITE_ALLOW_META =` are refused on protected paths, as `rm` and `>` already were. `\` separators and any letter case count. This closed a gap on every OS, not only Windows.
- **All of `.git` is protected**, not just `.git/hooks` (`cd .git; …` no longer slips past).
- **House rules see PowerShell writes** at tool time (`Set-Content -Path src\db\q.sql` matches `src/db/**`).
- **Windows fixes:** `init` recognizes Claude Code worktrees, Codex hook approval is read from the right home folder, hook commands use `/` paths, guard scripts stay executable when applied from Windows, proof workspaces link folders as junctions, and short (8.3) path names like `C:\Users\RUNNER~1` resolve to the same repo.

## v0.1.0 — 2026-12-14

First release. One file, no dependencies, Node 20+.

- **Phases with proof.** A plan of ordered phases; the agent can't touch a later phase's files, and a phase counts only when its test fails without the code and passes with it.
- **House rules (guardrails and ADRs).** Checked before the agent's edits and again at every commit.
- **Three agents.** Adapters for Antigravity (`agy`), Claude Code and Codex, plus plain `git`.
- **Checkpoints.** The agent pauses at phases you choose with a short brief, and the pause holds until you reply.
- **No early quitting.** Stop is refused while work is unfinished, with a limit, and is safe for subagents.
- **Plan drafts and a digest.** Draft a plan beside work in progress; `init` handles committed plans and linked worktrees.
