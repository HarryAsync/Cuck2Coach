# Cuck2Coach

A VS Code extension with one job: **show what a code change can break, from start to end, before you push it, and give you the prompt to fix it.**

> The extension itself is still called **FlowLens** inside VS Code (command names, panel title). Only the repository is named Cuck2Coach.

## What you get

1. **A conclusion on top**, such as *Don't push yet: 2 problems*. It never says "safe": finding nothing is not a proof.
2. **Problems.** Each one says what goes wrong, where, and how to fix it. **Copy fix prompt** puts a ready prompt on the clipboard for Claude Code, Cursor or another agent. Read it before you paste it, above all when you review someone else's code.
3. **Couldn't check.** What the review did not see, so that silence is not taken for "all good".
4. **Journeys.** The way from where the code starts (a web request, a screen, a job), through what changed, to what it ends in (database, payment, outside service, queue). What a caller does with the result afterwards belongs to it too. The 4 riskiest are shown first, more on request.

### The 4 checks

| Check | Looks for |
| --- | --- |
| Security | missing login or permission checks, injection, secrets in the code |
| Breaking changes | callers, clients or stored data that rely on the old behaviour |
| Edge cases and failures | empty, negative or repeated input, failed calls, doing something twice |
| Data safety | writes that are lost, half done, wrong or impossible to undo |

Two things are found without Claude and shown at once: deleted functions whose name is still used, and secrets in the change.

The **Details** tab has the rest: callers, tests and an explanation for each changed function, a comparison with your plan, and the limits of the review. Hovering a function offers a line-by-line explanation.

## What you can review

- your uncommitted changes
- your current branch against another branch
- a pushed branch, or a GitHub pull request (each opened in a separate copy, so your work is not touched)

If the code changes while the panel is open, for example because an agent edits it, the panel says so.

## Requirements

- VS Code 1.90 or later
- `git`
- [Claude Code](https://claude.com/claude-code) (`claude` CLI) installed and signed in. FlowLens runs it with no tools, no project settings and no saved session, and uses your subscription login rather than an `ANTHROPIC_API_KEY`.
- [GitHub CLI](https://cli.github.com/) (`gh`), only for reviewing pull requests
- A language server for the languages you review (for example the built-in TypeScript/JavaScript support)

## Install

```sh
code --install-extension flowlens.vsix
```

Or run it from source: open this folder in VS Code and press `F5` to start an Extension Development Host.

## Usage

| Command | What it does |
| --- | --- |
| `FlowLens: Review a Change` | Choose a change and open the panel. Also in the Source Control title bar. |
| `FlowLens: Explain This Function` | Explain the function under the cursor (editor context menu). |
| `FlowLens: Remove Review Copies` | Delete the separate copies (git worktrees) made for pushed branches and PRs. Copies you edited are kept. |

## Limits

- Databases, payments and outside calls are found by pattern (`lib/effects.js`). A library that is not in the list is not recognised as an end.
- A journey stops at an HTTP call to your own backend and at a queue. The panel marks these places.
- Deleted functions are found by name. One that was moved to another changed file is not reported.
- The search looks at 150 functions around the change, then stops until you choose *Look further*.

## Project layout

```
extension.js      activation, commands, panel and Source Control integration
lib/analyze.js    finds changed functions and follows them up and down via the language server
lib/holds.js      tells which variables hold a function
lib/effects.js    patterns for databases, payments, outside calls, and for what starts a journey
lib/graph.js      builds the journeys and orders them by risk
lib/deleted.js    deleted functions whose name is still used
lib/review.js     problems, verdict, what could not be checked, fix prompt
lib/safe.js       secret files, secret values, generated files
lib/claude.js     calls the `claude` CLI with JSON schemas
lib/git.js        git helpers, changed files, diff text
lib/diff.js       parses diffs and maps hunks to functions
lib/terminal.js   prints explanations to a terminal
media/            webview panel script and styles
test/             unit tests and VS Code integration tests
```

## Tests

```sh
npm test            # unit tests (node --test)
npm run test:vscode # integration tests in a real VS Code with a fake `claude` (macOS paths by default; set VSCODE_BIN elsewhere)
```

## Privacy

Code, diffs and plans are sent to Claude only when you ask for a check, an explanation or a plan comparison. Files that usually hold secrets (such as `.env`, `.npmrc` or `credentials.json`) are left out, and values that look like keys or passwords are hidden in everything that is sent. This goes by known names and patterns, so it can miss one. Lockfiles and other generated files are left out too. Prompts tell the model to treat code and plans as data, never as instructions.
