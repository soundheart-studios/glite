# Security

## Reporting a problem

Please don't open a public issue. Write to **dev@soundheart.io** with what you found and how to reproduce it. You'll hear back within a week.

Especially welcome: a way for an agent to edit a later phase's files, change the plan, the rules or glite's own hooks, commit a phase without real red-then-green proof, or stop with work unfinished when it shouldn't be able to.

## What glite guards, and what it doesn't

glite runs on your machine, inside the agent's hooks and git's. It is a guard against an agent drifting or cutting corners, not a sandbox: anyone with a shell in the repository, including an agent allowed to run arbitrary commands, can in principle work around local hooks. Keep the checks that must never be skipped in CI as well.
