# Codex activity integration

Codex Activity uses user or project hooks with public VS Code UI and workspace
storage. The colored status-bar strip is the default. The optional panel opens
on request.

## Global setup

Run `./install-global-hooks.sh` on macOS with standalone Node.js 18 or newer.
The command adds eight asynchronous hooks to `$CODEX_HOME/hooks.json`, which
defaults to `~/.codex/hooks.json`, and puts its observer and installation record
in `codex-activity-status/` inside that Codex home. Existing entries keep their
positions and settings. Running the installer again with the same Node path and
observer is idempotent. Review the **Codex Activity (global)** entries in Codex
settings and start a new chat. Codex controls hook trust.

The extension checks the owned registration and observer before starting a
receiver for each open, trusted local VS Code folder. It receives one stream
per project in a private temporary directory specific to that Codex home.
The helper matches the reported workspace directory to open folders, including
parent folders, and publishes once per matched project with a live receiver.
The receiver only accepts activity for a verified VS Code session with the
exact project folder. A parent folder receiving a copy does not inherit the
child's status. Several windows on the same folder read the same stream. Separate Codex homes
use separate streams. A valid global installation takes precedence over this
extension's project hooks so each window listens to a single source.

To remove the global registration, remove the groups labeled **Codex Activity
(global)** from the user hook file. The extension then falls back to installed
project hooks. The installation record identifies the owned observer if you also
want to remove that copy.

## Setup and maintenance

**Set Up Project** checks for an independent Node.js 18+ executable, previews
the selected project's changes and asks for confirmation. It also enables
local monitoring in VS Code workspace storage when the setting was off.
Changing `codexActivity.enabled` clears that local override. A working installation
resumes after extension reload or upgrade.

| Project file                              | Purpose                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `.codex/hooks.json`                       | Eight async commands with a one-second timeout                            |
| `.codex/codex-activity/observer.js`       | Standalone Node.js helper                                                 |
| `.codex/codex-activity/installation.json` | Ownership, checksums, runtime and event directory                         |
| `.codex/.gitignore`                       | Local ignore rules for the registration, helper directory and ignore file |

Use **Manage Project Hooks** to update, remove, open the hook file or clear
activity from this workspace. A functioning 0.4 installation keeps working.
Updating adds `PreModelRequest` without changing the other hook definitions
when the Node path and project are the same. It folds the old
`observer-config.json` into the installation record and removes the redundant
file. Changed declarations, a moved project or a changed Node path require
explicit project review. An existing unowned hook file, an edited owned hook or
helper, and symlinked integration paths require manual review.

While monitoring is enabled, an installation with intact matching declarations,
the same project and runtime paths, and the generated ignore rules at the end
of its ignore file can recover a missing helper whose bundled bytes match the
recorded checksum. A setup or update confirmation in 0.5.2 or later also
authorizes replacing that owned helper with the copy from a newer release.
Earlier installations get exact recovery when the bundled copy still matches
their recorded checksum. Working older helpers continue to run.

Background maintenance writes just the owned helper and, if its checksum
changes, the existing installation record. It uses the same lock as setup and
removal and records an incomplete helper change in that record so it can resume.
It pauses if the hook registration was removed, ownership is uncertain, a
transaction from explicit setup is incomplete, or the runtime is unavailable.
Disabled monitoring stops this window's maintenance and removes its receiver
lease. An enabled window on the same project can continue observing. Project
hooks can be retired through explicit removal.

A per-project macOS advisory lock serializes writes across extension hosts. The
installer checks the reviewed file contents under that lock. It writes files
atomically, publishes the hook registration last, and records both versions'
checksums until the installation completes so a partial explicit update can be reviewed and retried. Removal unregisters the hooks before deleting helpers.
It removes a pristine ignore file created by the extension when no unknown
helper files remain. Existing ignore text and local edits are kept. Ignore
rules cannot untrack existing files. No Git operations are needed.

Review new or changed definitions in **Codex settings → Hooks**, then start
a new chat. Codex recognizes the entries by their descriptive labels. Codex
manages project and hook trust separately and records it in its own user
configuration. Trust applies to the declaration.

**Clean Up Legacy Integration** is available with or without an open project.
It previews recognized global notify blocks, old activity handlers, owned
proxy overrides and helpers for explicit removal. These legacy files are separate
from the user-level hook registration. Global sound commands are not an
ownership signature. Codex trust entries are kept. Removing an old handler can
shift later hooks' positions, and Codex may request another review. Symlinked
targets, malformed JSON and TOML edits involving multiline strings require
manual review.

## Events and state

The helper observes `SessionStart`, `UserPromptSubmit`, `PreModelRequest`,
`PreToolUse`, `PermissionRequest`, `PostToolUse`, `Stop` and `Interrupt`. It runs
asynchronously with a one-second timeout and publishes only bounded
project, session, turn, tool and receipt metadata. It sends no stdout, stderr
or decisions to Codex. The helper skips events explicitly marked as agent
activity, background compaction or review-only tool calls. Older helpers may
supply fewer fields.

