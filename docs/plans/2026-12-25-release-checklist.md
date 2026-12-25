# Release checklist for 0.1.0

Status: in progress. See the progress section at the end.
Every step below publishes something under the owner's name, so each one runs only after the owner approves it.

## Before publishing

1. Decide how the Team code is licensed.
   The options are in `docs/notes/business-hypothesis.md`.
1. Read `examples/first-run/report.html` and `docs/notes/first-runs.md` once more as a stranger would.
   They name three repositories and show test output from them.
1. Check that no secret is in the tree.

   ```bash
   trunk check --all --no-fix
   git log --all --format=%H | wc -l
   ```

1. Run the gate.

   ```bash
   pnpm check && pnpm build
   ```

1. Check the package that users will get.

   ```bash
   pnpm pack --pack-destination /tmp/homefield-pack
   tar -tzf /tmp/homefield-pack/homefield-0.1.0.tgz
   ```

   Verified on 2026-12-25: 19 files, 47 kB, and `homefield doctor` runs from a clean install of the tarball.

## Publish the repository

```bash
gh repo create AndrewDongminYoo/homefield --public --source . --remote origin \
  --description "Benchmark coding agents on your own repository, with tasks mined from your git history."
git push -u origin main
```

Then, in the repository settings: disable rebase merge, enable delete branch on merge.

## Publish the package

The name `homefield` was free on the npm registry on 2026-12-24.
Check again, because a name can be taken at any time.

```bash
npm view homefield name
npm publish --access public
```

After this step, replace the build instructions in the README with `npm install -g homefield`.

## Publish the landing page

`site/` is a static page with one image.
GitHub Pages can serve it from a `gh-pages` branch or from an Actions workflow.
The page loads fonts from Google Fonts; self-host them if that matters.

## Announce

Drafts are in `docs/launch/`.
Post the Show HN text first and answer comments for the first two hours; the other posts can link to it.

## After the first week

Count what the hypothesis file asks for:

- repositories on which strangers report 10 or more confirmed tasks,
- reports that other people post,
- people who ask about the Team features.

## Progress, 2026-12-25

- Done: the repository is public at <https://github.com/AndrewDongminYoo/homefield>, `main` is pushed, rebase merge is off and merged branches are deleted.
- Done: the first CI run on `main` passed.
- Before the push, the example report was written again without machine paths, and the earlier commits that held it were rewritten for the same reason.
- Not done: the package is not on the npm registry, the landing page is not deployed, and nothing is announced.
- Open: how the Team code is licensed.

## Progress, 2026-12-25, later

- Done: `homefield@0.1.0` is on the npm registry, published by hand.
- Added: `.github/workflows/publish.yml` publishes a tagged version with npm trusted publishing, so no token is stored in the repository.
  Before the first tag, the package settings on npmjs.com need a trusted publisher: this repository, the workflow file name `publish.yml`, no environment, and direct `npm publish` allowed.
  A new configuration expires unless a publish succeeds within two days.
- Next: tag `v0.1.1` to publish the Korean README, the cost column and the Antigravity agent.

## Progress, 2026-12-25, 0.1.2

- Done: `homefield@0.1.1` is on the npm registry, published by the `publish.yml` workflow from the tag `v0.1.1`.
- Prepared: `package.json` is at 0.1.2.
  The tag `v0.1.2` publishes it.
- 0.1.2 holds corrections only:
  - An interrupted batch records no result, and an unknown flag or a bad count stops the command before an agent starts.
  - A reader that closes the pipe early, as in `homefield doctor | head -2`, no longer crashes the program.
  - A change that kills its own test run is graded as a failure.
  - A `homefield.json` that cannot be used is an error: a file that does not parse, an empty `setup`, a custom agent without `parser`, or a pattern that does not compile.
  - The Codex default model is read from the root table of its configuration only.
  - The sandbox checks out the whole commit tree, and git variables that the calling process inherited do not select the repository.
  - `drift` compares task by task with an exact test.
    With one run for each task and period, thin data gives "stable" more often than before.
    The report column is "Exact test, by task".
- Verified: `pnpm check` passes 78 tests and `trunk check --all --no-fix` reports no issues.
  The packed tarball holds 21 files.
  From a clean install of it, `homefield doctor | head -2` exits with 0 and writes nothing to standard error; the same command from `homefield@0.1.1` stops with `write EPIPE`.
- Not changed: `examples/first-run/report.html` is the output of the first run and keeps the earlier column name "Fisher exact".
- Not verified: repositories that use LFS or other filter drivers, and a repository with `core.fsmonitor=true`.

## Progress, 2026-12-25, after 0.1.2

- Done: `homefield@0.1.2` is on the npm registry with provenance, published by the workflow from the tag `v0.1.2`.
  A clean install from the registry runs `homefield doctor | head -2` with exit status 0.
- Decided: the Team code stays Apache-2.0.
  The reason is in `docs/notes/business-hypothesis.md`.
  This closes step 1 of "Before publishing".
- Done: the drafts in `docs/launch/` are reviewed against `docs/notes/first-runs.md` and the README of 0.1.2.
- Next: post the GeekNews text first, and the Show HN text on a weekday at about 22:00 Korean time, which is the morning on the east coast of the United States.
  This order replaces "Post the Show HN text first" in the section "Announce".
