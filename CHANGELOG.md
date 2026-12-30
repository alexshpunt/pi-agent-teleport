# Changelog

## Unreleased

- **Breaking:** Move sessions only between folders of one machine. Moves to `ssh://MACHINE/path`, the integration with Herdr App and classic Herdr, the broker of shared Stereo View panes and the restart of all Pi agents through it are removed. `jump` to another machine, and `back` to one, fail with the reason before anything moves. Install 0.2.13 if you need moves between machines.
- Work in every program that runs Pi in RPC mode. `jump` and `back` do not need a controller there any more, and Pi starts without the error "This core terminal has no verified Herdr App space and tab."
- Open sessions of earlier versions, also after a move between machines or with an unfinished one. The records of such moves are dropped.
- Report `back` without a previous folder as an error of the tool call instead of queueing a move that fails.
- Report the folder with the plain OSC 7 sequence, without the Herdr process ID, token and handoff.
- Take the session archive along when a session moves. pi-compact keeps the history before a compaction in `<session>.archive.jsonl` next to the session file, and a move left it behind, so `session:archive` was empty at the destination. A move now brings it along. It takes no space for a second copy, also not during the move, and leaves no archive in the old folder; between two disks it copies the archive and removes the old one only when the copy has all of it. A move whose archive cannot be copied fails and leaves the session where it was. History that earlier moves left behind is not restored.
- Fix a local `jump` into a folder where Pi never ran, such as a worktree that `create` just made, with Pi 1.8. The move failed with `ENOENT` on the new session file, because Pi no longer creates the folder's session directory itself, and the agent stayed in its old folder. Teleport now creates the directory.

## 0.2.13 - 2026-11-24

- Start the destination Pi on Linux and macOS in its own foreground process group, so the terminal reports Pi, not the launch script, as its program. Herdr integrations treated the arriving Pi as a nested Pi and turned off `herdr:` resources, `replicate`, `subagent` and `agent` after a move. Ctrl+Z still returns the terminal to the shell, and `fg` resumes Pi.
- A session that returns with `back` no longer keeps the App route of the move that first brought it to that machine. That route's controller ended when the session left, so the returned Pi could not move again ("connect ENOENT …/return.sock") and lost Herdr App access. The returned Pi now finds the App as a Pi started on that machine does.
- Accept any SSH alias of a saved Herdr machine as a remote target, such as `ssh://workstation/...` for a machine saved with the target `mesh-workstation`. Teleport compares the user, address and port that OpenSSH gives both aliases.
- When this Pi still runs a Teleport loaded before its files changed, say to reload Pi instead of reporting two equal revisions as different.
- When Pi quits after a move inside herdr-core, hand the session's folder to the shell Pi returns to (`herdr-handoff=1` on the last OSC 7 report) instead of clearing it. Herdr App then moves that shell to the folder. Without a move, or outside herdr-core, Teleport still clears the report.

## 0.2.12 - 2026-11-22

- Create and remove worktrees from Windows Pi in WSL folders using the distribution's Git, without changing global Git configuration.
- Report the session's folder to the terminal with OSC 7 when a session starts and after every move, and clear it when Pi quits, so Herdr App shows the agent under its current folder, including Pi on Windows. Only the interactive TUI on a terminal writes it.
- Accept a Herdr App machine name as a remote target (`ssh://laptop-wsl/...`) besides its SSH alias. An unreachable target reports SSH's own reason and lists the usable machines.
- Open a remote arrival from Herdr App in the destination machine's space named like the source space, created when missing, in a tab named like the source tab, instead of a space chosen by folder or named after the session.
- Close the Windows source pane after Pi exits, also when PowerShell started Pi and stays behind. Wait up to a minute for the source Pi to exit before cleaning up its pane and transcript.
- End a move's controller terminal on the source machine once the destination Pi exits or its terminal ends. A later `back` there reports that its return route does not answer, before anything moves.
- Start the destination Pi of a Herdr App move as the new tab's program instead of typing a launch command into its shell. PowerShell processed the typed command one key at a time, which delayed a move to Windows by minutes; the tab still keeps the user's shell after Pi exits. The classic Herdr backend types only a short command that runs the launch script from the arrival folder.
- Retire a transcript left behind when a source cleanup gave up waiting for its Pi: once that Pi has exited, the next move to the machine removes it instead of failing with "This machine already has a resumable copy of the session".
- Name the branch and commit each machine runs when their Teleport installations differ, instead of only asking to update both endpoints.

## 0.2.11 - 2026-11-09

- Work from a WSL terminal of the Windows Herdr App: find the App's command-line program when `herdr-app` is not on `PATH`, and detect the machine the App lists the terminal under. `PI_HERDR_APP_CLI` and `PI_HERDR_APP_MACHINE` override both.

## 0.2.10 - 2026-11-09

- Create and remove Teleport-owned worktrees through Git without opening or closing Herdr panels. Keep ownership, clean-checkout and unmerged-branch safeguards.
- Keep source session cleanup independent of panel cleanup. Preserve the source when a handoff cannot be confirmed.
- Route cross-runtime handoffs to the Herdr App hosting the source session and keep controller workers alive when the source pane closes.
- Support Windows controller connections over loopback TCP and find Herdr Core in non-login WSL environments. Retry inconclusive process snapshots while rejecting confirmed identity mismatches.

