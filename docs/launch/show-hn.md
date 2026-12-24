# Show HN draft

Draft.
Edit it into your own words before posting, and check every number against `docs/notes/first-runs.md`.

## Title

Show HN: Homefield – benchmark coding agents on your own repo's git history

## Text

Every few months there is another argument about whether some coding agent got worse, and nobody can settle it, because the only evidence is how it feels.
Public leaderboards do not help: they measure other people's code.

Homefield turns your own git history into a benchmark.
A commit that changed source and tests together is a task with an answer key.
The tool checks that the commit's tests fail on the parent and pass on the commit, then starts each agent (Claude Code, Codex, OpenCode, or any command you configure) in a history-free copy of the parent, and grades the result with the original tests in a clean directory.
You get one HTML report: solved share with 95% intervals, a paired significance test, time, cost per solved task, and every task side by side.

It runs locally with the agent programs you already have.
Nothing is uploaded.

First results, from three of my open source repos (Python, TypeScript, Dart), 16 tasks, two trials each:

- Codex solved 32 of 32 runs, Claude Code 30 of 32. They differ on 2 of 16 tasks, p = 0.50, so this does not show a winner.
- Both unsolved Claude Code runs were stopped by my 10 minute limit in the first trial. The same tasks passed in the second.
- With only the commit message as the prompt, all agents solved 6 of 15 runs. With the failing tests in the checkout, the same pairs were solved 15 of 15. Most "the agent failed" was "the request did not say enough".

Two things I did not expect, both about my own setup and not about the models:

- With Sonnet selected, 57% of the printed cost came from Opus calls that do not appear in the transcript.
- Over 39 runs, Claude Code spent 35% of its time outside the model: tools, tests, hooks, startup.

What it does not do: it is not a jail (agents and tests run as your user), public repos may be in the training data, and passing tests is not the same as a change you would merge.
The README lists the limits.

Repo: (link)
Report from the runs above: (link)

I would like to know whether your repositories yield enough tasks.
`homefield mine` takes a few minutes and calls no model.
