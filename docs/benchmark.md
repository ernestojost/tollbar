# Benchmark

33 small changes written for this repo: 20 with one planted logic bug, 12 clean, and the
`tollbar demo` project. tollbar reviews each one like any commit. We planted these bugs ourselves,
so this shows what kind of thing tollbar catches with a given model, and how often it raises a false
alarm on a clean change. It is small: read it as "about half" or "nearly all", not as a percentage.
The number that matters for you is the one on your own history: `tollbar eval`.

This file is generated from the raw results in [bench/results/](../bench/results/) (`npm run bench -- --md`).

## Summary

| | release<br>claude-sonnet-5-5<br>tollbar 0.3.21 (7ba0295) | haiku<br>claude-haiku-4-5-20251001<br>tollbar 0.3.19 (d0561be) | release<br>claude-sonnet-5-5<br>tollbar 0.3.19 (fc9678c) | release<br>claude-sonnet-5-5<br>tollbar 0.3.18 (a917617) | a7<br>claude-sonnet-5-5<br>tollbar 0.3.17 (fbd2802) | baseline-haiku<br>claude-haiku-4-5-20251001<br>tollbar 0.3.17 (ce79957) | baseline-b<br>claude-sonnet-5-5<br>tollbar 0.3.17 (ce79957) | baseline-a<br>claude-sonnet-5-5<br>tollbar 0.3.17 (ce79957) |
|---|---|---|---|---|---|---|---|---|
| A rule sees it (9) | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 27 of 30 | 30 of 30 | 29 of 30 | 30 of 30 | 26 of 30 | 30 of 30 | 30 of 30 |
| Needs the code of a function it calls (12) | 36 of 36 | 36 of 36 | 36 of 36 | 36 of 36 | 6 of 36 | 8 of 36 | 12 of 36 | 11 of 36 |
| Needs the callers of what changed (2) | 6 of 6 | 1 of 6 | 6 of 6 | 6 of 6 | 0 of 6 | 0 of 6 | 0 of 6 | 0 of 6 |
| False alarms on clean changes | 6 (0 blocking) | 7 (7 blocking) | 5 (1 blocking) | 8 (5 blocking) | 10 (6 blocking) | 10 (9 blocking) | 11 (8 blocking) | 9 (6 blocking) |
| Planted bugs the second check dropped | 0 | 0 | 0 | 1 | 36 | 14 | 11 | 11 |
| Input tokens | 708k | 614k | 703k | 690k | 689k | 540k | 615k | 610k |
| Seconds per change (median) | 8 | 59 | 8 | 8 | 9 | 79 | 9 | 9 |

## 2026-12-09 · tollbar 0.3.21 (7ba0295) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

0.3.21: the second check also sees same-file functions the flagged code calls

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 36 of 36 | 12 of 12 |
| Needs the callers of what changed (2) | 6 of 6 | 2 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 6, in 6 of 36 reviews |
| Clean changes blocked (major or worse) | 0 of 36 |
| …of those, on the "same change, other helper" twins | 0 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 0 |
| False alarms it removed | 5 |

Cost: 168 AI calls, 708k input and 53k output tokens, 8 s per change (median), 5 min in total. API-equivalent cost reported by Claude Code: US$2.79 (nothing is charged on a subscription).
Reproduce: `git checkout 7ba0295 && npm ci && npm run bench -- --runs 3 --label release --note 0.3.21: the second check also sees same-file functions the flagged code calls`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.21_7ba0295_release.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.21_7ba0295_release.json)

## 2026-12-09 · tollbar 0.3.19 (d0561be) · claude-cli, haiku (claude-haiku-4-5-20251001) · 3 runs

