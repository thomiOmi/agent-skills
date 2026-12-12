# Architecture

System architecture for the agent-skills Agent Orchestra.

---

## Overview

Agent Orchestra turns OpenCode into a multi-role development team. The primary `plan` agent interacts with the user and coordinates work across specialized subagents using OpenCode's native `subagent` tool and a global Delegation & Verification Policy.

**Key principles:**

- **Primary plan agent for user interaction and coordination** - default primary agent is `plan`
- **Native delegation** - the primary agent routes work; no coordinator subagent is required
- **Subagents are focused** - each owns a domain (coding, product, data, QA, security, design, etc.)
- **Verification before delivery** - every result is verified before returning to the user
- **Progressive disclosure** - skills are loaded on-demand, not all at once
- **Agent-agnostic by layering** - the catalog is harness-neutral; only the integration layer assumes OpenCode (see Layering below)

---

## System Diagram

```mermaid
flowchart TD
    User["User Input / Discussion"] --> Plan["plan agent (built-in primary)<br/>classify, decompose, delegate"]

    Plan --> Eng["Engineering group<br/>frontend-developer, backend-developer,<br/>database-engineer, software-architect,<br/>ai-engineer, senior-developer"]
    Plan --> Prod["Product and Planning group<br/>product-manager, project-manager, data-analyst"]
    Plan --> QAG["Quality and Security group<br/>qa-engineer, security-auditor"]
    Plan --> Ops["Delivery group<br/>devops, docs-writer"]
    Plan --> Think["Reasoning and Content group<br/>brainstormer, deep-thinker, researcher,<br/>refactor-planner, marketing, ui-ux"]

    Eng --> SkillCheck{"Skill-level<br/>verification"}
    Prod --> SkillCheck
    QAG --> SkillCheck
    Ops --> SkillCheck
    Think --> SkillCheck

    SkillCheck -- PASS --> CentralCheck{"Project quality gate<br/>own lint / typecheck / tests"}
    SkillCheck -- FAIL --> Eng

    CentralCheck -- PASS --> Remember["Decisions + compaction<br/>handoff"]
    CentralCheck -- "FAIL &lt; 3 retries" --> Eng
    CentralCheck -- FAIL exhausted --> Escalate["Escalate to user"]

    Remember --> Return["Return to user"]
```

> Full detail for all 19 agents lives in the Agent Roster table below. The
> diagram is deliberately grouped by domain so it does not need updating
> every time the agent roster grows or shrinks.

---

## Agent Roster

> Canonical source: this table must list the same agents as the Agent Orchestra
> table in `AGENTS.md`. If they diverge, `AGENTS.md` wins - see the
> documentation-audit entry in DECISIONS.md.
>
> Key Skills per agent live in `AGENTS.md` only. This table does not repeat
> them, because a second copy can silently go stale.

| Agent | Mode | Role | Delegates To |
|---|---|---|---|
| **frontend-developer** | subagent | UI implementation, components, client state, styling | - |
| **backend-developer** | subagent | API endpoints, business logic, auth, server-side integration | - |
| **software-architect** | subagent | System design, ADRs, trade-off analysis, architecture review | - |
| **database-engineer** | subagent | Schema design, migrations, indexing, query performance | - |
| **ai-engineer** | subagent | Prompt engineering, AI integration, RAG, structured output | - |
| **senior-developer** | subagent | Tech lead: cross-domain review, standards, glue work, hard debugging | - |
| **product-manager** | subagent | PRDs, feature specs, user stories, roadmap | - |
| **project-manager** | subagent | Project planning, milestone tracking, risk, status reports | - |
| **data-analyst** | subagent | SQL analysis, reporting, data profiling | - |
| **ui-ux** | subagent | Design system, frontend, accessibility | - |
| **marketing** | subagent | Content, SEO, copy, strategy | - |
| **qa-engineer** | subagent | Test strategy, coverage, quality gates | - |
| **devops** | subagent | CI/CD, deployment, infrastructure | - |
| **security-auditor** | subagent | Security review, auth, vulnerability assessment | - |
| **brainstormer** | subagent | Creative ideation, solution exploration | - |
| **deep-thinker** | subagent | Complex reasoning, root cause analysis | - |
| **researcher** | subagent | Technical research, comparisons, evidence-based recommendations | - |
| **docs-writer** | subagent | Technical writing, documentation | - |
| **refactor-planner** | subagent | Safe refactoring, legacy code migration | - |

---

