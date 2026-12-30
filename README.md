<p align="center">
  <img src="assets/agent-portal.webp" alt="Pi Agent Teleport" width="760">
</p>

<h1 align="center">Pi Agent Teleport</h1>

<p align="center">Move a running Pi Coding Agent session between directories and Git worktrees.</p>

<p align="center"><em>Give your agent a teleportation gun.</em></p>

<p align="center">
  <a href="https://www.npmjs.com/package/pi-agent-teleport"><img src="https://img.shields.io/npm/v/pi-agent-teleport" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/pi-agent-teleport"><img src="https://img.shields.io/npm/dm/pi-agent-teleport" alt="npm downloads"></a>
  <a href="https://github.com/alexshpunt/pi-agent-teleport/actions/workflows/ci.yml"><img src="https://github.com/alexshpunt/pi-agent-teleport/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/pi-agent-teleport" alt="MIT license"></a>
</p>

Pi normally lives in the directory where you started it. Teleport lets the agent move
to another directory, repository or Git worktree and jump back when the job is done. The conversation continues in the same session.

## Install

```bash
pi install npm:pi-agent-teleport
```

Requires Pi 1.3 or newer, Node.js 22.19 or newer, and a saved Pi session.

## Use it

Ask the agent in plain language:

```text
Move this session to /root/dev/my-other-repo and continue there.

Create an isolated worktree for the login fix, move into it, and continue the task.

Go back to the previous repository and remove the worktree you created.

Show where this session has been.
```

The agent handles the move. There are no slash commands to remember.

A move stays in the same Pi process, so it works in a terminal and in a program that
runs Pi in RPC mode. Teleport moves sessions only between folders of one machine. A
target such as `ssh://buildbox/project` is refused, and the session stays where it is.

In an interactive terminal, Teleport reports the session's folder with the standard
OSC 7 sequence (`ESC ] 7 ; file://<host>/<path> ESC \`) when a session starts and after
every move, and clears it when Pi quits. Terminals that read OSC 7 show the agent under
its current folder. For a Windows UNC folder, the URI has the name of the reporting
machine as its host and the UNC path in percent-encoding; not every terminal reads this
form. Print, JSON and RPC modes write nothing.

## Worktrees and safety

Ask Teleport to create a worktree when you want a separate checkout for a task.
It only removes worktrees it created and recorded. Removal requires a clean checkout;
there is no force option. Git refuses to delete an unmerged branch.

When Windows Pi works in a `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...`
folder, Teleport runs Git inside that WSL distribution. Git must be installed there.
Worktree metadata stays usable by Linux Git; no Windows `safe.directory` exception
or global Git configuration change is needed.

Changes must be committed or otherwise handled before removal. A worktree separates
checkouts; it is not a security sandbox.

Teleport preserves the conversation, not unsaved in-memory state inside extensions.
Those extensions need their own way to restore state after a move.

## Technical documentation

See [handoff and recovery](docs/handoff.md) for tool actions, state storage,
failure handling, and development commands.

## License

MIT
