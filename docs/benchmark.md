# Benchmark

33 small changes written for this repo: 20 with one planted logic bug, 12 clean, and the
`tollbar demo` project. tollbar reviews each one like any commit. We planted these bugs ourselves,
so this shows what kind of thing tollbar catches with a given model, and how often it raises a false
alarm on a clean change. It is small: read it as "about half" or "nearly all", not as a percentage.
The number that matters for you is the one on your own history: `tollbar eval`.

This file is generated from the raw results in [bench/results/](../bench/results/) (`npm run bench -- --md`).

## Summary

| | baseline-haiku<br>claude-haiku-4-5-20251001<br>tollbar 0.3.17 (ce79957) | baseline-b<br>claude-sonnet-5-5<br>tollbar 0.3.17 (ce79957) | baseline-a<br>claude-sonnet-5-5<br>tollbar 0.3.17 (ce79957) |
|---|---|---|---|
| A rule sees it (9) | 9 of 9 | 9 of 9 | 9 of 9 |
| Visible in the change (10) | 26 of 30 | 30 of 30 | 30 of 30 |
| Needs the code of a function it calls (12) | 8 of 36 | 12 of 36 | 11 of 36 |
| Needs the callers of what changed (2) | 0 of 6 | 0 of 6 | 0 of 6 |
| False alarms on clean changes | 10 (9 blocking) | 11 (8 blocking) | 9 (6 blocking) |
| Planted bugs the second check dropped | 14 | 11 | 11 |
| Input tokens | 540k | 615k | 610k |
| Seconds per change (median) | 79 | 9 | 9 |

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