- Not done: the landing page is not deployed.
- Correction, 2026-12-25: the owner writes and posts both texts by hand.
  Hacker News and GeekNews both forbid generated text, and GeekNews forbids posting by an agent.
  The files in `docs/launch/` are lists of facts for that writing, not texts to paste.

## Progress, 2026-12-25, 0.1.3

- Prepared: `package.json` is at 0.1.3.
  The tag `v0.1.3` publishes it.
- 0.1.3 holds one change of behavior: a key in `homefield.json` that is not a setting stops the command with a message that names it.
  `$schema` is allowed.
- Decided: the defaults of `drift` stay at `--alpha 0.05` and `--min-runs 5`.
  The README says that, with one run of each task in each period, six changed tasks reach the default and five do not.
- Verified on a repository with `core.fsmonitor=true`: the checkout starts no file system monitor.
  As a control, `git status` in the same repository started one.
- Verified on two repositories with one Git LFS file each.
  With the LFS filter in the repository's own configuration, the checkout holds the content.
  With the filter in the global configuration only, the checkout holds the pointer file and reports no error, because the harness runs git without the global configuration.
  The README lists this as a limit and names `git lfs install --local` as the way around it.
  A check that refuses or reports pointer files is not built.
- Verified: `pnpm check` passes 79 tests and `trunk check --all --no-fix` reports no issues.

## Progress, 2026-12-25, announcements

- Done: `homefield@0.1.3` is on the npm registry with provenance, published by the workflow from the tag `v0.1.3`.
- Done: the GeekNews post is at <https://news.hada.io/topic?id=39657>.
- Posted on the same day, not on a weekday as planned: the Show HN post is at <https://news.ycombinator.com/item?id=51045122>.
  The public Hacker News API returned `"dead": true` for it two minutes after the post (posted at 01:37 UTC, read at 01:39 UTC), with no title and no URL.
  A dead post is not shown to other readers.
  The cause is not known.
- Next: the owner asks the Hacker News moderators at <hn@ycombinator.com> to look at the post, and does not post it again before an answer.

## Progress, 2026-12-25, 0.1.4

- Prepared: `package.json` is at 0.1.4.
  The tag `v0.1.4` publishes it.
- A second audit of the repository, after 0.1.3, confirmed 10 items: 4 of medium effect and 6 of low effect.
  0.1.4 holds the first three.
  - A reader that closes the pipe while a batch runs, as in `homefield run 2>&1 | head`, no longer leaves agents running and sandboxes behind.
    The exit status is then 141 and not 0.
    The same cleanup runs after an error that nothing caught.
  - A key in the portfolio file that is not a setting stops the command, as in `homefield.json`.
    `agents`, `reportDir` and `webhook` are checked for their type, and a file that does not parse is named in the message.
  - The decision memo of runs in `blind` mode says that the agent had only the commit message.
    It said before that the agent had the failing tests.
- Verified: each of the three new tests failed on the code of 0.1.3 and passes now.
  `pnpm check` passes 81 tests and `trunk check --all --no-fix` reports no issues.
- Verified from a clean install of the packed tarball, against `homefield@0.1.3` from the registry:
  with `| head -1` on a batch of one quick and one slow agent, 0.1.3 ended with status 0, the slow agent still ran and two directories stayed in the temporary directory; 0.1.4 ended with status 141, the agent was stopped and nothing stayed.
  A portfolio file with the key `webhok` printed a schedule in 0.1.3 and is refused in 0.1.4.
- Not done, from the same audit: an agent can leave the rates through a harness error in its own checkout (the one item of medium effect that is left), and the six items of low effect.

## Progress, 2026-12-25, 0.1.5

- Done: `homefield@0.1.4` is on the npm registry with provenance, published by the workflow from the tag `v0.1.4`.
- Prepared: `package.json` is at 0.1.5.
  The tag `v0.1.5` publishes it.
- 0.1.5 holds the other seven items of the second audit.
  - A change that the harness cannot record or grade is a failure when setup and the tests complete on the starting tree, and not a run without a verdict.
    A repository that the agent creates inside the checkout is recorded as ordinary files, with or without a commit.
    A directory that the agent puts where a test file was is left out.
  - The ignore and attributes files of the user's account no longer reach the harness git.
    Before, a pattern in `git/ignore` kept a matching file of the agent out of the grading.
  - An interrupt during setup records nothing.
  - The night message names the models when one agent both regressed and reports another model.
  - A line of `runs.jsonl` that does not parse is left out and named; a damaged `tasks.json` is named in the error.
  - An interrupted night writes no report and sends no message, and its exit status is 130.
    A mining step that fails in a night is reported for that repository.
  - The launchd test is shown as skipped on other systems, where a new test checks the cron line.
- Added: `mine` and `run` warn when the repository uses Git LFS and the filter is not in its own configuration.
  The checkout itself is unchanged: it still holds pointer files in that case.
- Changed: `examples/first-run/report.html` was generated again from all 95 recorded runs.
  It has the column "Exact test, by task" and two Antigravity runs; the figures for Codex (35 of 35) and Claude Code (33 of 35) are the same as before.
  This replaces the entry "Not changed" in the section for 0.1.2.
- Verified: each new test failed on the code of 0.1.4 and passes now, except the cron test, which runs on Linux only and was first run by CI.
  `pnpm check` passes 90 tests and skips 1 on macOS, and `trunk check --all --no-fix` reports no issues.
- Not verified: repositories with a filter driver other than Git LFS.
