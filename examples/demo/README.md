# The `tollbar demo` sample project

A small online shop (Node + Express) used by `tollbar demo`. Nothing here is meant to run.

- `base/` is the project as it was.
- `change/` is what a coding agent changed on top of it: files added or rewritten. That change has
  13 problems planted on purpose, listed in `planted.json`.

`tollbar demo` copies both into a temporary folder, commits them as two commits, reviews the second
one like any other change, and checks the result against `planted.json`.

Two files are stored under other names so they don't look like the real thing to tools that scan
this repo or the npm package: `change/dot-env` becomes `.env`, and the `{{FAKE_STRIPE_KEY}}` marker
becomes a random fake key when the demo runs.

These bugs were planted by us, so a good score here only shows what kind of thing tollbar catches.
The number that matters is on your own commits: `tollbar eval`.
