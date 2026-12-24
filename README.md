# homefield

Benchmark coding agents on your own repository.
The tasks come from your git history, and the tests you already wrote grade the result.

Public leaderboards say which agent is best on someone else's code.
They do not say which agent is best on yours, whether the one you pay for got worse last month, or whether a switch is worth the cost.
`homefield` answers those three questions with data from your own machine.

```console
$ homefield mine
candidates  63 commits change source and tests together
  ok   62e1f83536 fix(sorter): visit named arrays inside inline array elements
  ok   0630f85ec1 feat(sorter): sort arrays at configured key paths
  ...
tasks       8 gradable tasks saved

$ homefield run --agents claude,codex
[1/16] pass        codex      62e1f83536 148s
[2/16] pass        claude     62e1f83536 96s $1.42 claude-opus-5-6
...

$ homefield report --open
```

## How it works

1. **Mine.**
   `homefield mine` reads the history and keeps the commits that changed source files and test files together.
   For each one it builds a clean copy of the parent commit, adds the tests from the commit, and runs them.
   A commit becomes a task only when those tests fail on the parent and pass on the commit itself.
1. **Run.**
   For each task and agent, `homefield run` creates a new directory that holds the parent tree as a snapshot.
   The original history is not in it, so an agent cannot read the answer out of git.
   The agent works with its normal command line interface, in one of two modes:
   - `spec` (default): the failing tests of the original commit are in the checkout, and the instruction is to make them pass without editing them.
     The request is unambiguous, so this mode compares agents fairly.
   - `blind`: the agent gets only the commit message, and the tests stay hidden until grading.
     This mode measures how well an agent infers intent, and it also fails every agent on a task whose message does not say enough.
1. **Grade.**
   When the agent stops, the harness writes the original test files over anything the agent did to them and runs the tests.
   The result, the time, the token counts, the cost and the model identifiers that the agent reported go into an append-only log.
   The patch and the agent's own output are saved next to it, so every result can be read afterwards.
1. **Report.**
   `homefield report` writes one self-contained HTML file with the scoreboard, confidence intervals, a task-by-agent grid and a paired significance test.
1. **Watch.**
   `homefield drift` compares the last days with the earlier runs of the same tasks.
   It exits with status 3 when the pass rate dropped beyond chance or when an agent started to report a different model, so a scheduled job can alert on it.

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

| Command            | What it does                                                   |
| ------------------ | -------------------------------------------------------------- |
| `homefield doctor` | Check that the agent programs are installed.                   |
| `homefield mine`   | Find commits that can be graded and confirm each one.          |
| `homefield tasks`  | List the confirmed tasks.                                      |
| `homefield run`    | Run agents on the tasks and grade the results.                 |
| `homefield report` | Print a Markdown summary and write the HTML report.            |
| `homefield show`   | Print one run with its test output and patch.                  |
| `homefield drift`  | Compare recent runs with earlier ones; exit 3 on a regression. |

Common flags:

- `--repo <dir>`: the repository to benchmark; the default is the current directory.
- `--data <dir>`: where tasks and results are stored.
  The default is `~/.local/share/homefield/<name>-<hash>`, outside the repository, so a run never makes your working tree dirty.
- `--timeout <seconds>`: the limit for one setup or test step (default 600).

`mine` flags: `--scan <n>` commits to read (default 400), `--limit <n>` tasks to keep (default 20), `--max-lines <n>` largest source change (default 400), `--max-checks <n>` commits to validate at most, `--revalidate` to check stored tasks again.

`run` flags: `--agents a,b`, `--mode spec|blind` (default `spec`), `--tasks <n>` (default 5), `--trials <n>` (default 1), `--only <id,id>`, `--jobs <n>` parallel runs (default 1), `--resume` to skip runs that are already recorded, `--agent-timeout <seconds>` (default 1200), `--keep` to leave the sandboxes in place.

`report` flags: `--out <file>`, `--open`, `--window-days <n>`, `--repos a,b,c` to combine several repositories in one report.

`report --memo memo.md --current claude` also writes a decision memo in Markdown: the answer the data supports for the agent you use now, the evidence, and what would change the answer.
It recommends a switch only when a paired test supports one.

`drift` flags: `--window-days <n>` (default 7), `--min-runs <n>` (default 5), `--alpha <p>` (default 0.05), `--json`.

## Agents

Three agents are built in.
Add `:model` to pin a model, for example `--agents claude:claude-sonnet-5-6,codex`.

| Name       | Command it runs                                                         | Verified                           |
| ---------- | ----------------------------------------------------------------------- | ---------------------------------- |
| `claude`   | `claude -p … --output-format stream-json --permission-mode acceptEdits` | Claude Code 2.1.358                |
| `codex`    | `codex exec --json --sandbox workspace-write --ephemeral`               | codex-cli 0.180.0                  |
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