## 0.2.9 - 2026-11-08

- Move sessions between WSL and Windows through Herdr App, including returns to the desktop hosting the source window.
- Keep local moves in the current Pi terminal instead of opening or retiring Herdr panes and tabs.
- Restore the selected model and thinking level at the destination. Keep the source session when the selected model or its authentication is unavailable.
- Check the destination Teleport installation before a handoff and preserve recovery information when a move cannot be confirmed.

## 0.2.8 - 2026-10-28

- Wait for destination Pi startup without a time limit. Cancel on a reported startup failure or an observed process exit, keeping the source session usable.
- Preserve the active agent profile when moving between local Herdr panes.
- Stop the source tool batch before a queued move and preserve queued instructions, so subsequent relative file operations run in the destination directory.
- Launch and retire Pi sessions in Windows Herdr PowerShell panes with literal paths, arguments and environment values. Accept equivalent Windows directory spellings while retaining exact process and session checks.

## 0.2.7 - 2026-10-21

- Keep delayed move outcomes beside their originating Teleport calls, including calls nested inside another tool, without duplicate output in Conversation.
- Carry execution ownership through local moves and remote arrival/return handoffs while preserving the full continuation delivered to the agent.
- Reject outcomes from a different session or abandoned branch rather than guessing which call owns them.
- Show unconfirmed remote outcomes as warnings without waking a competing agent, preserving existing recovery safeguards.
- Require Pi 1.3 or newer.
- Add regression coverage for delayed ownership and delivery; run the session-replacement round trip in its own Pi process while leaving other integration tests on the shared runner.

## 0.2.6 - 2026-10-18

- Move the same Pi session to a remote Herdr machine over SSH and return with its conversation intact.
- Use destination-owned settings and authentication; allow different Pi versions without changing either installation.
- Check destination Teleport readiness before retiring the source and preserve uncertain handoffs for inspection.
- Avoid leaving replacement shells in departed worktree and plain-directory Herdr workspaces.
- Keep the README user-facing and include the separate technical guide in the npm package.
- Require Node.js 22.19 or newer.

## 0.2.5 - 2026-10-02

- Close only the source agent pane during teleport, keeping other panels and tabs open.
- Create a background shell before closing the last source pane, so its Herdr workspace stays open.

## 0.2.4 - 2026-10-02

- Start destination Pi processes with `--approve` to avoid project-trust prompts during teleport.

## 0.2.3 - 2026-10-02

- Name Herdr destination tabs after the Pi session, or the destination folder when unnamed.

## 0.2.2 - 2026-10-02

- Create and open worktrees as grouped Herdr workspaces, using Herdr's configured checkout paths.
- Save Herdr workspace, tab, and pane IDs and safely remove idle worktree workspaces.
- Wait for the current agent turn to settle before moving the session, avoiding overlapping prompts.
- Accept empty successful Herdr command replies instead of failing to parse them as JSON.
- Keep removed worktree history readable after a session move.

## 0.2.1 - 2026-09-27

- Show the resource ID after creating a worktree and in history, so the agent can remove it later.
- Explain that removing a worktree requires its resource ID.

## 0.2.0 - 2026-09-18

- Close the source agent session immediately after a confirmed Herdr handoff.
- Keep destination tabs in the background instead of taking focus from the user.
- Show worktree paths and branches in create and remove results instead of internal resource IDs.

## 0.1.10 - 2026-09-17

- Add search terms for common coding-agent, Git, and repository workflows.

## 0.1.9 - 2026-09-17

- Follow Pi package dependency rules and improve package discovery metadata.
- Add practical first-use examples and clearer product positioning.
- Publish only runtime source files.

## 0.1.8 - 2026-09-17

- Keep the agent working in its current location after any queued teleport fails.
- Show the teleport error in the TUI before starting the next agent turn.

## 0.1.7 - 2026-09-15

- Keep the agent running when a teleport destination does not exist and tell it to find the correct path.
- Render failed teleports as errors instead of successful handoffs.

## 0.1.6 - 2026-09-14

- Restore compact WebP artwork after verifying Pi Gallery supports the format.
- Pin the gallery image to the release tag instead of the moving main branch.

## 0.1.5 - 2026-09-14

- Use PNG for the Pi gallery preview so the gallery can render it reliably.

## 0.1.4 - 2026-09-14

- Keep the transparent logo at its stable URL while reducing it to about 60 KB.
- Keep the separate 16:9 Pi gallery preview at about 37 KB.

## 0.1.3 - 2026-09-14

- Add a compact 16:9 Pi gallery image on a matching dark background.
- Compress the transparent README logo and reduce the package size.

## 0.1.2 - 2026-09-14

- Add Pi package gallery metadata and use the portal logo as its preview image.

## 0.1.1 - 2026-09-14

- Teach agents when to use Teleport instead of changing directories in a shell.
- Add trusted npm publishing through GitHub Actions and OIDC.

## 0.1.0 - 2026-09-14

- Add persisted session jumps, back navigation, and history.
- Add safely owned Git worktree creation and removal.
- Add confirmed replacement handoffs when running under Herdr.
- Add versioned state and startup reconciliation.
- Render teleport routes in the TUI with portal colors.
- Continue the agent automatically after a move without a visible user message.
