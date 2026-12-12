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
  add          Create a new worktree and open its multiplexer window or session
  capture      Capture terminal output from a running agent
  close        Close a worktree's multiplexer session (keeps the worktree and branch)
  completions  Generate shell completions
  config       Manage global configuration
  init         Generate example .lane.yaml configuration file
  list, ls     List lanes and worktrees for the current repository.
  merge        Merge a lane branch into its base branch and clean up.
  open         Open a multiplexer session for an existing worktree.
  path         Print the filesystem path of a lane worktree.
  reap-agents  Exit tracked agent processes older than a configured age
  rebase       Rebase a worktree branch onto its base branch
  remote       Manage remote hosts and lanes running on them.
  remove, rm   Remove worktrees, their sessions, and their branches
  rename       Rename a lane, its branch, and its session.
  resurrect    Restore a lane's multiplexer session and resume its agent.
  run          Run a command in a worktree's window (pass command after --).
  send         Send a prompt or instruction to a running agent.
  shell        Open an interactive shell session in a remote lane's worktree
  status       Query agent status for worktrees
  sync-files   Re-apply file operations (copy/symlink) to worktrees
  wait         Wait for agents to reach a target status
  worktrees    Report or prune stale worktrees across hosts.
```

<!-- commands:end -->

Run `lane <command> --help` for command flags. If you change the CLI help, regenerate this list with `bun run docs:commands`.

## Multiplexers and hosts

`lane` runs on Linux, macOS, and Windows. Rex, tuios, and herdr support remote lanes through their own transports. tmux supports local lanes on hosts where tmux runs. The driver notes describe each multiplexer and its platform limits. [Rex](docs/drivers/rex.md), [tuios](docs/drivers/tuios.md), [herdr](docs/drivers/herdr.md), [tmux](docs/drivers/tmux.md).

## JavaScript API

Install a tagged release and run `lane --api-path` to locate its JavaScript module. Convert the printed absolute path with Node's `pathToFileURL` before importing it. The module exports `apiVersion` so callers can check the API contract.

## Credits

`lane` reimplements the command contract of Workrex, a fork of workmux by Raine Virta, under the MIT license. See the license and attribution notice. [workmux](https://github.com/raine/workmux), [LICENSE](LICENSE), [NOTICE](NOTICE).
