# Codex Activity

A colored strip in the existing status bar for the official Codex extension in
local macOS VS Code. It uses solid block characters and foreground color in this
extension's own item, with no extra editor-height cost. It does not recolor chrome
backgrounds, write theme settings, patch VS Code, or intercept Codex's execution.

- **Blue — Working** means a VS Code turn in this project has recent activity.
- **Purple — Finished** means the session record confirms that turn completed.
- **Red — Failed** means the session record reports an error.

Click a purple or red strip to acknowledge the outcome. Interrupted, stale and
unconfirmed turns use compact text. Approvals and questions stay in Codex.
The extension leaves your approval settings alone.

## Window switcher

The window title automatically follows the colored strip. **Switch Window**
shows 🔵 project - working, 🟣 Finished or 🔴 Failed alongside the
usual macOS editor and workspace information. VS Code adds **Current Window**.
The icon and label disappear when the strip clears.

After upgrading, run **Developer: Reload Window** in each window you want
to monitor, or quit and reopen VS Code. **Switch Window** reads the titles
when it opens. Close and reopen the picker to see later changes.

The extension defaults to a simple hyphen between title segments without writing settings. An explicit
user or workspace `window.title` takes precedence. Custom templates can use
`${codexActivityIcon}` before a fixed label and `${separator}${codexActivityStatus}` for the status with its leading hyphen.
Use `${codexActivityStatus}` for the label alone. The default uses `${windowIdLabel}` for the workspace name.
**Id Window** replaces that name for the current session.
For an optional editor name, use the default prefix
`${codexEditorIcon}${activeEditorShort}${separator}${codexWorkspaceIcon}${windowIdLabel}`.
This puts the dot directly before the file or project name.

## Install for all local projects

```sh
./install.sh
./install-global-hooks.sh
```

The global installer requires Node.js 18 or newer. It adds eight Codex Activity
hooks to `$CODEX_HOME/hooks.json` (`~/.codex/hooks.json` by default), alongside
existing entries. Reload VS Code, review the **Codex Activity (global)** entries in
**Codex settings → Hooks**, and start a new chat. The CLI and VS Code can share a
`CODEX_HOME`. The indicator ignores sessions marked as CLI activity.

The extension receives activity for all trusted local workspace folders and shows
the selected project or conversation. Two windows on the same folder can select
different conversations. Global hooks take precedence when both installations are
present, with project hooks available as a fallback.

## Install for one project

Click **Codex: set up project** in the status bar or run
**Codex Activity: Set Up Project**. Review the files and confirm for that project.
Setup requires a standalone Node.js 18+ installation. It detects common locations
or uses the absolute path in `codexActivity.nodePath`.

Setup adds `.codex/hooks.json`, a helper and installation record under
`.codex/codex-activity/`, and local ignore rules in `.codex/.gitignore`. It stores
enablement in VS Code workspace storage. If the project already has its own
`hooks.json`, the setup dialog explains the conflict and offers to open the file.

In the Codex sidebar, open **Codex settings → Hooks**, review the **Codex Activity**
entries, and allow them in Codex. Start a new chat in that project. VS Code
workspace trust, Codex project trust and Codex hook trust are separate.

No extra panel needs to stay open. Keep VS Code's existing status bar visible;
`codexActivity.beaconWidth` adjusts the strip width (24 block characters by
default). It uses status-bar width without reducing editor height. Mission Control
visibility still depends on thumbnail scale: the existing bar's fixed height may
become thin when many windows are shown.

**Codex Activity: Show Panel** opens the optional large detail panel on request.
It starts hidden and is never opened by setup or incoming events. The status-bar
strip continues working while that panel is closed.

## Independence and limitations

Eight asynchronous command hooks publish only event metadata to temporary
storage while a window is listening. Filesystem notifications wake the observer,
with polling as a fallback. The helper returns a neutral exit and sends nothing
to Codex. A missing, unavailable or hung helper leaves Codex able to continue
in the tested failure cases.

