# homefield

English · [한국어](README.ko.md)

**Find out which coding agent works best on your own code.**

`homefield` takes changes that you already merged, asks each agent (Claude Code, Codex, Antigravity, OpenCode, or any other command line agent) to make the same change again, and checks the result with the tests you wrote for it.
You get a scoreboard for your repository, not for someone else's.

![A homefield report: three agents, the share of tasks each solved, time and cost](site/report.png)

## Why

Public leaderboards measure other people's code.
They cannot tell you:

- which agent is best on **your** code,
- whether the agent you pay for **got worse** last month,
- whether a switch would **pay for itself**.

`homefield` answers these with data from your machine.
Nothing is uploaded.

## Quick start

```bash
npm install -g homefield        # Node.js 24 or later

cd ~/code/my-project
homefield doctor                           # are the agents installed?
homefield mine                             # turn past commits into tasks (no model is called)
homefield run --agents claude,codex        # let each agent try them
homefield report --open                    # see the scoreboard
```

`mine` is free and takes a few minutes.
`run` starts real agent sessions, so it uses your agent subscription or API credit: about one US dollar per task at list price for a flagship model in the first measurements.

## How it works

Think of a past commit as an exam question with an answer key: the commit changed some code, and it came with tests that prove the change works.

1. **Mine: collect the questions.**
   `homefield mine` looks for commits that changed source files and test files together.
   It keeps a commit only when its tests fail before the change and pass after it.
   That check is what makes the task gradable.
1. **Run: let each agent answer.**
   The agent gets a copy of the code as it was before the commit.
   The copy holds no git history, so the answer cannot be looked up.
   There are two ways to ask:
   - `spec` (default): the failing tests are in the copy, and the agent is told to make them pass without editing them.
     The request is exact, so this is the fair comparison.
   - `blind`: the agent sees only the commit message.
     This measures how well an agent guesses intent, and every agent fails a task whose message says too little.
1. **Grade: check the answer.**
   The change is applied in a fresh directory that the agent never touched, together with the original tests.
   Tests or test helpers that the agent edited are ignored.
   Time, token counts, cost and the models that answered are recorded, and the patch and the transcript are saved.
1. **Report: read the scoreboard.**
   One HTML file: the share of tasks each agent solved with a 95% interval, a paired significance test, time, cost per solved task, and every task side by side.
   It does not name a winner when the numbers cannot tell the agents apart.
1. **Watch: notice when something changes.**
   Run the same tasks again later.
   `homefield drift` exits with status 3 when an agent's pass rate dropped beyond chance or when it started to report a different model.

## Install

Node.js 24 or later is required.
The package has no runtime dependencies.

```bash
npm install -g homefield
homefield doctor
```

To work on the tool itself, build it from a checkout:

```bash
git clone https://github.com/AndrewDongminYoo/homefield.git
cd homefield
pnpm install
pnpm build
node dist/cli.js --help
```

During development, Node.js runs the TypeScript sources directly:

```bash
node src/cli.ts mine --repo ../my-project
```

## Commands

Only two commands start agent sessions and so cost money: `run` and `nightly`.
Everything else works on your machine with git and your own test suite.

| Command              | What it does                                                   | Calls a model?                |
| -------------------- | -------------------------------------------------------------- | ----------------------------- |
| `homefield doctor`   | Check that the agent programs are installed.                   | No                            |
| `homefield mine`     | Find commits that can be graded and confirm each one.          | No. It runs your tests.       |
| `homefield tasks`    | List the confirmed tasks.                                      | No                            |
| `homefield run`      | Run agents on the tasks and grade the results.                 | **Yes**, one session per run. |
| `homefield report`   | Print a Markdown summary and write the HTML report and memo.   | No                            |
| `homefield show`     | Print one run with its test output and patch.                  | No                            |
| `homefield drift`    | Compare recent runs with earlier ones; exit 3 on a regression. | No                            |
| `homefield nightly`  | Run a sample in every repository of a portfolio, then report.  | **Yes**, it calls `run`.      |
| `homefield schedule` | Print or install the daily job for `nightly`.                  | No. The job it installs does. |
| `homefield license`  | Install or check a Team license key.                           | No                            |

What a paid command costs: the number of sessions is tasks × agents × trials, and `run` prints that number before it starts.
Each session is billed by the agent's vendor to your subscription or API account, not by `homefield`.
In the first measurements one session of a flagship model cost about one US dollar at list price, and a hard task up to four.
Use `--tasks`, `--trials` and `--agent-timeout` to bound it.

A flag that a command does not know is an error, and a count must be a whole number of 1 or more.
A mistyped `--agent` therefore stops the command and does not start runs with the defaults.
Ctrl-C, a closed terminal and `kill` stop the agents, remove the temporary directories and record nothing for the runs that were cut off; a second Ctrl-C does not wait.

