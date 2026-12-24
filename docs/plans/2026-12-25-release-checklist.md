# Release checklist for 0.1.0

Status: not started.
Every step below publishes something under the owner's name, so none of them has been run.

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
