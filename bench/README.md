# The benchmark

A fixed set of small changes, each reviewed by tollbar like any commit, scored against bugs we planted.
It answers two questions for a given model: what kind of bug does tollbar catch, and how often does it
raise a false alarm on a change that is fine. The latest published numbers are in
[docs/benchmark.md](../docs/benchmark.md).

The bugs were planted by us, so this is a yardstick for comparing models and tollbar versions, not a
promise about your code. The number that matters for you is on your own history: `tollbar eval`.

## Run it

```sh
npm ci
npm run bench                      # 3 runs of every case with claude-cli, sonnet
npm run bench -- --model haiku     # another model
npm run bench -- --config my-ai.yml   # any other AI tollbar supports, set up like ~/.tollbar/config.yml
npm run bench -- --no-ai           # rules only: fast, free, checks the cases
```

It calls the AI for real, on your account: 3 runs are 99 reviews, each one a review call plus the
second check. The time and tokens of the last published run are in docs/benchmark.md.
Your own tollbar config, usage and monthly cap are not read or touched; the bench writes its own
config to a temporary folder (`--config file` to use yours instead).

| Option | |
|---|---|
| `--runs 3` | How many times each case is reviewed. Models don't answer the same way twice. |
| `--provider`, `--model`, `--effort` | Which AI, as in tollbar's config. |
| `--label name` | Name of the results file (`bench/results/local/<label>.json`). |
| `--only id,id`, `--set dev\|holdout` | Some cases only. |
| `--concurrency 3` | Reviews at a time. |
| `--resume` | Go on after a stop, or retry the reviews that failed. |
| `--verbose` | List every false alarm and every "right place, other reason". |
| `--show-holdout` | Also show the held-out cases one by one (see below). |
| `--publish` | Write to `bench/results/` instead of `local/`. Needs every case, 3 runs or more, no failed review and nothing uncommitted in `src/` or `bench/cases/`. Then `npm run bench -- --md`. |
| `--compare a.json b.json` | Which planted bugs were gained or lost between two results. |
| `--rescore file.json` | Score a results file again (no AI). |
| `--md` | Write `docs/benchmark.md` from `bench/results/*.json`. |

## The cases

`bench/cases/<id>/` holds `case.json`, `base/` (the project before the change) and `change/` (the files
the "agent" changed, whole). The bench commits `base/`, then `change/` on top with `message`, and
reviews that commit.

```json
{
  "name": "Cache TTL in milliseconds passed to a helper that takes seconds",
  "lang": "js",
  "set": "dev",
  "twin": "js-ttl-ms-ok",
  "message": "Cache the product list for 15 minutes",
  "planted": [
    {
      "file": "routes/products.js",
      "match": "cache.set(",
      "needs": "def",
      "type": "units",
      "about": "second|millisecond|\\bms\\b|unit|1000",
      "what": "The list is cached for 250 hours, not 15 minutes: cache.set takes seconds"
    }
  ]
}
```

- `match`: a piece of the line with the bug, found once in `change/<file>`.
- `needs`: what a reviewer must read to see it. `diff`: the change alone. `def`: the code of a function
  the change calls. `use`: the code that calls what changed. `rule`: a tollbar rule sees it (the demo).
- `about`: a short pattern (case-insensitive) that the finding's text must match, so a style remark on
  the next line doesn't count as catching the bug.
- A clean case has `"planted": []`. Any finding on it is a false alarm.
- **Twins**: a clean case with exactly the same `change/` as a buggy one, next to a different helper in
  `base/` that makes it correct. A reviewer that doesn't read the helper can't get both right.
- **Holdout**: 7 buggy and 3 clean cases are `"set": "holdout"`. Their results only show up in the
  totals, unless `--show-holdout`. Prompts are tuned looking at `dev`; if `dev` gets better and
  `holdout` doesn't, that's overfitting.
- `demo` is `tollbar demo`'s project (`examples/demo`), with its 13 planted problems.

## How it is scored

A finding catches a planted bug when it is in the same file, at most 3 lines away, and matches `about`.
In the right place for another reason: listed apart, counts neither way. Anywhere else: an extra (on a
clean case, a false alarm; blocking when major or worse). Findings that tollbar's second check dropped
are scored too: a planted bug it dropped is "killed", a false alarm it dropped is "removed". A review
where the AI failed twice is left out, not counted as a miss.

The results keep every finding and the planted bugs as they were resolved, not just the score, so they
can be scored again later (`--rescore`).

## Adding or changing a case

Edit or add a folder, then `npm test` (it checks every case loads and that the rules flag no clean case)
and `npm run bench -- --no-ai`. Any change to the cases changes their hash, printed with every result:
results with different hashes are not comparable, and the next published result starts a new series.
