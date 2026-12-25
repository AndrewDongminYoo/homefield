# First runs, 2026-12-24

These are the first measurements made with `homefield`.
They are one day of data from one machine, with one trial per task.
The report is in `examples/first-run/report.html`.
It was generated again on 2026-12-25 from all 95 recorded runs, so it also holds the two Antigravity runs and the nightly runs that this note describes further down.

## Setup

- Machine: macOS, 12 cores, at most two agent sessions at a time.
- Agents: Claude Code 2.1.358 (default model `claude-opus-5-6`, and a second setup with `claude-sonnet-5-6` selected), Codex CLI 0.180.0 (configured model `gpt-6.2-sol`).
- Each agent ran with its owner's full configuration: instruction files, hooks, skills and plugins.
- Agent time limit: 10 minutes in `spec` mode, 20 minutes in `blind` mode.
- Repositories: `toml-tidy` (Python, uv, pytest), `rn-typed-assets` (TypeScript, npm, jest), `merry` (Dart).
  All three are public, so the models may have seen these commits in training.

## Mining

| Repository      | Commits that change source and tests | Checked | Confirmed as tasks |
| --------------- | ------------------------------------ | ------- | ------------------ |
| toml-tidy       | 63                                   | 8       | 8                  |
| rn-typed-assets | 10                                   | 8       | 8                  |
| merry           | 46                                   | 9       | 8                  |

The one rejected commit in `merry` did not pass its own tests when only its source and test files were applied.

## Results, with the failing tests in the checkout

| Agent setup                      | Solved   | 95% interval | Median time | Not solved   |
| -------------------------------- | -------- | ------------ | ----------- | ------------ |
| Codex, `gpt-6.2-sol`             | 16 of 16 | 81% to 100%  | 2m 24s      | none         |
| Claude Code, `claude-opus-5-6`   | 14 of 16 | 64% to 97%   | 1m 05s      | 2 time limit |
| Claude Code, Sonnet 5.6 selected | 7 of 8   | 53% to 98%   | 2m 09s      | 1 time limit |

- The Sonnet setup ran `toml-tidy` only.
- Codex and Claude Code (Opus) disagree on 2 of 16 tasks.
  An exact McNemar test gives p = 0.50.
  This run does not show that one agent is better than the other.
- No run was graded as a wrong answer in this mode.
  All three unsolved runs were stopped by the time limit.
- By repository, Codex and Claude Code (Opus) both solved 4 of 4 in `rn-typed-assets` and 4 of 4 in `merry`.
  The difference is in `toml-tidy`: 8 of 8 and 6 of 8.

## Results, with only the commit message

Fifteen runs on `toml-tidy`: five tasks for each of the three setups.
Every setup solved 2 of its 5 tasks.
The batch was stopped early because one run took 16 minutes and cost about 4 US dollars at list price.

With the failing tests in the checkout, the same 15 agent and task pairs were solved 15 times out of 15.
One task shows why: its commit subject is `docs(cli): explain modes and exit statuses`, and its test requires an exact sentence in the help text.
The subject does not contain that sentence, so no agent can pass it blind.

## Findings about the harness, not the models

- **Selected model and paid model differ.**
  In the 8 `spec` runs with Sonnet selected, the agent's own summary lists `claude-opus-5-6` in 6 of the 7 runs that printed a summary.
  Opus calls were 5.76 of 10.06 US dollars, which is 57% of the printed cost.
  In the one transcript that was checked message by message, all 25 assistant messages came from Sonnet and no subagent was started.
  The cause was not found.
  A hook or plugin of this configuration that calls a model is the most likely source.
- **An agent can reach the original repository.**
  In one `merry` run, Claude Code followed a standing rule of this configuration to look up project notes.
  It ran `git log -3` on the original repository, which holds the target commit, and read notes about the project.
  There is no sign that it read the solution, but the run is marked `named original` in the report.
  The prompt now tells agents to work only from the checkout.
- **Claude Code prints no cost for a stopped run.**
  The cost per solved task is therefore a lower bound.
- **Printed cost of all Claude Code runs in this note: 42.44 US dollars at list price**, for 55 graded runs of which 34 were Claude Code runs.
  Codex prints token counts and no cost.

## Follow-up on the stopped runs

The two tasks on which Claude Code (Opus) hit the 10 minute limit were run again, outside the main data, with a 20 minute limit.
Both passed, in 5m 19s and 7m 32s.
The stopped runs were therefore not tasks that the agent cannot solve; the outcome varies from run to run and depends on the limit.

In the slower of the two, the agent's own summary reports 449 seconds for the run and 93 seconds of waiting for the model.
Over the 23 Claude Code runs that printed a summary, the model accounts for 63% of the run time.
The rest went to tools, tests, hooks and startup.
The report now shows this share under the median time.

## Second trial

The 16 tasks were run a second time for Codex and Claude Code (Opus), with the same 10 minute limit and with the final version of the harness.
All 32 runs passed.

| Agent setup                    | Solved over two trials | 95% interval | Median time |
| ------------------------------ | ---------------------- | ------------ | ----------- |
| Codex, `gpt-6.2-sol`           | 32 of 32               | 89% to 100%  | 2m 14s      |
| Claude Code, `claude-opus-5-6` | 30 of 32               | 80% to 98%   | 1m 01s      |

- The two tasks that stopped Claude Code in the first trial took 4m 56s and 6m 27s in the second.
  They are the slowest tasks for both agents.
- The interval treats the two trials of a task as independent, which they are not, so the true uncertainty is wider.
- Over all 87 graded runs of the day, Claude Code printed 65.83 US dollars at list price.
- Over the 39 Claude Code runs that printed a timing summary, 65% of the run time was spent waiting for the model.

## Nightly job, end to end

`homefield nightly` was run once with a portfolio of the three repositories, one task each, both agents, and a Team license key issued for the test.
It mined nothing new, ran 6 agent sessions, all of which passed, wrote one dated report readable by its owner only, printed the summary and exited with status 0.
The webhook was not configured, so no message left the machine.
These 6 runs are in the data as a further trial of three tasks.

## Limits of this data

- Two trials per task at most. The first and second trial of two tasks ended differently.
- Sixteen tasks. The intervals above are wide for that reason.
- Each agent carried its owner's configuration, which is much larger for Claude Code here than a default installation.
  The result describes these setups, not the models alone.
- The time limit decided every unsolved `spec` run.
  A longer limit could change the ranking.
- The harness changed during the day.
  The `blind` runs and the first `spec` run used an earlier version that graded in the agent's own checkout.
