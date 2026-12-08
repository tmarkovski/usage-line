# usage-line

A band above the prompt, on one row that wraps when the prompt column is narrow: how full the context window is, with its token count; each rate-limit window the account reports, with the time until it resets, a model's own window folded into its base window ("25% all (0% Fable) 7-day limit"); and how many agents are running, shown only while there are any. A second row, drawn inside a git repository, has the branch, the worktree's name when the session's root is a linked worktree, what is pending (staged, modified, untracked and conflicted files, or "clean"), and how far the branch is ahead of or behind its upstream.

In a [jj](https://jj-vcs.github.io/jj/) repository, when jj is installed, the second row shows the working copy the way `jj log` writes it instead of git's detached HEAD: the workspace name, the change ID with its unique prefix in bold, and the nearest local bookmark at or below `@` ("default@ slnnwynp · on main"). What is pending is said in jj's terms (modified, added, deleted and conflicted files, or "no changes"). In a colocated workspace the counts come from `git status`, which sees the files as they are now; in a workspace with no git checkout of its own they come from jj's last snapshot. jj runs with `--ignore-working-copy`, so refreshing the row never adds an operation to the op log or waits on jj's lock.

The context and rate-limit figures come from the engine's own measurement of the session, pushed after every turn and whenever a window moves a whole point. The countdowns, the agent count and the repository row are re-read once a minute; the agents also at the end of each turn and when one is spawned, and the repository also at the end of each turn and after every tool call that can write (Edit, Write, MultiEdit, NotebookEdit and Bash), through `git status` and, in a jj repository, `jj log` run on the host.

The glyph in front of each meter turns from green to amber at 70 percent and to red at 90 percent, taking the highest of a base window and the model windows folded into it.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install usage-line --marketplace tmarkovski/usage-line
```

Answer `y` to add the marketplace, then pick a scope; the user scope, listed first, installs it for every session. From a shell:

```bash
claude plugin install usage-line --marketplace tmarkovski/usage-line
```

In the desktop app, where `/plugin` doesn't run, click + next to the prompt box, then Plugins, Add marketplace with `tmarkovski/usage-line`, then Add plugin. A mod installed from a terminal at the user scope also loads in the desktop app's sessions.