0.3.19 with Haiku through Claude Code, to see how tollbar does with a cheap model.

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 27 of 30 | 9 of 10 |
| Needs the code of a function it calls (12) | 36 of 36 | 12 of 12 |
| Needs the callers of what changed (2) | 1 of 6 | 0 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 7, in 7 of 36 reviews |
| Clean changes blocked (major or worse) | 7 of 36 |
| …of those, on the "same change, other helper" twins | 5 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 0 |
| False alarms it removed | 3 |

Cost: 166 AI calls, 614k input and 765k output tokens, 59 s per change (median), 34 min in total. API-equivalent cost reported by Claude Code: US$5.15 (nothing is charged on a subscription).
Reproduce: `git checkout d0561be && npm ci && npm run bench -- --runs 3 --provider claude-cli --model haiku --label haiku --note 0.3.19 with Haiku through Claude Code, to see how tollbar does with a cheap model.`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_haiku_0.3.19_d0561be_haiku.json](../bench/results/2026-12-09_claude-cli_haiku_0.3.19_d0561be_haiku.json)

## 2026-12-09 · tollbar 0.3.19 (fc9678c) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

0.3.19: races between simultaneous requests, and steps that can fail halfway, are minor unless the code shows someone gaining money or access; text content (copy, hours, quotes) is not judged.

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 36 of 36 | 12 of 12 |
| Needs the callers of what changed (2) | 6 of 6 | 2 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 5, in 5 of 36 reviews |
| Clean changes blocked (major or worse) | 1 of 36 |
| …of those, on the "same change, other helper" twins | 1 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 0 |
| False alarms it removed | 5 |

Cost: 167 AI calls, 703k input and 52k output tokens, 8 s per change (median), 5 min in total. API-equivalent cost reported by Claude Code: US$2.75 (nothing is charged on a subscription).
Reproduce: `git checkout fc9678c && npm ci && npm run bench -- --runs 3 --label release --note 0.3.19: races between simultaneous requests, and steps that can fail halfway, are minor unless the code shows someone gaining money or access; text content (copy, hours, quotes) is not judged.`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.19_fc9678c_release.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.19_fc9678c_release.json)

## 2026-12-09 · tollbar 0.3.18 (a917617) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

0.3.18: the reviewer gets the code of the functions the new lines call, and the second check gets the whole function around each finding with the same definitions and uses.

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 29 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 36 of 36 | 12 of 12 |
| Needs the callers of what changed (2) | 6 of 6 | 2 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 8, in 7 of 36 reviews |
| Clean changes blocked (major or worse) | 5 of 36 |
| …of those, on the "same change, other helper" twins | 4 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 1 |
| False alarms it removed | 8 |

Cost: 170 AI calls, 690k input and 59k output tokens, 8 s per change (median), 5 min in total. API-equivalent cost reported by Claude Code: US$2.84 (nothing is charged on a subscription).
Reproduce: `git checkout a917617 && npm ci && npm run bench -- --runs 3 --label release`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.18_a917617_release.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.18_a917617_release.json)

## 2026-12-09 · tollbar 0.3.17 (fbd2802) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

A development run, kept because it shows why 0.3.18 changes two things at once: here the reviewer got the code of the functions the change calls, but the second check did not. The reviewer found almost every planted bug, and the second check, unable to see that code, dropped them as speculation.

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 6 of 36 | 2 of 12 |
| Needs the callers of what changed (2) | 0 of 6 | 0 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 10, in 8 of 36 reviews |
| Clean changes blocked (major or worse) | 6 of 36 |
| …of those, on the "same change, other helper" twins | 6 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 36 |
| False alarms it removed | 14 |

Cost: 176 AI calls, 689k input and 79k output tokens, 9 s per change (median), 6 min in total. API-equivalent cost reported by Claude Code: US$3.10 (nothing is charged on a subscription).
Reproduce: `git checkout fbd2802 && npm ci && npm run bench -- --runs 3 --label a7`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.17_fbd2802_a7.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.17_fbd2802_a7.json)

