# Cuck2Coach

A VS Code extension that helps you **understand a code change before you push it**. It maps the flows a change touches, shows its impact on callers, explains changed functions line by line, checks the change against your plan, and quizzes you on it.

> The extension itself is still called **FlowLens** inside VS Code (command names, panel title). Only the repository is named Cuck2Coach.

## Features

- **Review a change**: pick what to compare:
  - your uncommitted changes
  - your current branch against another branch
  - a pushed branch (opened in a separate copy, so your work is not touched)
  - a GitHub pull request (also opened in a separate copy)
- **Flows and impact**: uses the language server (document symbols and call hierarchy) to find changed functions, the functions that call them, and the flows they belong to. Test code is marked separately.
- **Line-by-line explanations**: hover a changed function or run *FlowLens: Explain This Function* to get what it does, how its behaviour changed, what a reviewer should check, and one sentence per line. Answers are cached, so each function costs one request.
- **Plan check**: paste your plan (or use the PR description) and see each item marked *done*, *partial* or *missing*, plus behaviour the diff adds that the plan doesn't mention.
- **Quiz**: five questions with answers and source locations, to test that you really understand the change.
- **Source Control view**: changed files are listed in their own Source Control group with diffs.

## Requirements

- VS Code 1.90 or later
- `git`
- [Claude Code](https://claude.com/claude-code) (`claude` CLI) installed and signed in. FlowLens runs it with no tools, no project settings and no saved session, and uses your subscription login rather than an `ANTHROPIC_API_KEY`.
- [GitHub CLI](https://cli.github.com/) (`gh`), only for reviewing pull requests
- A language server for the languages you review (for example the built-in TypeScript/JavaScript support)

## Install

Install the packaged extension from this repo:

```sh
code --install-extension flowlens.vsix
```

Or run it from source: open this folder in VS Code and press `F5` to start an Extension Development Host.

## Usage

| Command | What it does |
| --- | --- |
| `FlowLens: Review a Change` | Choose a change to review and open the FlowLens panel. Also available from the Source Control title bar. |
| `FlowLens: Explain This Function` | Explain the function under the cursor (editor context menu). |
| `FlowLens: Remove Review Copies` | Delete the separate copies (git worktrees) made for pushed branches and PRs. Copies you edited are kept. |

## Project layout

```
extension.js        activation, commands, panel and Source Control integration
lib/analyze.js      finds changed functions, callers and flows via the language server
lib/claude.js       calls the `claude` CLI with JSON schemas for explain / plan / quiz
lib/diff.js         parses diffs and maps hunks to functions
lib/git.js          git helpers, changed files, diff text, secret-file filtering
lib/graph.js        builds flows and upstream callers from the call graph
lib/terminal.js     prints answers to a terminal
media/              webview panel script and styles
test/               unit tests and VS Code integration tests
```

## Tests

```sh
npm test            # unit tests (node --test)
npm run test:vscode # integration tests in a real VS Code with a fake `claude` (macOS paths by default; set VSCODE_BIN elsewhere)
```

## Privacy

Code, diffs and plans are sent to Claude only when you ask for an explanation, plan check or quiz. Files that look like secrets (such as `.env`) are left out of the diff that is sent. Prompts tell the model to treat code and plans as data, never as instructions.
