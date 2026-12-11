# Maintenance and compatibility

The production entry point is `src/extension.js`. It registers the status item,
optional panel and project commands. `src/setup.js` handles consent, and loads
`src/legacy-cleanup.js` for the explicit global cleanup command. The project
installer copies `src/activity-helper.js` into the selected project. That
helper runs independently of the VS Code extension host.

The extension still accepts saved command IDs from the completion-only and 0.4
releases. The installer also accepts the old `CODEX_COMPLETION_CODE_BIN`
override. Support for the split 0.4 helper configuration lets existing projects
observe activity and update through the current consent dialog. These paths
serve existing installations. See [INTEGRATION.md](INTEGRATION.md).

`package.json` selects the runtime files and activity icon for the VSIX.
The package also includes its manifest, README and license. A packaging
test checks that arbitrary local files and project hook files stay out of the
extension. VSIX files in `dist/` are ignored build output.

The historical introspection study and its pinned reproduction tools live under
`research/introspection/`. The existing hook feasibility fixture lives under
`research/hooks/`; the product's live test also uses its app-server client.
Generated source snapshots and disposable findings stay under ignored
`sources/`. See [STUDY-DECISION.md](STUDY-DECISION.md) and
[VALIDATION.md](VALIDATION.md).

The interactive status-bar mockup was removed in 0.5.1. The production
status-bar tests and the disposable two-window fixture cover the implemented
behavior.
