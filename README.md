# Cuck2Coach

A VS Code extension that helps you **understand a code change before you push it**. It shows the flows a change touches in plain words, what changed in each step, and explains the code beside it.

> Inside VS Code the extension is called **C2C** (command names, panel title). Its internal id is still `local.flowlens`, so that updates replace the installed version.

## Features

- **Review a change**: pick what to compare:
  - your uncommitted changes
  - your current branch against another branch
  - a pushed branch (opened in a separate copy, so your work is not touched)
  - a GitHub pull request (also opened in a separate copy)
- **Flows in plain words**: git and the language server find the changed functions and what is connected to them; Claude only writes the names, such as "User declines a call". The code decides the steps, so none are invented. Without Claude you see the names from the code.
- **One flow per action**: if several screens lead to the same changed function, they are one flow with "Starts from 4 places". A start-up function that leads to many changed actions does not swallow them.
- **Main steps or full flow**: the short view shows where a flow starts and up to 8 changed steps, with helpers folded behind "+3". Open one, or switch to *Full flow*. "+" looks up what a helper calls, as deep as you like, until code outside the project. Click a step for its diff (or its code when it did not change), and go through them with *Previous* and *Next* or the arrow keys: main steps only in the short view, every step shown in the full one. The function name is under each step. In the editor, the function of the step you are on has a blue box around it, so it stands out when the whole file is green.
- **Explanations beside the code**: during a review, Claude explains the changed functions in the background, and any other function in the project once your cursor stops in it for a second. The summary appears above the function, the note for your current line at its end, and everything in the hover. Answers are kept, so the same code is not asked about twice. What changed and the explanation are a few short sentences each, also for a long function. Each function takes two requests (summary and line notes), more line notes for very long ones; a review starts at most 60 by itself.
- **Off switch**: *Automatic explanations* in the panel, or the setting `c2c.autoExplain`. Then nothing is explained until you click.
- **Nothing hidden silently**: changed files that are in no flow (settings, styles, tests, deleted files) are listed below the flow.
- **Source Control view**: changed files are listed in their own Source Control group with diffs.

## Requirements

- VS Code 1.90 or later
- `git`
- [Claude Code](https://claude.com/claude-code) (`claude` CLI) installed and signed in. C2C runs it with no tools, no project settings and no saved session, and uses your subscription login rather than an `ANTHROPIC_API_KEY`.
- [GitHub CLI](https://cli.github.com/) (`gh`), only for reviewing pull requests
- A language server for the languages you review (for example the built-in TypeScript/JavaScript support)

## Install

Install the packaged extension from this repo:

```sh
code --install-extension c2c.vsix
```

Or run it from source: open this folder in VS Code and press `F5` to start an Extension Development Host.

## Usage

| Command | What it does |
| --- | --- |
| `C2C: Review a Change` | Choose a change to review and open the C2C panel. Also available from the Source Control title bar. |
| `C2C: Explain This Function` | Explain the function under the cursor, with or without a review (editor context menu). |
| `C2C: Remove Review Copies` | Delete the separate copies (git worktrees) made for pushed branches and PRs. Copies you edited are kept. |

## Project layout

```
extension.js        activation, commands, panel and Source Control integration
lib/analyze.js      finds changed functions, callers and flows via the language server
lib/answers.js      keeps Claude's explanations on disk
lib/claude.js       calls the `claude` CLI with JSON schemas for summary / lines / names
lib/diff.js         parses diffs and maps hunks to functions
lib/git.js          git helpers, changed files, secret-file check
lib/graph.js        builds flows and their main steps from the call graph
lib/holds.js        tells functions kept in variables from other values
lib/queue.js        runs Claude requests a few at a time, what you look at first
media/              webview panel script and styles
test/               unit tests and VS Code integration tests
```

## Tests

```sh
npm test            # unit tests (node --test)
npm run test:vscode # integration tests in a real VS Code with a fake `claude` (macOS paths by default; set VSCODE_BIN elsewhere)
```

## Limits

- Links through events, HTTP, queues or configuration are not followed, so such a flow can appear in two pieces.
- Callers are followed up to 4 levels, and for about 30 seconds. The panel says when there are more.
- The first review of a large project waits for the language server to load it. A 57-file change in a monorepo took about a minute.

## Privacy

With automatic explanations on (the default), starting a review sends the code of changed functions, and the first lines of the functions around them, to Claude; so does opening a function in the reviewed project. With them off, code is sent only when you ask. Files that look like secrets (such as `.env`) are never sent. Prompts tell the model to treat code as data, never as instructions.
