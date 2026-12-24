# Business hypothesis

Status: hypothesis.
Nothing in this file is validated by a paying customer.

## The problem

A team that pays for a coding agent has three questions that no vendor answers:

1. Which agent is best on our code, not on a public benchmark?
1. Did the agent we pay for get worse this month?
1. Would a switch pay for itself?

The public complaints of 2026 are all versions of question 2: users suspected a quality drop or a silent change of model and had no way to prove or disprove it.
A vendor cannot settle that question about its own product, because the vendor is the party under suspicion.
A neutral tool that runs on the customer's machine can.

## Why this approach

- The tasks come from the customer's own merged commits, so they match the customer's stack, conventions and difficulty.
- Grading uses tests that the customer's engineers wrote for exactly that change.
- Everything runs locally with the agent command line tools that the customer already has.
  No source code leaves the machine, which removes the security review that blocks most evaluation services.
- The same tasks run again every week give a time series, which turns "it feels worse" into a number with a significance test.

## Who would pay

| Buyer                        | Trigger                                     | What they need                           |
| ---------------------------- | ------------------------------------------- | ---------------------------------------- |
| Engineering lead, 5-50 seats | Renewal date, or pressure to switch vendors | One report that justifies keep or switch |
| Platform or DX team          | A new model or agent version ships          | A regression gate before the rollout     |
| Finance or procurement       | The agent bill passed a threshold           | Cost per solved task, per vendor         |
| Consultancies and agencies   | A client asks which agent to standardize on | A repeatable audit they can bill for     |

## Product tiers

| Tier  | Price idea               | Contents                                                                                  |
| ----- | ------------------------ | ----------------------------------------------------------------------------------------- |
| Core  | Free, Apache-2.0         | `mine`, `run`, `report`, `drift` on one repository                                        |
| Team  | Per repository per month | Scheduled runs across repositories, shared history, alerts to chat, pull request comments |
| Audit | Fixed fee per engagement | A done-for-you bake-off on the client's repositories with a written recommendation        |

The core stays free on purpose.
For a developer tool the usual risk is distribution, not price.
A free tool that produces a shareable report is the distribution; every report that a user posts shows the tool to the next user.

## What must be true

Each line is a claim that can fail.
Test them in this order, cheapest first.

1. **Enough repositories yield tasks.**
   A repository needs commits that change source and tests together.
   Measure: run `homefield mine` on 20 varied repositories and count those with 10 or more validated tasks.
   Evidence so far: on 35 repositories of one developer, 24 gave a confirmed task with no configuration, and 21 of the 22 with 10 or more candidate commits did.
   See `docs/notes/mining-survey.md`.
   Repositories of other teams are not measured yet.
1. **The scores separate agents.**
   If every agent solves every task, the report has nothing to say.
   Measure: the share of tasks on which two agents disagree.
1. **People share the report.**
   Measure: publish the tool with one real report, then count reports that other people post within two weeks.
1. **A team pays for the scheduled version.**
   Measure: five conversations with engineering leads who face a renewal; ask for a paid pilot, not for an opinion.

## Risks

- **Vendors add their own evaluation.**
  A vendor's tool will not be trusted to compare the vendor against competitors, which is the main use here.
- **Command line interfaces change.**
  Each agent adapter is about 30 lines and is checked against the real tool; the maintenance cost is real and recurring.
- **Benchmark cost.**
  One run of a flagship model on one task cost about one US dollar at list price in the first measurements.
  Sampling a few tasks per night keeps the cost bounded; the report states the cost so that the user decides.
- **Terms of service.**
  The tool starts each vendor's own command line program under the user's own account, in the way the vendor documents for automation.
  Check each vendor's current terms before offering a hosted service.

## What exists today

- Core: all five commands, measured on three repositories (see `first-runs.md`).
- Team: `nightly`, `schedule` and `license` are implemented and tested.
  Shared history across machines and pull request comments are not built.
- License keys: Ed25519 signed, checked offline.
  `scripts/issue-license.ts` issues a key; the signing key is kept outside the repository.
- No payment flow, no hosted service, no customer.

## Decision, 2026-12-25: the Team code stays Apache-2.0

The whole repository is Apache-2.0, and it stays that way.
The key is sold as the supported way to run the Team features.
Under that license anyone may remove the license check, so the key is a convenience for honest buyers and not a technical barrier.

The option that was not taken: move `src/team.ts` and `src/license.ts` into a separate package under a commercial or source-available license.
It is stronger, and it needs a license text that a lawyer has read.
Versions 0.1.0 to 0.1.2 are published under Apache-2.0 with the Team code, and a later change of license does not take those copies back.

The reason for the decision: the measured risk for this kind of tool is that nobody uses it, not that users avoid paying.
Look at the decision again when a buyer asks for the Team features.

## Next steps

1. Run the first measurements on three repositories and write them down with their limits.
1. Decide the public name and check the package registry.
1. Publish the repository with one real report in the README.
1. Find five engineering leads who face an agent renewal.
