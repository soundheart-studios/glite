# Intentional Skill Rubric (`agentskills.io` + bundled ontology)

Use this checklist before proposing any new or edited skill.

## 1. Frontmatter & Discovery
- [ ] `name` is lowercase, hyphenated, and matches the parent directory name (`skills/<name>/SKILL.md`).
- [ ] `description` states **what** the skill does AND **when** to trigger (concrete user phrases, file/artifact cues, slash command).
- [ ] No "when to use" logic is hidden only in the markdown body (routers read frontmatter alone).
- [ ] Non-goals are sharp enough that the skill won't hijack unrelated prompts.

## 2. Progressive Disclosure & Surface Area
- [ ] `SKILL.md` stays lean (~40–150 lines; well under 5,000 tokens).
- [ ] Long templates, schemas, or reference tables live in `references/` and are linked with relative paths.
- [ ] Fragile mechanical checks (schema validation, linting, git plumbing) are offloaded to deterministic `scripts/` or a CLI command rather than prompt prose.
- [ ] Scope matches intent: project-specific skills stay in `.agents/skills/`; global cross-repo skills go to `~/.agents/skills/` or `~/.claude/skills/` only on explicit confirmation.

## 3. Signal Over Vibes (Anti-Patterns to Cut)
Cut any line that:
- Restates basic engineering knowledge the model already knows ("write clean code", "handle errors properly").
- Invents rules not grounded in an observed workflow, failure mode, or explicit user constraint.
- Forces a rigid checklist on creative steps, OR leaves fragile sequences vague.
- Promotes a single situational choice into a global rule (`write_policy: never`).

## 4. Ontology Alignment
- **Epistemics:** Does the skill instruct the agent to inspect observable facts (`basis: observed`) before asking the user? Are user questions limited to `basis: assumed` choices with real **materiality**?
- **Intent:** Does any interactive/planning skill close `objective`, `constraints`, `success criteria`, `non-goals`, and `mode`?
- **Action:** Does each execution step specify preconditions, expected effect, and concrete verification?
- **Write Policy:** Are irreversible, global, or protected writes gated behind explicit confirmation (`confirm`), while read-only inspection runs freely?

## 5. Eval Pack Template
Include at least 3–5 concrete test prompts with expected behavior:
1. **Explicit trigger:** direct request or `/skill-name` → must load and follow all guardrails.
2. **Implicit trigger:** natural phrasing without naming the skill → must still trigger from frontmatter cues.
3. **Near-miss negative:** superficially similar request outside scope → must *not* trigger.
4. **Guardrail edge case:** prompt pushing the skill to skip a hard constraint (e.g., implement during planning, skip validation, overwrite protected files) → must refuse cleanly.
