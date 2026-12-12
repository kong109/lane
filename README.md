# lane

`lane` creates a Git worktree and starts a coding agent in a multiplexer session on your machine or a remote host. Use it to send prompts, read output, check agent status, and clean up worktrees.

## Install

On Linux or macOS, run the following command.

```sh
curl -fsSL https://raw.githubusercontent.com/kong109/lane/main/install.sh | sh
```

On Windows, run the following command in PowerShell.

```powershell
powershell -NoProfile -Command "Invoke-Expression (Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/kong109/lane/main/install.ps1').Content"
```

The installers select the latest published GitHub release. To pin a release, pass `--version v0.1.0` to `sh install.sh` or `-Version v0.1.0` to `install.ps1`. Add `~/.local/bin` to your `PATH` if needed. Use `lane --version` to see the version and location that your launcher runs.

If Rex is installed, Lane adds a floating dashboard on **Shift+Cmd+K**. Run `rex config reload` to load it. Use `--no-rex` or `-NoRex` to skip this integration, or `--rex` or `-Rex` to install it before Rex is on your path. [Prompt history recording](docs/dashboard.md#optional-prompt-recording) is optional and stores plaintext prompts on the agent host. Enable it with `lane prompt-hooks install`.

## Requirements

- Node.js 20.3.0 or later and Git. Use the GitHub CLI for pull request operations.
- A supported multiplexer for interactive sessions and your chosen agent CLI on the host where the agent will run.
- `sh`, `curl`, and `tar` for the Linux or macOS installer. Windows PowerShell 5.1 or later for the Windows installer.
- Bun and Git 2.48 or later for tests. Run `bun install` and `bun test tests/`. Use `bun run test` for the 30-second timeout used by Linux and macOS CI. Windows CI runs the installer and the test files that pass with their existing fixtures and deadlines. See the deferred files in the [test workflow](.github/workflows/lane-tests.yml).

## First run

From a Git repository inside a supported multiplexer, set up `.lane.yaml` with `lane init` and configure your agent. Then start a lane in a new worktree and check its status.

```sh
lane init
lane add example
lane list
lane status example
```

## Commands

<!-- commands:start -->

```text
  add           Create a new worktree and open its multiplexer window or session
  capture       Capture terminal output from a running agent
  close         Close a worktree's multiplexer session (keeps the worktree and branch)
  completions   Generate shell completions
  config        Manage global configuration
  dashboard     Show worktrees and lane activity across projects and hosts.
  init          Generate example .lane.yaml configuration file
  list, ls      List lanes and worktrees for the current repository.
  merge         Merge a lane branch into its base branch and clean up.
  open          Open a multiplexer session for an existing worktree.
  path          Print the filesystem path of a lane worktree.
  prompt-hooks  Install, check or remove local prompt history hooks for the dashboard.
  reap-agents   Exit tracked agent processes older than a configured age
  rebase        Rebase a worktree branch onto its base branch
  remote        Manage remote hosts and lanes running on them.
  remove, rm    Remove worktrees, their sessions, and their branches
  rename        Rename a lane, its branch, and its session.
  resurrect     Restore a lane's multiplexer session and resume its agent.
  run           Run a command in a worktree's window (pass command after --).
  send          Send a prompt or instruction to a running agent.
  shell         Open an interactive shell session in a remote lane's worktree
  status        Query agent status for worktrees
  sync-files    Re-apply file operations (copy/symlink) to worktrees
  wait          Wait for agents to reach a target status
  worktrees     Report or prune stale worktrees across hosts.
```

<!-- commands:end -->

Run `lane <command> --help` for command flags. If you change the CLI help, regenerate this list with `bun run docs:commands`.

## Inspect worktrees across hosts

Run `lane dashboard` in a terminal to follow agents across hosts. Press `Tab` for worktrees, `?` for shortcuts, or `:` to search commands. Use `i` to type into an agent's pane and `Esc` to leave input mode. Press `d` to review changes and stage individual hunks. See the [dashboard guide](docs/dashboard.md) for keyboard and mouse controls, settings, and the optional Rex floating layer.

Lane scans the current repository, local worktrees and controller checkouts known through lane pointers, and clones under each host's `projects` directory. Pointers also find remote worktrees outside that directory. You can run the command outside a Git repository.

```sh
lane dashboard
lane dashboard --tab worktrees
lane dashboard --once
lane dashboard --json --mux rex
```

Use `--once` for a read-only snapshot. Piping output or redirecting input also selects the snapshot. The interactive dashboard can look up pull requests and checks through the GitHub CLI.

In the snapshot, `WINDOW` shows whether the lane's window is open. `STATUS` shows the agent's state. A dash means the driver has no status to show. A question mark means a check could not determine the value. The JSON object contains `worktrees` and `unreachable`, an array of host names. Lane writes warnings to stderr and keeps the results from healthy hosts.

`AGE` measures time since the tip commit. `MERGED` checks ancestry against the default branch using existing refs. On remote hosts, Lane prefers the cached origin ref. The snapshot never fetches or checks pull requests, so squash merges can appear unmerged.

`STALE` marks clean, merged branches with no open lane window or running agent once they reach `cleanup.min_age` (one day by default). Lane excludes the main worktree, the default branch, detached checkouts, kept worktrees, forgotten lanes, lanes managed elsewhere, and lanes with unknown activity.

## Multiplexers and hosts

`lane` runs on Linux, macOS, and Windows. Rex, tuios, and herdr support remote lanes through their own transports. tmux supports local lanes on hosts where tmux runs. The driver notes describe each multiplexer and its platform limits. [Rex](docs/drivers/rex.md), [tuios](docs/drivers/tuios.md), [herdr](docs/drivers/herdr.md), [tmux](docs/drivers/tmux.md).

New remote lanes share a session named after the tab you launched them from. Rex and herdr use the tab label, tmux uses the window name, and tuios uses the workspace or window name. This also works when the remote uses a different multiplexer. An unnamed tab falls back to the project name. Use `--parent-session NAME` in window mode to choose a session or `--session` to give a lane its own session. Set `session_grouping: none` to disable grouping.

## JavaScript API

Install a tagged release and run `lane --api-path` to locate its JavaScript module. Convert the printed absolute path with Node's `pathToFileURL` before importing it. The module exports `apiVersion` so callers can check the API contract.

## Credits

`lane` reimplements the command contract of Workrex, a fork of workmux by Raine Virta, under the MIT license. See the license and attribution notice. [workmux](https://github.com/raine/workmux), [LICENSE](LICENSE), [NOTICE](NOTICE).
