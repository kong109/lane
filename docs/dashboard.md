# Lane dashboard

Run `lane dashboard` in a terminal. Start on **Agents** to follow a conversation or press `Tab` for **Worktrees**. Press `?` for help in the current view. Press `:` to search for a command by name.

```sh
lane dashboard --tab worktrees
lane dashboard --session --preview-size 40
lane dashboard --diff
lane dashboard --once
lane dashboard --json --mux rex
```

Piping the output or redirecting standard input selects the snapshot. Use `--once` to get the same table in a terminal. Use `--json` for the machine-readable snapshot. See [snapshot fields](../README.md#inspect-worktrees-across-hosts).

Press `W` on either tab to read scan warnings. Use `j` and `k` to move between warnings and `Esc` to close. If Git reports an ownership check failure, the affected checkout is missing from the list until Git can read it under the account running Lane on that host.

## Which projects appear

On the local machine, Lane starts with the current repository and the worktrees and controller checkouts recorded by Lane. On each remote host, it also looks for Git repositories directly inside that host's configured projects directory. The interactive view can discover more repositories from running agents. Git lists the primary checkout and linked worktrees of each repository Lane finds.

Two clones of the same project can both be on the same branch. Select a primary checkout to see its path in the details panel.

## Customize the table

Press `C` or click **Columns** on either tab. Move with the arrow keys or `j` and `k`. Press `Space` or click a column to toggle it. Use `K` to move the selected column up and `J` to move it down. Use `r` inside the picker to restore the configured layout. Press `Enter` to save or `Esc` to cancel.

Each tab remembers its own selection and order. When space is tight, Lane keeps the first columns you chose and hides columns from the right. The picker keeps at least one column selected.

In Rex, the **Agent** column on **Agents** shows one icon per CLI. Look for an orange Claude starburst, a multicolor Antigravity arch or a blue infinity loop for Muse. Press `C` to show the column or move it in a saved layout.

| Multiplexer | Session | Tab |
| --- | --- | --- |
| Rex | Session name | Tab name |
| tmux | Session name | Window name |
| Herdr | Workspace label | Tab label |
| TUIOS | Session name | Named workspace or custom window name |

On macOS, Lane reads glyphs from the local Rex.app when running in Rex. On other hosts, you can supply `~/.config/lane/rex-icons.json` with `dark` and `light` objects keyed by agent kind. Each value is a base64 PNG of at most 4,000 characters. Lane draws the Muse loop separately. If Rex artwork is unavailable, Lane shows a colored symbol. Herdr and Tuios use short labels such as `CC` for Claude and `CX` for Codex. The Graphite Code theme and `NO_COLOR` suppress brand colors.

A dash means the name is unavailable. The numbered suffix on a worktree distinguishes multiple agents in the same checkout.

On **Worktrees**, press `f` or click the view name to cycle through **Both**, **Primary only**, and **Linked only**. This setting works alongside project and text filters and survives a restart. It uses Git's primary checkout flag, so a linked worktree on `main` still counts as linked.

## Find a lane

Use `j` and `k` or the arrow keys to move. Press `/` and type part of a name. On Agents you can combine terms such as `codex office build` to match the CLI, session and tab. Press `Enter` to accept the filter or `Esc` to clear it. Use `T` to cycle through color themes.

Press `s` to open **Sort**, then press the shortcut for the order you want. You can also click a choice or move with `j` and `k` and press `Enter`. Press `Esc` to cancel. Lane keeps the selected row and remembers each tab's order.

| Tab | Sort shortcuts |
| --- | --- |
| Agents | `p` priority, `o` project, `r` recency, `n` natural, `s` session, `t` tab |
| Worktrees | `n` natural, `a` age (newest first) |

On Agents, priority puts waiting agents first, followed by done, working and then stalled or unknown agents. The most recent state change breaks ties. Session groups by session and then tab. Tab reverses that grouping. Missing names sort last.

Click a tab to change views. Click a row to select it, double-click to jump, or right-click to see its actions. The mouse wheel moves through the table or scrolls the preview. Click a command in the footer to run it.

| Key | Agents | Worktrees |
| --- | --- | --- |
| `Enter`, `1` to `9` | Jump to the selected or numbered agent | Open the selected or numbered worktree |
| `Backspace` | Return to the last agent | |
| `p` | Peek and leave the dashboard open | Choose a project |
| `F` | Toggle the current session filter | |
| `f` | Show or hide stale agents | Cycle primary and linked checkouts |
| `H` | Review recent prompts | |
| `C` | Choose columns | Choose columns |
| `s` | Choose sort order | Choose sort order |
| `W` | Read scan warnings | Read scan warnings |
| `o`, `O` | Open the pull request or its checks | Open the pull request or its checks |
| `b` | Choose the base branch | Choose the base branch |
| `c` | Send the commit prompt | Close the multiplexer window |
| `m` | Send the merge prompt | |
| `a` | | Add a branch or check out a pull request |
| `X` | Stop the selected agent | |
| `r` | Review removal of the selected worktree | Review removal of the selected worktree |
| `R` | Review cleanup candidates | Review cleanup candidates |

Press `q` to exit the dashboard. In a dialog, `Esc` cancels. In the diff viewer, `q` and `Esc` go back one level.

## Follow an agent

The preview follows the selected pane. Scroll with `Ctrl+u` and `Ctrl+d`. Press `+` or `-` to change the preview size.

Press `H` on **Agents** to open the selected agent’s prompt history over the table. The newest prompt appears first. Move through the timestamps with `j` and `k` to read the prompt on the right. Press `Esc` to close.

- **Log only** means you can read the prompt here, but Lane cannot locate it in the pane. Preview and jump are unavailable for that entry.
- For a prompt with a pane location, press `Enter` to pin the preview there. Press `Esc` again to resume live output.
- Press `Shift+Enter` to focus the pane and scroll to the prompt in Rex. Use `J` if your terminal sends the same key for both forms of Enter.

Lane reads up to 8,000 lines from the pane when you open history. Full-screen programs can expose only their current screen. For Claude and Codex, Lane also checks the active conversation on the agent’s host and includes recent recorded prompts when it can match the process to a session. Lane also checks for prompts saved by the optional local hook when native history is unavailable. Without a matching record, the dashboard can still recognize visible `❯` or `›` prompts. A dash means the time is unknown.

### Optional prompt recording

Run these commands on the machine where the agent runs. Omit the agent names to select every supported CLI on your path.

```sh
lane prompt-hooks install --dry-run
lane prompt-hooks install claude codex agy
lane prompt-hooks status
lane prompt-hooks remove claude codex agy
```

The installer can enable these hooks with `--prompt-hooks` or PowerShell’s `-PromptHooks`. Later installs refresh previously enabled hooks. Start a fresh agent session after installing. For Codex, check the Lane command in `/hooks` and trust it before relying on recorded prompts. The status command checks the files. It cannot tell whether an agent has loaded or approved them.

Hooks save **plaintext prompts** and timestamps under `~/.local/state/lane/prompt-hooks` on the agent host. This includes sensitive text you paste into a prompt. Recording requires a multiplexer pane ID. Each pane and agent kind keeps up to 500 prompts or 2 MiB, with at most 20,000 characters per prompt. Lane ignores records older than seven days and prunes them on later submissions. Removing a hook stops recording and hides those records. Delete the state directory to erase all saved hook histories on that host.

The dashboard matches prompts against current scrollback when you open history. Resizing, clearing or losing scrollback can leave an entry readable only as **Log only**.

Press `i` to send keystrokes and pasted text to the selected agent. In input mode, `q` goes to the agent. Press `Esc` to leave input mode. If you need to send `Esc` to the agent, set `dashboard.input_exit_key` to a different key such as `Ctrl+q`.

## Review changes

Press `d` for the selected lane's uncommitted changes. Use `lane dashboard --diff` or `-d` to start in the current worktree's diff. Press `Tab` to switch between work in progress and committed changes relative to the base branch. Click a file to jump to its changes.

Press `a` in the work-in-progress view to work through unstaged hunks. Staging changes the Git index in the selected worktree.

| Key | Action |
| --- | --- |
| `y` | Stage the current hunk and advance |
| `n` | Skip the hunk |
| `u` | Undo the last hunk you staged |
| `s` | Split a hunk where unchanged lines separate edits |
| `j`, `k` | Move between hunks |
| `o` | Write a comment about the hunk. Press `Enter` to send it to the agent. |

## Manage worktrees

The primary checkout is the original working directory of a clone, even when it has another branch checked out. Lane dims its name and protects it from removal. The Mux column shows `●` when Lane has an open window for the row. A dash means there is no known window to close. You can still use `d` to inspect changes.

On **Worktrees**, press `a` and type a branch name. The picker lists branches in the selected clone, including which ones are already checked out there. Creating a lane uses the local controller checkout and the project’s placement settings. Selecting a remote row does not override those settings. Use `Tab` to complete it, `Ctrl+b` to choose a base, or `Ctrl+p` to choose a pull request.

Use `c` to close a linked worktree’s window and keep the checkout. For a primary checkout, close its window directly in the multiplexer. To remove a linked worktree, use `r` and check the host and path in the confirmation. Manage untracked remote worktrees on their host. Review whether Lane will keep the branch before you confirm.

Press `R` to review a group of worktrees for removal. A closed pull request or a missing upstream alone leaves the row unchecked. Selecting one of these rows keeps the branch. Use `Space` to change a selection. Press `Esc` to cancel or `Enter` to remove the selected worktrees.

## Settings

Set defaults in your Lane config or in the project's `.lane.yaml`. For example, put the preview on the left and keep the dashboard open after a jump.

```yaml
dashboard:
  layout: side_by_side
  preview_size: 50
  close_on_jump: false
  input_exit_key: Ctrl+q
  sort_mode: project
  agent_columns: [number, agent, project, worktree, session, tab, machine, git, pr, status, time, title]
  worktree_columns: [number, project, worktree, git, pr, mux, age, agent]
  commit: "Commit staged changes with a descriptive message"
  merge: "!lane merge"
```

Choose `stacked` for the table above the preview. The preview takes 60 percent of the available space by default. `--preview-size` or `-P` accepts 10 through 90. Start on a specific tab with `--tab agents` or `--tab worktrees`. Use `--session` or `-s` to start with the current session filter.

## Rex floating layer

Press **Shift+Cmd+K** or choose **Lane: Open Dashboard** from the Rex palette. The [Rex action](../scripts/rex/lane-dashboard.lua) opens a focused floating pane in the current tab and directory. Pressing the shortcut again focuses the existing dashboard in that tab. Press `q` to close it.

Lane installs the action automatically when it finds Rex or an existing Rex configuration. Run `rex config check` and `rex config reload` on the server after installing. To change the shortcut, edit the `rex.bind` line in Rex’s `init.lua`. Upgrades preserve your binding and leave a locally edited `lane-dashboard.lua` alone. Set `LANE_BIN` in the Rex server environment to use a different launcher.

Rex.app needs Remote Control enabled in Rex Settings to switch tabs or sessions. The dashboard itself runs in a normal terminal without the layer.
