# December 2026 eval results: routing, the tool guard, and skill loading

Three small evals from December 2026.

## A) Agent description routing A/B (2026-12)

- Model: `opencode/muse-ember-1.1-free` on OpenCode 2.5.1.
- 30 runs against the old installed config (before the 2026-12-13 install).
- Only 2 of 30 runs delegated to a subagent.
- Expected agent was called in 0/12 runs for variant A and 1/12 runs for variant B.
- Files changed and test results were the same in both variants.

Result: inconclusive. Delegation was too rare to compare the two sets of descriptions.

Decision: keep the current descriptions. The decision rule was fixed before the data.

## B) Guard test on OpenCode 2.5.1

- The tool hook blocks per call.
- The shell hook alone interrupted all parallel calls and ended the run.
- Both hooks together behave like the tool hook.

Not verified:

- Guard behavior for automations and for shell commands run directly from a session.
- The patch tool path on `gpt-` models.
- Windows dangling junctions.
- Runtime denial of `subagent: deny`.

Known gaps:

- `time`, `nohup`, `command`, and `exec` prefixes.
- Brace groups.
- `& { }` in PowerShell.
- `find -delete`.
- `xargs`.
- Targets like `/etc`.

## C) Skill loading without the "Skill Routing" table (2026-12-15)

Question: does removing the table lower skill loading?

The installed `AGENTS.md` before 2026-12-13 had a "Skill Routing" section of 16 lines. The current one does not. That section was the only difference. The current `AGENTS.md` still has the general rule: load an advertised skill with the `skill` tool when it matches the work.

Setup:

- Same model and OpenCode version as before (`opencode/muse-ember-1.1-free`, OpenCode 2.5.1).
- Agent: `build` only.
- Variant A only (current installed config).
- Baseline scenarios 1, 3, 6, 7, and 10.
- 3 trials per scenario, 15 runs in total.

Rule set before the runs:

- `database` must load in at least 4 of 6 runs (scenarios 1 and 6).
- `ui-design` must load in at least 2 of 3 runs (scenario 7).
- If either failed, run a second test with the table restored.

Result:

| Check | Result |
|---|---|
| `database` (scenarios 1 and 6) | 6/6 — pass |
| `ui-design` (scenario 7) | 3/3 — pass |

Decision: keep the table removed.

Report only (no pass or fail rule):

- `testing`: 10/15 runs. In scenarios 6 and 7: 6/6. Earlier data: 11/12.
- `documentation`: 5/15 runs. In scenarios 1 and 6: 5/6. Earlier data: 7/12.
- Scenario 10 (trivial control): no skill loaded in 3/3 runs.
- Compare only scenarios that match. The 10/15 and 5/15 totals include scenarios where the skill is not expected.

Discarded run:

- Task 1 trial 1 attempt 2 was discarded. The model ran fully (it did not load `database`), but the collector failed with ENOENT.
- It was replaced by a valid run that loaded `database`.
- If it had been counted, `database` would be 5/6 and the result would be the same.

Side finding (known issue, not fixed here):

- Tool-guardian blocked a harmless in-memory SQLite test (`bun -e` with `DROP TABLE t_old` in a temporary table) as "DROP TABLE / DATABASE / SCHEMA statement".
- This is a false positive.

Confidence:

- High for `database` and `ui-design` on this model and config.
- Medium overall.

Limits:

- One free model that can change on the provider side.
- The earlier data came from a different day and pooled variants A and B.
- 3 trials per scenario.
- Only skill loading is measured, not result quality.
- Only the `build` agent.

Re-test when:

- The model changes.
- OpenCode is upgraded.
- Skill loading looks worse in real work.