The receiver checks the session file for a VS Code source and an exact match
between the session's recorded folder and the selected project. A prompt, model
request or recorded turn start can turn the strip blue. Running a tool in a
different project cannot light up that project's window. Missing or delayed
session metadata can delay or suppress the indicator.

An unfinished turn becomes unknown after two minutes without fresh signals.
Purple requires a matching terminal record in the existing Codex session file.
The time to confirm an outcome depends on Codex writing that record. After two
minutes, the status bar shows older completions as **Unread outcomes**.
A window starts receiving new activity when monitoring begins, so opening or
reloading a window won't replay earlier spool events. Confirmed unread outcomes
from earlier windows appear as a compact **Unread outcomes** item until
acknowledged or superseded on the status bar by new activity.

Routing is **project/thread based**. Windows on the same project can see the same
conversation. Use **Choose Project or Conversation** to pin a conversation in
that workspace. The extension cannot identify which window owns a Codex chat
or definitively tell whether a reported approval is still waiting.

## Updates and cleanup

For an eligible project whose registered hooks and ignore rules are intact,
Codex Activity restores a missing helper from the exact copy recorded at setup.
Setup in 0.5.2 or later also authorizes newer helper versions under those same
hook definitions. Monitor and helper maintenance pause when disabled. A removed
hook registration, edited files, a moved project or a missing Node executable
may require a project review. Changes to hook definitions still go through
Codex's trust review.

- **Manage Project Hooks** reviews available updates, removes owned hooks, opens
  the hook file or clears the selected project's activity in this workspace.
  A working 0.4 installation stays usable. An explicit update adds the model
  request hook and removes the old helper configuration file.
- **Clean Up Legacy Integration** is a separate command for old global notify,
  hook and proxy integrations. It previews recognized artifacts before removal.
  Codex keeps its trust records, and a hook whose position changes may need to
  be reviewed again.
- **Show Diagnostics** reports project setup, observer status and recent events.
  The old setup and repair command IDs still work for existing keybindings.

See the [integration guide](https://github.com/tloureiro/vscode-codex-activity-status/blob/HEAD/docs/INTEGRATION.md)
for artifact ownership and lifecycle details.

## Settings

| Setting                         | Default | Behavior                                                             |
| ------------------------------- | ------- | -------------------------------------------------------------------- |
| `codexActivity.enabled`         | `true`  | Listen in workspaces with user or project hooks                      |
| `codexActivity.autoAcknowledge` | `false` | Optionally clear unread outcomes when returning to this window       |
| `codexActivity.nodePath`        | empty   | Detect Node, or choose an absolute standalone runtime path for setup |
| `codexActivity.beaconWidth`     | `24`    | Strip width in solid block characters (8–48)                         |

Disabling monitoring removes this window's receiver immediately. Other enabled
windows can continue observing the same project. Project hooks stay installed
until you explicitly remove them. Hooks return without publishing events
once no live receiver remains. No background monitoring daemon is installed.

## Development

```sh
npm ci
npm run ci:local
npm run sources:update
npm run test:vscode
```

Use Node 22 (see `.node-version`). `npm run ci:local` rehearses CI in a disposable
copy of the current public files: fresh dependency installation, validation and
VSIX packaging. It includes uncommitted changes and uses no Git writes.
For a faster check with existing dependencies, run `npm run validate`.
Both commands validate GitHub Actions syntax and expressions with a pinned
actionlint release, downloaded on first use.

The live test uses installed applications in a disposable profile, a localhost
fake model and an OS sandbox. It needs permission to open that profile and listen
on localhost. It makes no real model requests and changes no normal configuration.

See [integration](https://github.com/tloureiro/vscode-codex-activity-status/blob/HEAD/docs/INTEGRATION.md), [validation](https://github.com/tloureiro/vscode-codex-activity-status/blob/HEAD/docs/VALIDATION.md),
[source references](https://github.com/tloureiro/vscode-codex-activity-status/blob/HEAD/docs/SOURCES.md), and [hook feasibility](https://github.com/tloureiro/vscode-codex-activity-status/blob/HEAD/docs/HOOK-FEASIBILITY.md).
