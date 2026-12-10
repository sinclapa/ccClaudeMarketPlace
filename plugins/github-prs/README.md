# github-prs

A Claude Code mod that keeps a **GitHub PRs** pane beside the chat. The pane lists open pull requests with each one's check status (✔ success, ✘ failed, ● running, ○ expected) and the latest build on each repository's default branch. The pane refreshes on a timer.

Under a PR whose build failed, the pane lists each failed check (for GitHub Actions, `workflow / job`) as a link to its log, with up to three of its error lines: the run's failure annotations, such as a compiler error with its file and line, or else the check's own summary.

When a build it is watching turns **failed**, the mod raises a toast and a native desktop notification. The first poll after the mod starts only records the current state, so builds that had already failed don't trigger alerts.

## Setup

The mod gets its token from the GitHub CLI: if `gh auth status` shows you signed in, there is nothing to set. Otherwise run `gh auth login`, or set `GH_TOKEN` or `GITHUB_TOKEN`.

Options, in `/config` under `github-prs`:

| Option | Default | Meaning |
| --- | --- | --- |
| Repositories | (empty) | Comma-separated `owner/repo`. If empty, the mod uses the repository of the session's folder, or else shows the PRs you authored and the PRs awaiting your review |
| Poll interval (seconds) | `60` | Minimum 15 |
| GitHub token | (empty) | Optional; saved in plain text in settings.json |
| GitHub API URL | `https://api.github.com` | `https://<host>/api` for GitHub Enterprise Server |

## Use

- `/prs` opens the pane (expanded) and refreshes it.
- The pane docks on the right in Claude Code's fullscreen layout (switch with `/tui fullscreen`) when the terminal is at least 110 columns wide; otherwise it sits above the prompt.
- The top row (hotkey `c`) collapses the whole pane to a one-line summary, and narrows the dock. Click a repository's header to collapse or expand its PRs.
- In the pane, **Refresh** (hotkey `r`) polls immediately. Each `#number` is a link to its PR.
- The status line shows the number of open PRs and how many are failing.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install github-prs --marketplace sinclapa/ccClaudeMarketPlace
```

Answer `y` to add the marketplace, then pick a scope. From a shell: `claude plugin install github-prs --marketplace sinclapa/ccClaudeMarketPlace`.
