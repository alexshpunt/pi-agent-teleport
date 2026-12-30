# Handoff and recovery

This guide covers Teleport's implementation boundaries and recovery behavior.
For installation and everyday use, see the [README](../README.md).

## Tool actions

Teleport exposes one `teleport` tool, not a user-facing slash command.

| Action | Purpose |
|--------|---------|
| `jump` | Move to an existing directory of this machine. |
| `back` | Return to the folder that the last move left. |
| `history` | List completed moves and managed worktree ownership. |
| `create` | Create and record an owned Git worktree. |
| `remove` | Remove a clean recorded worktree by `resourceId`. |

Create results and history include the resource ID needed for removal.

`jump` and `back` check their destination before anything is queued. A missing folder,
an empty history, or a location of another machine is an error of the tool call, and the
session stays where it is.

Pi exposes in-process session replacement only to command contexts. When a move is
queued, Teleport lets every sibling tool finish in the source folder, then aborts
the response loop at `turn_end`. This also handles moves issued alongside Codemode:
Pi only honors a tool's `terminate` result when every sibling agrees to terminate.
If messages are already queued, Teleport leaves Pi's delivery policy unchanged:
Pi processes the queue at the source before the move. It does not abort that turn,
because TUI abort clears the full queue while the public preview exposes only the
next message.

Teleport dispatches a private one-shot command after `agent_settled`, not while a
prompt is running. That command is transport plumbing, not a supported user API.

## Delayed move output

A queued receipt means only that the move is scheduled. After the move, Teleport
adds a saved outcome beside the initiating call in fullscreen Activity. Nested calls
link to their outer visible call. The full continuation still reaches the agent once,
without a second visible message in Conversation. Native history remains chronological.

The execution link travels with the continuation. It must match the same saved session
and active branch; Teleport does not guess an owner from a path or the last call. Saved
outcome entries remain visible after reload or resume.

A failed move reports its reason and lets the agent continue at the source.

## Handoff

A move stays in the current Pi process. Teleport first checks startup in the destination.
Then it builds a destination session with the same session ID and full conversation,
records a prepared transition and switches Pi to the new session. It removes the source session only after the replacement runtime
restores the selected model, thinking level and authentication. A hidden continuation
starts the next turn in the destination context. If restoration fails, Teleport
retains the source and attempts to switch back; an unsuccessful rollback retains
both session files.

## Session archive

pi-compact keeps the history before a compaction in `<session>.archive.jsonl` next to
the session file. Every move brings it beside the destination session file before the
destination can take a turn. A partial copy is never published as an archive, and an
existing destination archive is never overwritten. If the archive cannot come along, the
move fails and the session stays where it was, because a successful move would remove the
source session and leave its history unreachable.

Teleport gives the archive a second name (a hard link), which takes no space. Between two
disks it makes a copy. When the move commits, Teleport removes the source session and then
the source archive. It first makes sure that the destination archive is the same file or
has all its content. If not, for example because
another Pi compacted the old session during a copy, the source archive stays and Teleport
reports it. A move that fails or is interrupted keeps the source session and its archive.
A Pi that still has the old session open starts a new archive at its next compaction and
does not write into the moved one.

## Destination check

Before a move, Teleport starts a separate Pi in the destination folder with a copy of the
session. That Pi runs all startup hooks, selects the same model and thinking level, and
resolves the authentication. It then reports its verdict and exits. A failure keeps the
session at the source and shows the reason of the destination. The check has no time
limit, because startup hooks can be slow. For a virtual model, it cannot establish
credentials for every physical model that the router can choose later.

## State

State lives in `$PI_CODING_AGENT_DIR/teleport/<session-id>/state.json`. It records the
active session, completed moves, owned resources and a prepared transition. At startup,
Teleport keeps the source of a transition that did not finish, clears the transition, and
drops missing sessions and resources.

### Sessions of earlier versions

Versions up to 0.2.13 also moved sessions between machines through Herdr. Their sessions
still open. Teleport ignores the records of an unfinished move to another machine and of a
return route, and removes them at the next write of the state.

The state of a session that arrived from another machine names this machine: its history has
locations such as `ssh://workstation/src/project`, and those of this machine still work with `back`.
A location without a machine name is on the machine where the session began. `back` refuses it,
also when this machine has a folder with the same path.
Worktrees of other machines stay recorded and must be removed there.

An earlier version left an unconfirmed move to another machine for inspection. The
session can then exist on both machines. Compare the two session files before you
continue one of them.

## Worktree ownership

Ownership is recorded before running Git. Unless a path is supplied, the checkout
is created beside the source checkout using the source directory and branch names.
Creation from a linked checkout uses that checkout's commit as the default base.

Removal requires a matching ownership record, machine, repository, Git common
directory and clean checkout. Close or move other programs using the checkout
before removing it.

After removing a worktree, Teleport asks Git to delete its branch with `git branch -d`.
An unmerged branch is not force-deleted.

## Development

```bash
npm test                 # unit tests
npm run typecheck        # TypeScript check
npm run test:integration # real Pi process tests
```

On Windows with WSL installed, set `TELEPORT_TEST_WSL_DISTRO` to an installed
distribution name and run `npx vitest run src/wsl-worktree.test.ts`. This opt-in
regression uses disposable repositories to check both WSL UNC aliases, paths with
spaces, Linux Git compatibility, linked-source creation, dirty refusal, removal and
unchanged Windows global Git configuration.