Common flags:

- `--repo <dir>`: the repository to benchmark; the default is the current directory.
- `--data <dir>`: where tasks and results are stored.
  The default is `~/.local/share/homefield/<name>-<hash>`, outside the repository, so a run never makes your working tree dirty.
- `--timeout <seconds>`: the limit for one setup or test step (default 600).

`mine` flags: `--scan <n>` commits to read (default 400), `--limit <n>` tasks to keep (default 20), `--max-lines <n>` largest source change (default 400), `--max-checks <n>` commits to validate at most, `--revalidate` to check stored tasks again.

`run` flags: `--agents a,b`, `--mode spec|blind` (default `spec`), `--tasks <n>` (default 5), `--trials <n>` (default 1), `--only <id,id>`, `--jobs <n>` parallel runs (default 1), `--resume` to skip runs that already have a verdict (a run that ended in a harness error or was interrupted is done again), `--agent-timeout <seconds>` (default 1200), `--keep` to leave the sandboxes in place.

`report` flags: `--out <file>`, `--open`, `--window-days <n>`, `--repos a,b,c` to combine several repositories in one report.

`report --memo memo.md --current claude` also writes a decision memo in Markdown: the answer the data supports for the agent you use now, the evidence, and what would change the answer.
It recommends a switch only when a paired test supports one.

`drift` flags: `--window-days <n>` (default 7), `--min-runs <n>` (default 5), `--alpha <p>` (default 0.05), `--json`.

`drift` compares task by task, so the number of tasks that changed decides the result, not the number of runs.
With one run of each task in each period and the default `--alpha`, five tasks that went from pass to fail are not enough (p = 0.0625); six are (p = 0.031), if no task went the other way.
More trials for each task, or a higher `--alpha`, find a smaller change, and a higher `--alpha` also gives more false alarms.

## Agents

Four agents are built in.
Add `:model` to pin a model, for example `--agents claude:claude-sonnet-5-6,codex`.

| Name       | Command it runs                                                         | Verified                           |
| ---------- | ----------------------------------------------------------------------- | ---------------------------------- |
| `claude`   | `claude -p … --output-format stream-json --permission-mode acceptEdits` | Claude Code 2.1.358                |
| `codex`    | `codex exec --json --sandbox workspace-write --ephemeral`               | codex-cli 0.180.0                  |
| `agy`      | `agy -p … --output-format json --mode accept-edits`                     | Antigravity 1.6.4, two tasks       |
| `opencode` | `opencode run --format json --auto`                                     | opencode 2.4.5, output format only |

Each agent runs with your own configuration: your instruction files, hooks, skills and default model.
That is deliberate, because the question is how the agent performs as you use it.

Any other command line agent can be added in `homefield.json`:

```json
{
  "agents": {
    "mine": {
      "name": "mine",
      "command": "my-agent",
      "args": ["--print", "{prompt}", "--cwd", "{dir}", "--model", "{model}"],
      "parser": "text"
    }
  }
}
```

## Configuration

`homefield` detects the setup and test commands for uv, pytest, pnpm, npm, yarn, bun, vitest, jest, Dart, Flutter, Cargo and Go projects.
To override them, put `homefield.json` at the repository root:

```json
{
  "setup": "pnpm install --frozen-lockfile",
  "test": "pnpm exec vitest run {files}",
  "testPatterns": ["(^|/)tests?/", "\\.test\\.[jt]sx?$"],
  "testTargetPatterns": ["\\.test\\.[jt]sx?$"]
}
```

`{files}` is replaced with the test files that the task's commit added or changed.

The settings are `agents`, `ignore`, `prices`, `setup`, `test`, `testPatterns` and `testTargetPatterns`.
A file that does not parse, a value of the wrong type, or a key that is not a setting stops the command with a message that names it.
`$schema` is allowed and sets nothing.

Some agents print token counts and no cost.
Give `homefield` your prices, in US dollars per million tokens, and the report computes the cost for those runs:

```json
{
  "prices": {
    "my-model": { "input": 2.0, "cachedInput": 0.2, "output": 10.0 }
  }
}
```

The model name is the one in the report, without the `(configured)` note.
No prices are built in, because they change and depend on your contract.

## Watch for regressions

Run a small sample every night and check for drift afterwards.
The same tasks and the same harness make a drop in the pass rate evidence that the agent or the model behind it changed.

```bash
homefield run --repo ~/code/my-project --agents claude,codex --tasks 5
homefield drift --repo ~/code/my-project || echo "agent performance changed"
```

`claude` reports every model that served a request, with the cost of each, so a fallback to another model or a subagent on a different model shows up in the report.
`codex` does not print the model in its event stream; `homefield` records the configured default and marks it `(configured)`.
`agy` and `opencode` name no model, so their runs show none unless you pin one with `:model`.

