# Matt Pocock's Skills (Pi Port)

Repo-scoped port of [mattpocock/skills](https://github.com/mattpocock/skills) adapted for **pi**'s mechanics:

- **Not loaded globally by default**: lives in `mattpocock-skills/` (outside `skills/`, which is symlinked to `~/.pi/agent/skills`), so these skills spend no global context tokens unless enabled in a repository — or opted in globally, see [Global opt-in](#global-opt-in).
- **Cheap when enabled**: `disable-model-invocation: true` on every phase command keeps the advertised surface small. The standard suite advertises only 11 of 27 skills (~1.1k tokens); the other 16 cost nothing until invoked via `/skill:name`.
- **No `Skill` tool indirection**:
  - Wrapper skills (`grill-me`, `grill-with-docs`) are self-contained with the `grilling` loop (and `domain-modeling` + `GLOSSARY-FORMAT.md`/`ADR-FORMAT.md` for `grill-with-docs`) inlined.
  - Orchestrator skills (`implement`, `implement-spec`, `improve-codebase-architecture`, `retro`, `tdd`, `triage`, `wayfinder`, `chief-of-staff`, `loop-me`, `setup-ts-deep-modules`, `writing-fragments`) use explicit relative `read` links (`[../tdd/SKILL.md](../tdd/SKILL.md)`, etc.) that resolve even when only the top-level skill is enabled.
- **Pi slash commands & session commands**: uses `/skill:<name>`, `/new`, `/compact`, and `~/.pi/agent/sessions/`.
- **Pi subagents**: fact-finding uses fresh-context `codemode` scripts (batched per round); full fresh-context subagents use `pi --no-session -p "<brief>"` (run in parallel via `codemode` `Promise.all`).
- **Agent Skills spec frontmatter**: valid YAML frontmatter, no `argument-hint` or Codex-only `agents/openai.yaml`, zero `[Skill warnings]`.

## Global opt-in

To make the standard suite available in **every** session, add the package to `~/.pi/agent/settings.json` instead of a repo's `.pi/settings.json`:

```json
{
  "packages": [
    "/absolute/path/to/mattpocock-skills"
  ]
}
```

Use an absolute path: only entries in `packages` add a source (a plain `skills` entry is an enable/disable *override* over already-discovered skills, not an extra directory). This ships `engineering/` + `productivity/` from `package.json`'s `pi.skills`; `in-progress/` and `misc/` are not included.

Measured cost of that opt-in: the `available_skills` block grows by **11 skills, ~1.1k tokens** per session. The 16 user-invoked skills (`implement`, `to-spec`, `grill-with-docs`, …) add zero. Toggle individual resources with `pi config` (Tab switches scope).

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
