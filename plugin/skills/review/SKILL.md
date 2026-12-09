---
description: Review this session's changes with tollbar (rules, plus the AI in your tollbar settings) and fix what is serious.
argument-hint: "[--no-ai] [--since <commit>]"
disable-model-invocation: true
allowed-tools: Bash(tollbar review *)
---

Review the work of this session with tollbar, then fix what is serious.

1. From the repository root, run this with a timeout of at least 5 minutes (with AI it can take a while):

   ```sh
   tollbar review --gate major $ARGUMENTS
   ```

   It reviews the uncommitted work, or the last commit when nothing is uncommitted. If you committed during this session and the options above have no `--since`, review all of it: add `--since <the commit this session started from>`.

2. Read the result:
   - Exit code 0: nothing serious. Tell the user in one or two lines, and mention the minor findings if there are any.
   - Exit code 2: something serious. Fix the findings that are real, then run the same command again. Do this at most twice; after that, list what is still flagged.
   - Exit code 4: the AI was configured but did not run. Say so; the rules still ran.
   - Any other failure: show the error and stop.

3. Rules that always apply:
   - If a finding looks like a false alarm, do not ignore it on your own. Explain why to the user; they decide whether to record it with `tollbar ignore <n>`. Never run `tollbar ignore` or `tollbar trust` yourself.
   - If the `tollbar` command is not found, tell the user to install it with `npm install -g @ernestojost/tollbar`. Do not install it.
   - Do not commit, and do not change tollbar's settings.
