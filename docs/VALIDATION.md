# Validation

```sh
npm run ci:local
npm run validate
npm run test:vscode
npm run package
```

Before handing off changes, use Node 22 from `.node-version` and run
`npm run ci:local` on macOS. It copies tracked and non-ignored untracked files
through the approved read-only wrapper into a temporary directory, snapshots
that clean copy, then runs the same `npm ci`, `npm run validate` and
`npm run package` commands as CI. Deleted files stay deleted; ignored local files
are excluded. The original dependencies and build output are left alone. A
successful rehearsal removes its copy; a failure preserves it for inspection.
This exercises the current working files, not just the last commit. It does not
emulate GitHub's hosted service, repository policies or action downloads.

`npm run validate` includes `npm run check:workflows`, which uses official
actionlint 1.7.12 binaries with pinned archive SHA-256 checksums. The initial run
requires network access, `curl` and `tar`; the archive is cached under ignored
`node_modules/.cache/`. macOS and Linux on x64/arm64 are supported by this check.
Optional ShellCheck and Pyflakes integrations are disabled for consistent results.
The checker validates workflow syntax, keys and expression context availability;
for example, `runner.temp` is invalid in job-level `env`. The workflow now derives
the manifest location from `$RUNNER_TEMP` inside a running step and exports it via
`$GITHUB_ENV`. Workflow validation is local and requires no GitHub credentials.

Local validation covers syntax, workflow expressions, formatting, lint, public-file hygiene, no private
interception or appearance mutation, setup consent/cancellation, ownership and
preservation of external files, shell quoting, metadata-only output, missing
receivers/helpers, stale and out-of-order events, terminal confirmation and
distinct failed/interrupted outcomes, persisted acknowledgement, and webview
escaping/recreation. Legacy cleanup regressions remain covered.

The public-file check uses the user's read-only `git-safe` wrapper by default;
`GIT_READ_ONLY_BIN` can select another approved read-only wrapper. No Git writes
are part of validation, source updates or packaging.

GitHub runners do not have that personal wrapper. CI runs
`node scripts/snapshot-public-files.js "$PUBLIC_FILES_MANIFEST"` in the fresh
checkout before `npm ci`, storing a NUL-separated file list under the runner's
temporary directory. The public-file check reads that list when
`PUBLIC_FILES_MANIFEST` is set, without invoking Git. The snapshot excludes only
root `.git` metadata, so accidentally committed generated/private files still
fail validation. It must run before dependencies and build outputs are created;
local validation continues to use the wrapper and includes untracked files.

The packaging tool's `@azure/identity` dependency currently requires MSAL Node 6,
which is affected by GHSA-xcx6-jx8p-x3h5. A scoped npm override pins its
`@azure/msal-node` to patched version 7.1.1. MSAL 7 removes the interactive
`responseMode` option; the installed Identity adapter does not pass that option.
Remove the override when the upstream dependency accepts a patched version.
After changing this override, run `npm audit`, `npm run validate` and
`npm run package`; packaging checks do not exercise authenticated publishing.

Version 0.5.1 updates ESLint and its development dependencies. The npm audit
still reports the moderate `minimatch` finding through `@vscode/vsce`. Build
dependencies are outside the VSIX, and the package file selection is covered
by a test.

The real VS Code test discovers the installed official Codex extension directly. It installs
the production helper only in a disposable project and trusts only those exact
definitions via a public RPC in an empty disposable Codex home. Both its runtime
and IDE phases are sandboxed against personal Codex-home reads, home/application
writes and non-localhost outbound network. It uses a deterministic local Responses
fixture and no personal credentials or real model requests.

The product fixture runs two real VS Code windows in separate disposable
profiles on the same project. An earlier consented helper is upgraded at startup.
The second window opens after the first
acknowledges a completed turn. It verifies that the earlier completion is not
replayed, then observes a new turn in both windows and acknowledges the outcome
in one workspace without changing the other. The first window also checks the
model request hook, distinct failed outcome, global Stop and PermissionRequest
handlers, concurrent exact helper recovery, paused maintenance while disabled,
recovery on re-enable, unchanged Codex hook trust, and the optional panel.
The final synthetic approval stays unanswered. The test checks that its
permission hook runs while the title, panel presentation and status bar
remain blue. Disposing the profile ends that turn. Results and launch logs
are kept in the reported disposable directory.
Native consent dialogs are exercised by the setup controller tests.

The separate `npm run research:hooks` fixture verifies a blocking question and
an interrupted turn through the bundled runtime's public app-server protocol,
as well as missing and hung observer isolation in the actual IDE.

Mission Control recognition at the user's preferred window count/thumbnail size
still needs a manual check: the strip has the existing bar's fixed height and can
become thin at small thumbnail sizes. Do not claim exact waiting state or exclusive
window ownership from these tests.
