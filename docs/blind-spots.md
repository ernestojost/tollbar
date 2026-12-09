# What tollbar doesn't see

tollbar reads a change. It doesn't run your app, look at your screen or know what you meant. This page lists the gaps that leaves, with real numbers from the author's own projects. Use it to see what still needs a test, a look at the page, or you.

For what it did catch on the same projects, see [Caught for real](caught.md).

## What the AI gets, and nothing more

For each changed file, the AI gets:

- the diff;
- the whole file when it has up to 250 lines, otherwise the lines around each change;
- the code of up to 6 functions the new lines call, found with one `git grep` in the same repo;
- up to 5 places that use each name the change touches, for up to 8 names;
- your project rules (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.tollbar/rules.md`…) and the false alarms you marked;
- what you asked for, when you pass `--task` or tollbar runs from the Claude Code hook.

It doesn't run the code or the tests. It doesn't open the app or look at images and CSS as rendered. It doesn't read your database, call your server, or open other repos. Files with secrets or data (`.env`, keys, dumps, logs) are checked by the rules only; the AI never gets them.

A change too big for the AI goes in parts, up to 6 parts of about 60,000 tokens. Past that, the files left out are listed and the verdict says the AI didn't see everything. `--require-ai` turns that into a failure.

The rules know JavaScript/TypeScript, Python and PHP/WordPress, plus config and `.env` files. In other languages you get the AI and the rules that don't depend on the language: secrets, sensitive files, code an AI cut short with a "rest of the code" comment, placeholder text.

## What it missed on real code

`tollbar eval` takes "fix" commits, finds the commit that wrote the lines each one fixed, and reviews that commit as if it were new. It was run on 12 fix commits each from two of the author's projects, a Next.js site and a multiplayer browser game, with Claude Code (Sonnet), in December 2026.

tollbar caught 5 of the 24 (3 and 2). These are the 19 it missed, grouped by why:

| Why it was missed | Misses | What the fix was about |
|---|---|---|
| Data or copy | 2 | a wrong phone number in the footer; a new loot item with no display name |
| Look and layout | 8 | a sidebar covering the page on small screens (2); spacing moved so every section ends the same (2); the wrong cell of a sprite sheet (2); a status line where each message overwrote the last; buttons added to a panel |
| A choice the author changed later | 3 | which pages go in the sitemap (2); letting players equip items that weren't in their hotbar |
| Only shows when it runs, or lives elsewhere | 3 | scroll animations stuck invisible after a fast scroll; a contact form posting to an endpoint whose name only the backend knows; 7 client bugs about timing and message order |
| Not a bug | 2 | a refactor, and a new feature whose commit message said "fix" |
| Logic you can see in the code | 1 | quests that got stuck when finished out of order |

3 of the 19 are the same fix committed twice on two branches, so they count twice.

**The one tollbar could have caught.** The AI did flag the quest bug. The second check, the one that tries to refute each finding, dropped it: it only saw the function around the finding, not the one that decides the quest order, so it called the finding speculation. Since 0.3.21 the second check gets that function too. On a replay it still drops this finding, now with a reason taken from the code: the player can craft the item again. Whether that's good enough depends on the game. The second check makes calls like this, and sometimes it's wrong.

Some of these commits bundle several fixes ("7 bugs", "6 bugs reported live"). One or two of the bugs inside them might have been visible in the code: for example, a goblin that forgot it was running away after a server restart.

## Planted bugs vs. real ones

On the [benchmark](benchmark.md), 0.3.21 found every bug: 30 of 30, 36 of 36 and 6 of 6. On real fix commits it found 5 of 24. Both numbers are true. Every benchmark bug was written to be visible in the code, and most real fixes weren't about code you can read.

Run `tollbar eval --limit 10` on your own repo before trusting tollbar, and read each miss.

## Where to look instead

- **Look and layout:** open the page. A screenshot in the PR, or a visual test such as Playwright's `toHaveScreenshot`, catches what a code review can't.
- **Data and copy:** someone who knows the content has to read it. tollbar only flags placeholder text left in by mistake.
- **Behavior when it runs:** tests. tollbar flags tests that assert nothing, but it doesn't run them.
- **Other systems:** a test that calls the real API, or one repo for both sides so a review sees both. tollbar only searches the repo it runs in.
- **Product choices:** you. tollbar checks what changed against what you asked for (`--task`, or the Claude Code conversation), but it can't tell you asked for the wrong thing.

## Where it's noisy

In the benchmark's 36 reviews of clean changes, 0.3.21 raised 6 false alarms, all minor, none blocking. They were the same two, three times each: an error said to be unhandled when the app already answers it with a 409, and a 15-minute cache said to need clearing.

When tollbar flags something that's fine, mark it with `tollbar ignore <n> --reason "..."`. The next reviews take it into account.
