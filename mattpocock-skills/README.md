# Matt Pocock's Skills (Pi Port)

Repo-scoped port of [mattpocock/skills](https://github.com/mattpocock/skills) adapted for **pi**'s mechanics:

- **Not loaded globally**: lives in `mattpocock-skills/` (outside `skills/`, which is symlinked to `~/.pi/agent/skills`), so these skills never spend global context tokens unless enabled in a repository.
- **No `Skill` tool indirection**:
  - Wrapper skills (`grill-me`, `grill-with-docs`) are self-contained with the `grilling` loop (and `domain-modeling` + `GLOSSARY-FORMAT.md`/`ADR-FORMAT.md` for `grill-with-docs`) inlined.
  - Orchestrator skills (`implement`, `implement-spec`, `improve-codebase-architecture`, `retro`, `tdd`, `triage`, `wayfinder`, `chief-of-staff`, `loop-me`, `setup-ts-deep-modules`, `writing-fragments`) use explicit relative `read` links (`[../tdd/SKILL.md](../tdd/SKILL.md)`, etc.) that resolve even when only the top-level skill is enabled.
- **Pi slash commands & session commands**: uses `/skill:<name>`, `/new`, `/compact`, and `~/.pi/agent/sessions/`.
- **Pi subagents**: fact-finding uses fresh-context `codemode` scripts (batched per round); full fresh-context subagents use `pi --no-session -p "<brief>"` (run in parallel via `codemode` `Promise.all`).
- **Agent Skills spec frontmatter**: valid YAML frontmatter, no `argument-hint` or Codex-only `agents/openai.yaml`, zero `[Skill warnings]`.

## Enabling in a Repository

Add only what you want to `<repo>/.pi/settings.json`:

### 1. Enable the standard suite (`engineering` + `productivity`, 27 skills)

```json
{
  "packages": [
    "~/Work/pi-coding-agent-skills/mattpocock-skills"
  ]
}
```

### 2. Enable specific buckets or individual skills

```json
{
  "skills": [
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/productivity/grill-me",
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/engineering/grill-with-docs",
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/engineering/tdd",
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/engineering/code-review"
  ]
}
```

### 3. Enable everything (including `in-progress` and `misc`, 39 skills)

```json
{
  "skills": [
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills"
  ]
}
```

## Buckets

- `skills/engineering/` (20 skills): `ask-matt`, `codebase-design`, `code-review`, `diagnosing-bugs`, `domain-modeling`, `grill-with-docs`, `implement`, `implement-spec`, `improve-codebase-architecture`, `pr`, `prototype`, `research`, `retro`, `setup-matt-pocock-skills`, `tdd`, `to-spec`, `to-tickets`, `triage`, `wayfinder`, `wizard`
- `skills/productivity/` (7 skills): `grill-me`, `grilling`, `handoff`, `teach`, `to-questionnaire`, `wait-what`, `writing-for-agents`
- `skills/in-progress/` (8 beta skills): `chief-of-staff`, `claude-handoff`, `loop-me`, `setup-ts-deep-modules`, `software-factory`, `writing-beats`, `writing-fragments`, `writing-shape`
- `skills/misc/` (4 utility skills): `git-guardrails-claude-code`, `migrate-to-shoehorn`, `scaffold-exercises`, `setup-pre-commit`