## Layering (Agent Agnostic)

The project is structured in three layers so future harnesses other than OpenCode can be supported without forking the catalog:

| Layer | Contents | Coupling |
|---|---|---|
| Catalog (harness-neutral) | `skills/*/SKILL.md` (open Agent Skills format per agentskills.io), skill scripts/references/assets | No harness assumptions; portable to any agent runtime that reads SKILL.md |
| Integration (OpenCode-specific) | `agents/*.md` (OpenCode agent format with XML markup and V2 `permissions` arrays), `plugin/` hooks, `config/*.jsonc`, `commands/`, installer (`src/`) | Assumes OpenCode conventions; swappable per harness |

Adding support for a future harness (for example Claude Code, Codex CLI) means writing a new integration layer (agent format converter, plugin equivalent, installer target) while reusing the catalog untouched.

---

## Verification Loop

Workflow: `discussion to classify to route to decompose to implement to review to verify to handoff`

1. **Discussion** - user and primary `plan` agent clarify goals and requirements
2. **Classify** - identify the task type: feature development, bug investigation, or code refactoring
3. **Route** - feature: planning, then `explore` file picking, then implementation; bug: `deep-thinker` root cause, then `researcher` evidence, then implementation; refactor: `explore` file picking, then planning, then implementation
4. **Decompose** - the primary agent breaks the work into ordered subtasks with dependencies; live state stays in the conversation and durable items go to the project's issue tracker
5. **Delegate** - subtasks dispatched to specialized subagents via the `subagent` tool
6. **Review gate** - `qa-engineer` reviews the implementation; defects go back to the implementing subagent, at most 3 retries
7. **Verify** - dual-layer quality gates (skill-level + project quality gate)
8. **Handoff** - decisions recorded in `DECISIONS.md`; OpenCode's built-in compaction carries the objective and next move; verified results returned to the user

---

## Installer Architecture

The installer converts this repository into a global OpenCode setup without
overwriting third-party files or user edits. It is OpenCode-only and writes
under the config root (default `~/.config/opencode/`). It never writes
`~/.agents/`.

```mermaid
flowchart LR
    Repo["Repository source<br/>agents, skills, commands,<br/>plugin, instructions, config"] --> Scan["scan.ts<br/>source mounts + SHA-256"]
    Scan --> Plan["plan.ts<br/>create / update / delete / keep"]
    Manifest["manifest.ts<br/>owned paths + hashes"] --> Plan
    Plan --> Execute["execute.ts<br/>backup, write, config, manifest"]
    Config["config-merge.ts<br/>strict JSONC + deep merge"] --> Execute
    Backup["backup.ts<br/>config-root backup"] --> Execute
    Execute --> Target["~/.config/opencode"]
    Execute --> Manifest
```

| Module | Responsibility |
|---|---|
| `src/lib/install/scan.ts` | Maps repository sources to install paths, walks directories, and hashes file contents |
| `src/lib/install/targets.ts` | Resolves config and backup roots and enforces path containment |
| `src/lib/install/manifest.ts` | Validates, reads, and atomically writes `.agent-skills-manifest.json` |
| `src/lib/install/plan.ts` | Classifies each path as create, update, delete, or keep and reports conflicts |
| `src/lib/install/config-merge.ts` | Parses JSONC strictly, deep-merges config defaults, wires instructions, and migrates `subagent_depth` |
| `src/lib/install/execute.ts` | Validates delete containment, runs the plan, writes configs, persists the manifest, and reports counts |

The planner never writes. `installCommand` aborts before execution when
replace or symlink mode sees an unmanaged conflict without `--force`, or when
a config cannot be parsed without `--force`. Backups run only when the plan
contains changes, and the manifest is written atomically after the files.
Before the first create, update, or delete, the executor verifies that every
delete destination's real parent stays inside the config root, reusing the same
containment rule as writes; a refusal throws and leaves the config root
untouched. A missing destination is a no-op delete, and removing a symlink
destination removes only the link.

Config sources are the config-root files plus `OPENCODE_CONFIG` and
`OPENCODE_CONFIG`. Terminal client settings are written to `cli.json`; legacy
`tui.json(c)` files are read only as migration sources. Project-local cwd configs
are not merged into the global config. An existing `opencode.json` is updated in place.

---

## Skills to Agent Mapping

The canonical per-agent assignment is the Key Skills column in the Agent Orchestra table in `AGENTS.md`. `tests/docs-consistency.test.ts` verifies that every agent's "Skills to load" section matches that column and that every referenced skill directory exists.

