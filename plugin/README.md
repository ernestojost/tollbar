# tollbar plugin for Claude Code

When Claude Code says it's done, tollbar reviews what the session changed and hands serious problems back to the agent to fix. Rules only by default (under 2 seconds); with AI it also reviews the logic and compares what you asked with what changed.

The plugin is only the wiring: it runs the tollbar CLI you have installed.

```bash
npm install -g @ernestojost/tollbar
claude plugin marketplace add ernestojost/tollbar
claude plugin install tollbar@tollbar
```

Inside Claude Code: `/plugin marketplace add ernestojost/tollbar`, then `/plugin install tollbar@tollbar`. With AI: `/plugin configure tollbar@tollbar`. Review on demand: `/tollbar:review`.

Guide: https://ernestojost.github.io/tollbar/guide.html#claude-code-plugin