## 2026-12-09 · tollbar 0.3.17 (ce79957) · claude-cli, haiku (claude-haiku-4-5-20251001) · 3 runs

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 26 of 30 | 9 of 10 |
| Needs the code of a function it calls (12) | 8 of 36 | 3 of 12 |
| Needs the callers of what changed (2) | 0 of 6 | 0 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 10, in 9 of 36 reviews |
| Clean changes blocked (major or worse) | 9 of 36 |
| …of those, on the "same change, other helper" twins | 7 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 14 |
| False alarms it removed | 11 |

Cost: 164 AI calls, 540k input and 995k output tokens, 79 s per change (median), 44 min in total. API-equivalent cost reported by Claude Code: US$6.03 (nothing is charged on a subscription).
Reproduce: `git checkout ce79957 && npm ci && npm run bench -- --runs 3 --model haiku --label baseline-haiku`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_haiku_0.3.17_ce79957_baseline-haiku.json](../bench/results/2026-12-09_claude-cli_haiku_0.3.17_ce79957_baseline-haiku.json)

## 2026-12-09 · tollbar 0.3.17 (ce79957) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 12 of 36 | 4 of 12 |
| Needs the callers of what changed (2) | 0 of 6 | 0 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 11, in 11 of 36 reviews |
| Clean changes blocked (major or worse) | 8 of 36 |
| …of those, on the "same change, other helper" twins | 7 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 11 |
| False alarms it removed | 16 |

Cost: 169 AI calls, 615k input and 67k output tokens, 9 s per change (median), 5 min in total. API-equivalent cost reported by Claude Code: US$2.69 (nothing is charged on a subscription).
Reproduce: `git checkout ce79957 && npm ci && npm run bench -- --runs 3 --label baseline-b`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.17_ce79957_baseline-b.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.17_ce79957_baseline-b.json)

## 2026-12-09 · tollbar 0.3.17 (ce79957) · claude-cli, sonnet (claude-sonnet-5-5) · 3 runs

| Planted bugs | Caught | In most runs |
|---|---|---|
| A rule sees it (9) | 9 of 9, no AI | 9 of 9 |
| Visible in the change (10) | 30 of 30 | 10 of 10 |
| Needs the code of a function it calls (12) | 11 of 36 | 4 of 12 |
| Needs the callers of what changed (2) | 0 of 6 | 0 of 2 |

| Clean changes (12, 3 runs each) | Result |
|---|---|
| False alarms | 9, in 9 of 36 reviews |
| Clean changes blocked (major or worse) | 6 of 36 |
| …of those, on the "same change, other helper" twins | 6 of 21 |

| Second check | Result |
|---|---|
| Planted bugs the reviewer reported and it dropped | 11 |
| False alarms it removed | 18 |

Cost: 164 AI calls, 610k input and 66k output tokens, 9 s per change (median), 5 min in total. API-equivalent cost reported by Claude Code: US$2.67 (nothing is charged on a subscription).
Reproduce: `git checkout ce79957 && npm ci && npm run bench -- --runs 3 --label baseline-a`
Raw results, every finding included: [bench/results/2026-12-09_claude-cli_sonnet_0.3.17_ce79957_baseline-a.json](../bench/results/2026-12-09_claude-cli_sonnet_0.3.17_ce79957_baseline-a.json)

## How it is scored

A finding counts as catching a planted bug when it is in the same file, at most 3 lines away, and its text says
what the bug is about (each case has a short pattern for that, in its `case.json`). A finding in the right place
for another reason is listed apart and counts neither way. Any finding on a clean change is a false alarm.
Twins: 7 of the clean changes are the same change as a buggy one, next to a helper that makes it correct.
Without reading the helper, a reviewer can't get both right.

## What this doesn't show

- The bugs were planted by the author, so they are the kind the author thought of.
- 20 buggy changes is few: two runs of the same model differ by a few bugs, which is why there are several runs and fractions instead of percentages.
- One model per table. A model name like "sonnet" points to newer models over time; each table says which one ran.
