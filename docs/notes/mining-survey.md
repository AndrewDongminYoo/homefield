# Mining survey, 2026-12-25

The first claim in `business-hypothesis.md` is that enough repositories yield tasks.
This note measures it on 35 repositories of one developer.
Mining calls no model, so the survey cost nothing but time.

## Method

- Every repository in one directory of personal projects, 35 in total, with no selection.
- `homefield mine --limit 6 --max-checks 6 --timeout 240` on each: at most 6 commits were checked per repository.
- A commit is confirmed when its tests fail on the parent tree and pass with its source changes.
- Six repositories were measured again after the fixes below.
  The numbers here are the final ones.

Repository names are left out because some of the projects are private.

## Result

| Ecosystem    | Repositories | With a confirmed task | Candidate commits | Checked | Confirmed |
| ------------ | ------------ | --------------------- | ----------------- | ------- | --------- |
| Node         | 15           | 14                    | 845               | 77      | 57        |
| Dart         | 5            | 4                     | 202               | 30      | 15        |
| Flutter      | 4            | 4                     | 419               | 24      | 17        |
| Python       | 3            | 2                     | 72                | 15      | 10        |
| Not detected | 8            | 0                     | 0                 | 0       | 0         |
| Total        | 35           | 24                    | 1538              | 146     | 99        |

- 24 of 35 repositories gave at least one confirmed task without any configuration.
- 22 repositories have 10 or more candidate commits, and 21 of them gave a confirmed task.
- 99 of 146 checked commits were confirmed, which is 68%.
  If that share holds, the 1538 candidate commits hold about a thousand tasks; that extrapolation is not measured.

## The 11 repositories without a task

- 8 were not detected: two Godot projects, one Swift project, one Kotlin Multiplatform project, and four repositories that hold configuration, skills or scripts and no test suite that a standard runner starts.
  A `homefield.json` with a test command would be needed for the first four.
- 1 Node project has no commit that changes source and tests together.
- 1 Dart project is a workspace of several packages, and the test command must run inside a package.
- 1 Python project imports its own package from a `src` layout and has no lockfile, so nothing installs it before the tests.

## What the survey fixed

Three defects showed up only on repositories that had not been tried before.

- A project whose test scripts start with a build was tested without the build.
  One repository went from 0 of 6 to 5 of 6 confirmed after the fix.
- A Python project without pytest was run with pytest.
  One repository went from 0 of 5 to 4 of 5.
- A repository with tests in two languages passed the second language's test files to the first one's runner.
- `python` is not a command on this machine; the fallback is now `python3`.

`mine --why` now prints the end of the test output behind each rejected commit, which is how these were found.

## Limits

- One developer's repositories.
  They share conventions: conventional commits, tests written with the change, small commits.
  Other teams may yield fewer tasks.
- At most 6 commits were checked per repository, the most recent ones first.
- A confirmed task is gradable.
  The survey does not show that the tasks separate agents; `first-runs.md` covers that for three repositories.
