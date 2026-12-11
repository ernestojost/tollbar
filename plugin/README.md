# tollbar plugin for Claude Code

When Claude Code says it's done, tollbar reviews what the session changed and hands serious problems back to the agent to fix. Rules only by default (under 2 seconds); with AI it also reviews the logic and compares what you asked with what changed.

The plugin is only the wiring: it runs the tollbar CLI you have installed.

```bash
npm install -g @ernestojost/tollbar
claude plugin marketplace add ernestojost/tollbar
claude plugin install tollbar@tollbar
```

Inside Claude Code: `/plugin marketplace add ernestojost/tollbar`, then `/plugin install tollbar@tollbar`. With AI: `/plugin configure tollbar@tollbar`. Review on demand: `/tollbar:review`.

## What it runs

- Two hooks: `SessionStart` notes the commit the session started from, and `Stop` reviews everything changed since then, commits included. Both run `node "${CLAUDE_PLUGIN_ROOT}/scripts/run.mjs"`, which calls the `tollbar` command you installed with npm.
- The skill `/tollbar:review` runs a review when you ask for one.
- The plugin installs nothing and downloads nothing. If the `tollbar` command is missing, it says so once and does nothing else.

## What leaves your machine

- **Rules only (the default):** nothing, unless you ran `tollbar setup`. Then tollbar may look up the name of an imported package on the public npm registry (`registry.npmjs.org`), only when `package.json` doesn't declare it, to catch packages that don't exist. Only the package name is sent.
- **With AI turned on:** the changed code and some surrounding context go to the AI you chose in `tollbar setup`: your own Claude Code, an API you pay for, or a local model. When that AI is your Claude Code or a local model, your last messages to Claude in the session go too, to compare what you asked with what changed. Nothing goes to the author of tollbar, and there is no tollbar server.
- `.env` files, private keys, database dumps and logs are never sent, and recognized secrets in other files are replaced with `[REDACTED]` first.
- `tollbar review --dry-run` shows what would be sent and where, and sends nothing.

Full details for security reviews: https://github.com/ernestojost/tollbar/blob/main/docs/security.md

Guide: https://ernestojost.github.io/tollbar/guide.html#claude-code-plugin

License: MIT
