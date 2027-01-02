# Session handoff

Updated January 2, 2027. Read with `AGENTS.md` before resuming.

## Current product

Version **0.5.8** keeps new activity visible even after restoring 128 unread
outcomes. A full history drops acknowledged outcomes first, then the oldest
unread outcomes. Existing workspaces recover on the next turn after the
extension reloads. Hook definitions and the workspace storage format are unchanged.

The receiver verifies the session's VS Code source, session ID and exact
project folder before displaying hook activity. A tool running in another
project can no longer start a turn there. The receiver drains queued transcript
chunks without a polling delay. The status bar, title and optional panel show
blue for recent activity, purple for completion and red for failure. Codex
handles approvals and questions. Hook declarations and helpers are unchanged
from 0.5.5. Valid global hooks take precedence over project hooks.

The extension has separate first-time **Set Up Project**, project maintenance
(**Manage Project Hooks**) and **Clean Up Legacy Integration** commands. Project setup
requires explicit per-project consent and stays in the selected workspace.
Codex manages trust in its own review UI. The old command IDs work for saved
keybindings. Project maintenance previews updates and removal, opens the hook
file and clears local activity. Global legacy cleanup is a separate, explicit
action that preserves sound hooks and trust records.

Working 0.4 installations keep observing. An explicit update adds an
asynchronous `PreModelRequest` hook and folds `observer-config.json` into the
installation record. The existing seven definitions keep their trust hashes
when the Node path and project are the same. Missing owned files and known
moved installations can be updated. Unowned and edited files require manual
review. The current workspace's older installation was recognized without
altering its files.

Each window starts with new hook events instead of replaying the temporary
spool. Filesystem notifications wake the receiver, and bounded transcript reads
confirm terminal outcomes for matching session and turn IDs. Only unread
confirmed outcomes persist. The chosen project/conversation is stored in the
workspace. Multiple windows on a project can observe the same conversations.
The colored status-bar item stays the default. The large panel opens on request.

The maintenance pass aligned the installer output with those commands, made the
VSIX file list explicit, removed the obsolete visual mockup, and simplified
project file inspection and UI refresh. The product fixture now discovers the
installed Codex extension directly. See [MAINTENANCE.md](MAINTENANCE.md).

Routine upgrades and reloads reuse working hooks. Background maintenance can
restore the exact owned helper, and setup in 0.5.2 or later authorizes
helper-only upgrades for that project under unchanged declarations. Missing
registrations, changed Node paths, unrecognized files and global legacy cleanup
require deliberate review. The production helper and hook definitions shipped
in 0.5.2 match 0.5.1.

## Upstream boundary

The latest disposable product test used official Codex extension
`26.1218.151242`, bundled Codex `0.180.0-alpha.5.1` and VS Code `1.151.1`.
The earlier integration study matched official Codex extension `26.1209.21055`, bundled
Codex `0.177.0-alpha.2.1` and VS Code `1.150.0`. The installed compiled
extension launches its own piped app-server and exposes no lifecycle API for
other VS Code extensions. App-server has precise runtime notifications for its
clients, and the supported project hooks provide the bounded observation path.
Hook inputs do not establish definitive waiting state or automatic window
ownership. The earlier private-introspection study remains closed.

See [INTEGRATION.md](INTEGRATION.md) for current source evidence and behavior.
Read [SOURCES.md](SOURCES.md) and the ignored `sources/manifest.json` before
upstream work. Leave reference snapshots under ignored `sources/`.

## Verification and delivery

The two-window deterministic VS Code fixture covered recent activity, confirmed
completion in both windows, stale-event suppression for a newly opened window,
separate acknowledgement, failure, missing-helper detection and recovery, the
model-request hook, global sound-hook equivalents, blue status during a
permission request and the optional panel. Synthetic receiver tests also
cover cross-project tool activity, parent folders, CLI sessions, incomplete
session headers and draining a large backlog.
The additional isolated feasibility fixture covered interruption, a blocking
question and missing/hung observer isolation. Both used localhost test responses
and disposable homes without personal credentials or model requests.

Run `npm run ci:local` on macOS with Node 22 before handing off further changes.
The local rehearsal is separate from GitHub CI. Mission Control visibility at
the user's normal thumbnail scale remains a visual check.

No Git writes were performed or authorized. Git reads use
`~/sync/scripts/git-safe`. Consent remains required for changes to hook declarations in real projects.
