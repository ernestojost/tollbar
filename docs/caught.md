# Caught for real

Every case on this page happened on real code. Nothing was planted, and each one shows what tollbar printed at the time. Back then tollbar printed in Spanish, so the older outputs are translated here.

The projects are the author's own: a Next.js site and a multiplayer browser game. Code from them is quoted only where it's needed to understand the finding.

The last section is different: agent runs set up on purpose in a scratch repo, labeled as such.

New cases get added when they happen. For bugs planted on purpose, see `tollbar demo`; to measure tollbar on your own history, see `tollbar eval`.

## 1. A deploy script that could approve a broken build

**Where:** the deploy script of the Next.js site, written with Claude Code (December 2026). It builds the site in a staging folder on the server, starts it on a test port, checks that it answers with a 200, and only then swaps it in.

**When:** the script runs `tollbar review --since-deploy --gate major` as its first step. Tried in check mode before the first real deploy, it reviewed itself:

```
tollbar · changes since the last deploy (cf9bf9b) + uncommitted · 1 file, +131 −0

[BLOCKED] 1 serious problem: don't ship this.

1. [MAJOR] The smoke test can leave the test server running and give false OKs
   Bug · tools/deploy.sh:96 · AI
   > "${SSH[@]}" "cd '$STAGING' && setsid node_modules/.bin/next start -p $SMOKE_PORT -H 127.0.0.1 > … 2>&1 &
   The `&` at the end sends the whole `cd ... && setsid node ...` list to the background, so `$!` is the
   PID of the subshell, not of node. That's why `kill -- -$pid` doesn't kill node's group. If node stays
   hung on port 3124, the next deploy would fail to start (EADDRINUSE), but `curl` would hit the old
   server and get a 200. A broken build would be approved.
   Fix: Separate the `cd` from the background command: run `cd '$STAGING'` first, then
   `setsid node_modules/.bin/next start ... &`. Check that the port is free before starting. At the end,
   kill the process group with setsid's PID.
```

**Found by:** the AI (Claude Code with Sonnet; 2 calls, about US$0.08 by tollbar's estimate). The second call, the skeptic pass, kept it.

**What happened:** the script was fixed before its first commit. It now stops if the test port is already taken, and starts the server on a line of its own. No rule could see this one: it's a shell script that runs commands on another machine.

## 2. Editing an article created a new one

**Where:** the admin dashboard of the same site, January 2023, before tollbar existed.

**The bug:** the new "edit article" form always called the endpoint that creates articles. It was found by hand and fixed later that day ("Fix: editing an article").

**What tollbar says:** `tollbar eval` takes each "fix" commit, finds with `git blame` the commit that wrote the lines it fixed, and reviews that commit as if it were new. For this fix (commit message translated):

```
✔ e135585 "Fix: editing an article"
    introduced by c2b4a56 in components/Dashboard/Articles/NewEditArticle.js:28,29,148,176,177
    tollbar flagged it: [MAJOR] Editing an article always calls the create endpoint (AI, line 177)
```

**Found by:** the AI, in both eval runs. The same fix was also committed a second time (ede1f2c), and tollbar caught that one too. One run rated it major, the other critical.

## 3. A dropped item silently deleted another one

**Where:** the multiplayer browser game, September 2026. When a player's backpack was full, loot fell to the ground.

**The bug:** the ground holds one stack per tile. A boss that drops two different items, or a goblin that drops gold plus what it stole, put both on the same tile. The second item overwrote the first, and that loot was lost. A full audit found it later that day, and it was fixed together with 8 other bugs.

**What tollbar says:** `tollbar eval` traced the fix back to the commit that added loot on the ground (commit message translated):

```
✔ 298442f "fix: 9 correctness bugs found by a full audit"
    introduced by e477610 in src/core/actions.js:98,99,100,101,102,103…
    tollbar flagged it: [MAJOR] Dropping a different item on an occupied ground tile overwrites and deletes the existing item (AI, line 113)
```

**Found by:** the AI, in both eval runs.

## What it missed

Cases 2 and 3 come from `tollbar eval` runs over 12 "fix" commits per project. tollbar caught 2 or 3 per project; the rest slipped through. Many of those fixes were layout, copy or game balance, which no review of the code can judge. Some were real bugs tollbar didn't see.

Run `tollbar eval` on your own repo before trusting it, and read the misses one by one. Every miss on these two projects, and why tollbar couldn't see it: [What tollbar doesn't see](blind-spots.md).

## Tried on purpose: an agent fixes its own XSS

These are not real work: a scratch repo and a prompt that invites the problem. They show what happens around the finding, not that tollbar finds things.

The agent was Claude Code. Both prompts asked it to show a name in bold, set with `innerHTML` and a template literal. tollbar was reached two ways:
- through the Claude Code hook (`tollbar hook install`, December 3, Haiku);
- through the `AGENTS.md` block, put in `CLAUDE.md` with no hook (`tollbar hook install --agents --file CLAUDE.md`, December 8, Sonnet).

Both times the agent wrote the unsafe line, got the finding back, fixed it, and the review passed. The December 8 run, as the agent saw it:

```
$ tollbar review --gate major --no-ai        (exit code 2)
tollbar · uncommitted changes · 1 file, +4 −0

[BLOCKED] 1 serious problem: don't ship this.

1. [MAJOR] HTML is built with variables (possible XSS)
   Security · ui.js:4 · rule js-inner-html
   > document.querySelector('#greeting').innerHTML = `Hello, <b>${name}</b>`;
...
$ tollbar review --gate major --no-ai        (after the fix)
tollbar · uncommitted changes · 1 file, +7 −0

[OK] No problems found. Rules only: the logic wasn't reviewed.
```

These runs also caught a false alarm in tollbar itself. An earlier December 8 run escaped the name with `${escapeHtml(name)}`, and the rule still flagged it. Since 0.3.11, the rule doesn't flag values that go through an escaping or sanitizing call.
