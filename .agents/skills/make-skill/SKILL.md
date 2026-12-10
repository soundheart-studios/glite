---
name: make-skill
description: Create or refine an intentional Agent Skill (SKILL.md bundle) grounded in real workflows and paired with the bundled planning ontology (intent, epistemics, write_policy, surface area). Use whenever the user asks to create a skill, turn a workflow or correction into a skill, improve an existing SKILL.md, make a reusable slash command, or runs /make-skill.
---

# make-skill

Turn a concrete, recurring workflow into a lean, trigger-accurate `SKILL.md` bundle — never generate generic textbook filler.

## 1. Ground in reality first (`basis: observed`)
- Inspect the workspace, existing `.agents/skills/` (or `~/.agents/skills/`, `~/.claude/skills/`), and any transcript, script, or error log the user points to.
- Align with the bundled ontology in `ontology/model.yaml` and `ontology/lexicon.yaml` (`intent`, `action`, `epistemics`, `write_policy`, `surface area`, `signal`, `materiality`, `worth`).
- If the request is pure vibes with no concrete failure mode or repeatable sequence, ask for one real example or transcript before drafting.

## 2. Proportional epistemic interview (`intent`)
Close the 5 `intent` slots without asking what the repo already shows:
- **objective**: exact job the skill performs
- **constraints**: tools allowed, sandbox/permission limits, what the skill must *never* do
- **success criteria**: how you know the skill triggered and succeeded
- **non-goals**: adjacent tasks this skill must stay out of (prevents overtriggering)
- **surface area & scope**: workspace (`.agents/skills/<name>/`) vs global (`~/.agents/skills/` or `~/.claude/skills/`), and whether it needs `scripts/` or `references/`

Ask only `basis: assumed` choices with real **materiality**, 1–3 questions per round (prefer `ask_question`), always leading with a `(Recommended)` default.

## 3. Draft against the intentional rubric
Read [references/rubric.md](./references/rubric.md) and draft the bundle:
- **Frontmatter (`name`, `description`):** Put all trigger phrases, synonyms, and artifact cues in `description` (be slightly pushy to prevent undertriggering). Never bury "when to use" in the body.
- **Progressive disclosure:** Keep `SKILL.md` lean (<150 lines). Put schemas, templates, and rubrics in `references/`. Offload fragile validation or formatting to deterministic `scripts/`.
- **High intelligence, low context:** Omit generic engineering advice. Encode only project invariants, hard step ordering, and non-obvious failure modes.
- **Explicit write policy:** Mark which actions run freely (`read`, `validate`) vs require confirmation (`write_policy: confirm` for global/protected/external changes).

## 4. Define eval prompts and confirm (`write_policy: confirm`)
Before writing files (especially global skills):
1. Show a 1-line **worth** summary, the full `SKILL.md` draft, and any `scripts/` or `references/` files.
2. Provide **3–5 eval prompts** to test the skill:
   - 2 positive prompts (one explicit, one paraphrased without naming the skill)
   - 1 near-miss negative prompt (should *not* trigger)
   - 1 edge-case prompt (tests the skill's hardest guardrail)
3. Write the bundle only after user confirmation (or directly in workspace if the user already gave explicit `build` approval).