The event directory is private and shared by receivers for a canonical project.
Each window has a separate lease, renewed every four seconds and expiring after
15 seconds. Hooks publish only when a live lease is present. Filesystem
notifications wake the observer immediately. The receiver reads bounded
chunks and yields between batches, scheduling the next batch immediately when
there is a backlog. It polls at 100 ms while waiting for an outcome or session
header, or if the hook directory watcher fails. The idle fallback is one second.
A new receiver skips
earlier event files, and expired events, leases and abandoned temporary lease files are pruned while a receiver runs. A window opened
mid-turn can learn about that turn from a new model request. A completion
timestamp before the receiver starts cannot make a late hook create an unread
completion.

Each project keeps up to 128 turns per workspace. When a new turn needs room,
the extension drops an acknowledged outcome first, then the oldest unread
outcome by completion time. If all turns are live, the earliest one added
makes room for the new turn. Only retained unread outcomes persist in workspace
storage. After reopening, they appear as **Unread outcomes** until new activity
takes precedence or the user acknowledges them.

`PreModelRequest` supplies another positive activity signal, including a new
model request after a Stop hook asks Codex to continue. It describes an attempt
within a turn. `PostModelRequest` can report a failed or cancelled attempt even
when the turn retries, so it isn't used as a terminal signal. `SessionEnd` runs
synchronously and describes session shutdown, which can happen well after a
turn or window switch. The observer uses the asynchronous hooks above.

The receiver ignores `PermissionRequest`. Question tools follow the same rules
as other tools. They can refresh a working turn but cannot start one or
resume it after Stop. The eight hook declarations stay intact for compatibility.
Codex handles approvals and questions. The extension makes no approval decisions
and cannot determine whether input is pending.

Before reporting activity, the receiver checks the JSONL file under the active
Codex home's `sessions` or `archived_sessions`. The file must belong to the
current user. Its header must identify a `vscode` session whose canonical
working directory equals the selected project folder. Hooks must also match
the session ID and report that exact folder. The receiver keeps a bounded
queue for up to five seconds while waiting for delayed headers. A missing
or unsupported header can suppress activity. A tool's working directory alone
cannot establish which project owns a turn.

A verified prompt or model request can start activity. The receiver also
watches session files for turn starts recorded after monitoring began, so a
missed hook can still be recovered. The reader opens files read-only and
incrementally reads a bounded tail. For a matching session and turn,
`task_complete` or `turn_complete` confirms success or failure, and
`turn_aborted` confirms interruption or failure when it carries an error. A
Stop hook only moves a turn to outcome checking. Unavailable, rewritten or
oversized records can remain unconfirmed. Prompt and response text are never
stored in the observer's history.

A canonical cwd identifies the project. A session ID identifies an observed
conversation. They do not establish which VS Code window owns the chat.
Multiple windows can show the same stream, and **Choose Project or
Conversation** stores the chosen scope in VS Code workspace state. The indicator
uses the newest unread outcome observed in this window when there is no newer
activity in the selected scope. After two minutes, a completion becomes a
compact **Unread outcomes** notice and an unconfirmed turn becomes unknown.

## Upstream check

Reviewed against VS Code 1.150.0, official Codex extension 26.1209.21055 and
bundled Codex 0.177.0-alpha.2.1. The VS Code extension's original source is
closed. Its installed host bundle starts Codex over piped stdio and exposes no
activity API through VS Code extension exports. The proposed VS Code chat API
allows providers to manage their own sessions. It doesn't give companion
extensions a subscription to existing Codex sessions. See
[OpenAI's source availability](https://learn.chatgpt.com/docs/open-source),
[the matching VS Code API source](https://github.com/microsoft/vscode/blob/c1c08d4bc39acf595a956a93846b9cd257d466af/src/vscode-dts/vscode.proposed.chatSessionsProvider.d.ts),
and [the open upstream lifecycle API request](https://github.com/openai/codex/issues/38747).

App-server has authoritative `thread/status/changed` and `turn/completed`
notifications on its clients' connection. Starting another server would not
observe the IDE session, and resuming a thread participates in that session's
subscription lifecycle. The supported command hooks plus read-only terminal
confirmation fit the independent observer design. See
[app-server documentation](https://learn.chatgpt.com/docs/app-server),
[hook documentation](https://learn.chatgpt.com/docs/hooks),
[model request hook implementation](https://github.com/openai/codex/blob/39d015fba8c5c9c732be87450a28062a3d51ca1f/codex-rs/hooks/src/events/model_request.rs),
and [rollout persistence policy](https://github.com/openai/codex/blob/39d015fba8c5c9c732be87450a28062a3d51ca1f/codex-rs/rollout/src/policy.rs).
See [VALIDATION.md](VALIDATION.md) for the disposable-window tests.