## Team: one nightly job for all your repositories

`homefield nightly` runs a small sample of tasks in every repository of a portfolio, writes one dated report, and posts to a webhook when an agent regressed or started to report a different model.

```json
{
  "repos": ["~/code/api", "~/code/app", "~/code/billing"],
  "agents": "claude,codex",
  "tasks": 3,
  "mode": "spec",
  "reportDir": "~/homefield-reports",
  "webhook": "https://hooks.slack.com/services/...",
  "notify": "changes"
}
```

```bash
homefield nightly  --portfolio homefield.portfolio.json
homefield schedule --portfolio homefield.portfolio.json --at 03:00 --install
```

- Each night takes the next tasks in rotation, so a week covers the whole task list, and every repeat of a task gets the next trial number.
- A repository without tasks is mined first.
- A key in the portfolio file that is not a setting, or a value of the wrong type, stops the command with a message that names it.
- `schedule` writes a launchd job on macOS and prints a cron line elsewhere.
  It does not start the job; it prints the command that does.
- The webhook receives a JSON body with a `text` field, which Slack and compatible services accept.
- The exit status is 3 when something changed, as with `drift`.

One repository without a webhook runs without a license.
Several repositories, or a webhook, need a Team license key:

```bash
homefield license install HF1....
homefield license status
```

The key is checked on your machine with a public key that is built in.
Nothing is sent anywhere.
In CI, put the key in the `HOMEFIELD_LICENSE` environment variable.

## What the numbers do not say

- **Commit messages are written after the work.**
  They can describe the solution more directly than an issue would, so the scores are an upper estimate of what an agent does from a vague request.
- **Public repositories may be in the training data.**
  The comparison is most trustworthy on private code.
- **Passing the original tests is not the same as a change you would merge.**
  The patch of every run is saved in the data directory; read the patches before you decide.
- **Small samples are noisy.**
  The report shows a 95% Wilson interval for each agent and an exact McNemar test for each pair, and it does not name a winner when the evidence is thin.
- **Sandboxes differ between agents.**
  `codex` runs in its own operating system sandbox, which can stop it from running the test suite; `claude` runs with edits and shell commands allowed.
  The agent process can reach the network and the rest of your machine to the extent that its own permission system allows.
- **Cost is the figure that the agent printed.**
  Subscription plans do not bill these amounts.
- **Git LFS files can arrive as pointer files.**
  `homefield` runs git without your global configuration, and `git lfs install` puts the LFS filter there.
  The checkout then holds the small pointer file and not the content, and git reports no error.
  `mine` and `run` print a warning when they see this.
  If your tests read LFS files, run `git lfs install --local` in the repository, which puts the filter in the repository's own configuration.

## Security model

`homefield` runs coding agents and then runs code that those agents wrote.
Treat a run like any other agent session on your machine.

- **The instruction comes from the repository.**
  Commit messages become prompts.
  Benchmark repositories whose history you trust; a hostile commit message is a prompt injection.
- **Tests run outside any sandbox.**
  Grading executes the project's test command on the agent's change with your user account.
  For code or agents that you do not trust, run `homefield` inside a container or a virtual machine.
- **Each agent keeps its own permission system.**
  `codex` runs in its operating system sandbox with write access to the checkout.
  `claude` runs with file edits and shell commands allowed and no operating system sandbox.
  To tighten one, define your own agent in `homefield.json`.
- **What the harness itself guarantees.**
  The starting tree and the agent's result are recorded in a git directory that only the harness uses, outside the checkout; nothing is read from the checkout's own `.git` after the agent ran.
  Grading happens in a new directory that the agent never had: the starting tree, the agent's changes to files that are not tests, and the original tests.
  Edits to test helpers and test files that the agent added never reach it.
  Paths from commits are checked, and files are written after removing whatever is at the path, so a symbolic link cannot redirect a write.
  When the agent exits, its whole process group is stopped before grading starts.
- **What it does not guarantee.**
  The agent and the harness run as the same user.
  A process that deliberately leaves its process group can outlive the agent, and a hostile agent with a shell can look for the harness's temporary directories.
  `homefield` compares cooperative agents; it is not a jail for a hostile one.
  Use a container or a virtual machine when that matters.
- **Agent output is stored.**
  Patches and transcripts in the data directory can contain anything the agent read, including secrets from your environment.
  The data directory stays on your machine.

An agent can still influence its grade through files that are not tests, for example a test runner setting in `pyproject.toml` or `package.json`.
Read the patch of a surprising pass.

## Development

```bash
pnpm check   # type check and tests
```

The test suite builds a real git repository and runs the whole pipeline with shell scripts in the place of the agents, so it needs no model and no network.

## License

Apache-2.0.