This section deliberately does not repeat the mapping. A second copy would silently drift as agents and skills evolve; skill grouping by SDLC phase lives in `README.md`, and per-agent assignment lives only in `AGENTS.md`.

---

## Plugin Hooks (OpenCode V2)

Each hook lives in its own V2 plugin under `plugin/` and is loaded directly by OpenCode. Every plugin default-exports a definition with a stable ID and a `setup` function; `setup` registers the hook during load. `@opencode/plugin` 2.4.3 is a devDependency, and the OpenCode host resolves the runtime import to its own copy. Plugins register lifecycle hooks only (secrets-scanner, tool-guardian); they are not user-invokable custom tools, and the project ships no custom tools. OpenCode V2 handles compaction natively with an objective and next move, so the former `compaction.ts` plugin was removed.

Plugins are disabled through the `plugins` array in `opencode.jsonc` by prefixing the stable ID with `-` (for example `-agent-skills.secrets-scanner`). `AGENT_SKILLS_DISABLE_*` environment variables are not consumed by OpenCode or by these plugins.

### secrets-scanner.ts

Registers `ctx.tool.hook("execute.before")` and blocks write/edit/patch tool calls whose content-bearing fields contain likely secrets: `content` for write, `newString` for edit, and each run of consecutive `+` lines of `patchText` for patch, so a credential split across added lines is found without joining across removed lines, context lines, headers, or files. Heredoc wrapper lines are not `+` lines and need no special unwrapping; removing a secret is never blocked. Detected formats include AWS, GitHub (including fine-grained tokens), OpenAI, Anthropic, Stripe, Google, Slack, private key blocks, credentials embedded in connection URLs, and hardcoded credential assignments. `filePath` and `oldString` are not scanned. Throws before execution. Credential assignments use two independent passes: pass 1 reproduces the field list, regex, and decision logic from `main` unchanged; pass 2 has its own regex, runs only when pass 1 found nothing, and adds names (passwd, pwd, token, secret, refresh_token, private_key), prefixes, and quoted keys. Its lazy bounded prefix makes the longest field name win, so `client_secret` is reported whole. All pass 2 values get the same relaxations: short values, whitespace, path-like values, whole-value variable references ($NAME, $env:NAME, ${...}, {name}, {{name}}), and all-digit values under token fields are skipped. Known limits: real secrets shaped like whitespace, paths, or variable references are missed, and digit-bearing identifiers under token or secret (for example `const token = oauth2Token`) are still flagged. URL credentials equal to the username, equal to the word "password", or expressed as variable references are allowed; oversized input fails closed.

### tool-guardian.ts

Registers both `ctx.tool.hook("execute.before")` for the `shell` tool and `ctx.shell.hook("create.before")` as a backstop for Shell.create callers that do not go through the shell tool, and blocks irreversible destructive shell commands from their `command` input. The tool hook is the documented way to reject a call; the shell hook's throw was observed to fail the call on OpenCode 2.4.6, but its types declare no failure channel, so that is undocumented behavior. Blocked commands: recursive deletes (a force flag is not required) targeting filesystem roots, home, or wildcards - including glob forms (`rm -rf /*`, `~/*`, `$HOME/*`, `C:\*`), a bare wildcard (`*`, `**`), quoted home vars (`"$HOME"`, `"$env:USERPROFILE"`), cmd vars (`%USERPROFILE%` and similar), path-prefixed verbs (`/bin/rm`) and aliases (`ri`, `rd`, `erase`), wrapper shells whose script is checked again (up to three levels deep), and traversal forms that resolve to a root, including relative multi-level forms (`../..`, `../*`) and chained commands separated by shell metacharacters - in both short flags like `-rf` and GNU long forms like `--recursive --force`; Windows-native `del` / `rmdir` / `rd` / `erase` / `ri` with `/s` against those same targets; git force push scoped to the same push invocation (except `--force-with-lease` and safe variants like `--force-if-includes`); mkfs/fdisk/dd to devices/format; DROP TABLE/DATABASE/SCHEMA; chmod -R 777 on / or ~. Specific-path deletes and recoverable operations are allowed. Known limits: this is a safety net for common forms, not a complete defense; `find -delete`, `find -exec`, `xargs`, scripts run from a file, variable indirection, encoded commands (base64), and user-defined aliases are not covered; `echo` and `printf` lines with SQL or git force words are blocked on purpose.
