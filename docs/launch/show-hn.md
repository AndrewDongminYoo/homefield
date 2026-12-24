# Show HN draft

Reviewed on 2026-12-25 against `docs/notes/first-runs.md` and the README of 0.1.2.
Check the numbers again if the measurements change before posting.

Do not post this text as it is, and do not let an agent post it.
The Hacker News guidelines say: "Please don't put generated text in HN posts. Write your text yourself" (<https://news.ycombinator.com/newsguidelines.html>, read on 2026-12-25).
This file was written with an agent, so use it as a list of facts and write the post in your own words.
The Show HN rules also ask that the author is around to discuss the project (<https://news.ycombinator.com/showhn.html>).

## Title

Show HN: Homefield – benchmark coding agents on your own repo's git history

## URL

<https://github.com/AndrewDongminYoo/homefield>

## Text

Every few months there is another argument about whether some coding agent got worse, and nobody can settle it, because the only evidence is how it feels.
Public leaderboards do not help: they measure other people's code.

Homefield turns your own git history into a benchmark.
A commit that changed source and tests together is a task with an answer key.
The tool checks that the commit's tests fail on the parent and pass on the commit, then starts each agent (Claude Code, Codex, Antigravity, OpenCode, or any command you configure) in a history-free copy of the parent, and grades the result with the original tests in a clean directory.
You get one HTML report: solved share with 95% intervals, a paired significance test, time, cost per solved task, and every task side by side.

Mining tasks from merged commits is not a new idea; other open source tools do it too.
What I wanted and did not find is the same measurement over time on my own code.
`homefield drift` compares recent runs with earlier ones on the same tasks, with an exact test task by task, and exits non-zero when the pass rate dropped beyond chance or the agent started to report a different model.
I have one day of data, so I cannot show a drift result yet.

It runs locally with the agent programs you already have.
Nothing is uploaded.
It has no dependencies and needs Node.js 24: `npm install -g homefield`.

First results, from three of my open source repos (Python, TypeScript, Dart), 16 tasks, two trials each:

- Codex solved 32 of 32 runs, Claude Code 30 of 32. They differ on 2 of 16 tasks, p = 0.50, so this does not show a winner.
- Both unsolved Claude Code runs were stopped by my 10 minute limit in the first trial. The same tasks passed in the second.
- With only the commit message as the prompt, three agent setups solved 6 of 15 runs between them. With the failing tests in the checkout, the same 15 pairs were solved 15 of 15. Most "the agent failed" was "the request did not say enough".

Two things I did not expect, both about my own setup and not about the models:

- With Sonnet selected, 57% of the printed cost was for Opus. In the one transcript I checked message by message, every assistant message came from Sonnet, so I do not know yet what made those calls.
- Over 39 runs, Claude Code spent 35% of its time outside the model: tools, tests, hooks, startup.

What it does not do: it is not a jail (agents and tests run as your user), public repos may be in the training data, and passing tests is not the same as a change you would merge.
It also costs real money: the Claude Code runs of that day printed about 66 US dollars at list price.
`mine`, `report` and `drift` call no model; only `run` and `nightly` do.
The README lists the limits.

Report from the runs above (an HTML file, download it to open it): <https://github.com/AndrewDongminYoo/homefield/tree/main/examples/first-run>

I would like to know whether your repositories yield enough tasks.
`homefield mine` takes a few minutes and calls no model.
