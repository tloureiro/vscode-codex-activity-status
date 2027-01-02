'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { ProjectHooks, createProjectSpool, hash } = require('./project-hooks');
const { globalHookStatus } = require('./global-hooks');
const { projectSpool } = require('./activity-helper');
const { ActivityState } = require('./activity-state');
const { ActivityEvents } = require('./activity-events');
const { ActivityView, presentation } = require('./activity-view');
const { StatusPresenter, createTitlePublisher } = require('./status-presenter');
const { Setup } = require('./setup');
let controller;
async function activate(context) {
  function settings() {
    const config = vscode.workspace.getConfiguration('codexActivity');
    return {
      enabled: context.workspaceState.get('activityEnabled', config.get('enabled', true)),
      autoAcknowledge: config.get('autoAcknowledge', false),
      nodePath: config.get('nodePath', ''),
      beaconWidth: config.get('beaconWidth', 24),
    };
  }
  const output = vscode.window.createOutputChannel('Codex Activity');
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  status.name = 'Codex Activity';
  status.show();
  context.subscriptions.push(output, status);
  // Both extensions contribute the same template. Id Window owns this
  // slot when installed, otherwise supply the workspace name ourselves.
  if (!vscode.extensions.getExtension('tloureiro.vscode-appearance-hacks')) {
    const publishWorkspace = async () => {
      try {
        await vscode.commands.executeCommand(
          'registerWindowTitleVariable',
          'windowIdLabel',
          'codexWorkspaceName',
        );
        await vscode.commands.executeCommand(
          'setContext',
          'codexWorkspaceName',
          vscode.workspace.name,
        );
      } catch (error) {
        output.appendLine('Workspace title unavailable: ' + error.message);
      }
    };
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(publishWorkspace));
    await publishWorkspace();
  }
  const publishTitle = createTitlePublisher(vscode.commands, (error) =>
    output.appendLine('Window title unavailable: ' + error.message),
  );
  const presenter = new StatusPresenter(status, (state) =>
    publishTitle(state, Boolean(vscode.window.tabGroups.activeTabGroup.activeTab)),
  );
  const projects = new Map();
  const savedScope = context.workspaceState.get('activityScope');
  let selectedProject = savedScope?.project ?? context.workspaceState.get('activityProject');
  let selectedSession = savedScope?.session ?? null;
  let disposed = false;
  let saveTimer;
  let saving = Promise.resolve();
  let focused = vscode.window.state.focused;
  let error = '';
  const trace = [];
  const selected = () => projects.get(selectedProject) || projects.values().next().value;
  function record(event, detail = {}) {
    trace.push({ at: new Date().toISOString(), event, ...detail });
    if (trace.length > 50) trace.shift();
  }
  function saveScope() {
    return context.workspaceState.update('activityScope', {
      project: selectedProject,
      session: selectedSession,
    });
  }
  function model({ enabled } = settings()) {
    const project = selected();
    return {
      enabled,
      project: project?.hooks.project || null,
      projectName: project?.name || '',
      sessionId: selectedSession,
      health: project
        ? { code: project.health.code, detail: project.health.detail }
        : { code: 'unsupported', detail: 'Open a local macOS project.' },
      summary: project?.state.summary(Date.now(), selectedSession) || {
        state: 'idle',
        unread: 0,
        conversations: 0,
        connected: false,
      },
    };
  }
  const view = new ActivityView(model, {
    setup: () => guarded(() => setup.run('setup', selected())),
    manage: () => guarded(() => setup.run('manage', selected())),
    acknowledge: () => guarded(acknowledge),
    select: () => guarded(chooseScope),
  });
  context.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider('codexActivity.panel', view),
  );
  function render() {
    if (disposed) return;
    const preferences = settings();
    const current = model(preferences);
    presenter.update(current, preferences.beaconWidth);
    view.update(current);
  }
  async function guarded(action) {
    try {
      return await action();
    } catch (caught) {
      error = caught.message;
      output.appendLine(caught.stack || caught.message);
      await vscode.window.showErrorMessage('Codex Activity: ' + caught.message);
      render();
    }
  }
  function persist(project) {
    project.dirty = true;
    clearTimeout(saveTimer);
    if (!disposed) saveTimer = setTimeout(() => save().catch(() => {}), 700);
  }
  function save() {
    const writes = [...projects.values()].filter((project) => project.dirty);
    for (const project of writes) project.dirty = false;
    const snapshots = writes.map((project) => [project.key, project.state.serialize()]);
    const result = saving.then(async () => {
      for (const [key, snapshot] of snapshots) await context.workspaceState.update(key, snapshot);
    });
    saving = result.catch((caught) => {
      for (const project of writes) project.dirty = true;
      output.appendLine(caught.message);
    });
    return result;
  }
  function stop(project) {
    project.events?.dispose();
    project.events = null;
    project.state.resetLive();
  }
  function refresh() {
    if (disposed) return;
    const { enabled, nodePath } = settings();
    const local =
      process.platform === 'darwin' && !vscode.env.remoteName && vscode.workspace.isTrusted
        ? (vscode.workspace.workspaceFolders || []).filter((folder) => folder.uri.scheme === 'file')
        : [];
    const global = local.length ? globalHookStatus() : null;
    const retained = new Set();
    for (const folder of local) {
      try {
        const hooks = new ProjectHooks(folder.uri.fsPath, context.extensionPath);
        const id = hooks.project;
        retained.add(id);
        let project = projects.get(id);
        if (!project) {
          const key = 'activityState.' + hash(id).slice(0, 24);
          const saved = context.workspaceState.get(key, []);
          const state = new ActivityState(saved);
          project = {
            hooks,
            name: folder.name,
            key,
            state,
            dirty: false,
          };
          projects.set(id, project);
          if (Array.isArray(saved) && saved.length !== state.serialize().length) persist(project);
        }
        project.health = global
          ? {
              code: 'installed',
              scope: 'global',
              detail: 'Global Codex Activity hooks are installed.',
            }
          : hooks.status(nodePath);
        if (
          enabled &&
          !setup.busy &&
          project.health.maintenance &&
          Date.now() >= (project.maintenanceRetryAt || 0)
        ) {
          try {
            const operation = project.health.maintenance;
            project.health = hooks.maintain(nodePath);
            if (project.health.code === 'installed' && !project.health.maintenance)
              record('helperMaintenance', { project: project.name, operation });
          } catch (caught) {
            // Another host may be completing the same work. Ordinary I/O
            // failures stay visible in diagnostics without recurring dialogs.
            if (caught.code !== 'PROJECT_HOOKS_BUSY') {
              project.maintenanceRetryAt = Date.now() + 30000;
              output.appendLine(`Project helper maintenance (${project.name}): ${caught.message}`);
              record('helperMaintenanceError', { project: project.name, detail: caught.message });
            }
            project.health = hooks.status(nodePath);
          }
        }
        const installation = global
          ? { project: id, root: projectSpool(global.parent, id) }
          : project.health.manifest;
        const shouldListen = enabled && installation && project.health.code === 'installed';
        if (!shouldListen || (project.events && project.events.root !== installation.root))
          stop(project);
        if (shouldListen && !project.events) {
          try {
            createProjectSpool(path.dirname(installation.root), id);
            project.events = new ActivityEvents(
              installation,
              (event) => {
                if (disposed || !settings().enabled) return;
                const evicted = project.state.accept(event);
                if (evicted?.unread) persist(project);
                record(event.event, {
                  project: project.name,
                  sessionId: event.sessionId,
                  turnId: event.turnId,
                });
              },
              (sessionId, payload, at, unread) => {
                if (disposed || !settings().enabled) return;
                if (project.state.terminal(sessionId, payload, at, unread)) {
                  record('terminal', { project: project.name, sessionId, turnId: payload.turn_id });
                  if (unread) persist(project);
                }
              },
              {
                codexHome: global?.codexHome,
                onBatch: () => {
                  if (project === selected()) render();
                },
                onError: (caught) => {
                  stop(project);
                  project.health = { code: 'error', detail: caught.message };
                  error = caught.message;
                  render();
                },
              },
            ).start();
          } catch (caught) {
            project.health = { code: 'error', detail: caught.message };
          }
        }
      } catch (caught) {
        error = caught.message;
        output.appendLine(caught.message);
      }
    }
    for (const [id, project] of projects)
      if (!retained.has(id)) {
        if (project.dirty) save().catch(() => {});
        stop(project);
        projects.delete(id);
      }
    if (!projects.has(selectedProject)) {
      selectedProject = projects.keys().next().value;
      selectedSession = null;
    }
    render();
  }
  async function chooseProject() {
    if (!projects.size) throw new Error('Open a trusted local macOS project first.');
    if (projects.size === 1) return selected();
    const picked = await vscode.window.showQuickPick(
      [...projects.values()].map((project) => ({
        label: project.name,
        description: project.hooks.project,
        project,
      })),
      { title: 'Choose project for Codex Activity' },
    );
    if (!picked) return null;
    return picked.project;
  }
  const setup = new Setup(vscode, context, {
    refresh,
    contains: (project) => projects.get(project.hooks.project) === project,
    chooseProject,
    settings,
    disposed: () => disposed,
    openHooks,
    clear: async (project) => {
      stop(project);
      project.state = new ActivityState();
      project.dirty = true;
      if (project === selected()) {
        selectedSession = null;
        await saveScope();
      }
      await save();
    },
  });
  async function acknowledge() {
    const project = selected();
    if (!project?.state.acknowledge(selectedSession)) return;
    project.dirty = true;
    record('acknowledged');
    await save();
    render();
  }
  async function chooseScope() {
    const project = await chooseProject();
    if (!project) return;
    const sessions = new Set(project.state.sessions());
    if (project === selected() && selectedSession) sessions.add(selectedSession);
    const choice = await vscode.window.showQuickPick(
      [
        { label: 'All project conversations', sessionId: null },
        ...[...sessions].map((sessionId) => ({
          label: 'Thread ' + sessionId.slice(0, 8),
          description: sessionId,
          sessionId,
        })),
      ],
      { title: 'Activity scope · ' + project.name },
    );
    if (choice) {
      selectedProject = project.hooks.project;
      selectedSession = choice.sessionId;
      await saveScope();
      render();
    }
  }
  async function openHooks(project = selected()) {
    if (project && fs.existsSync(project.hooks.hooksFile))
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(project.hooks.hooksFile));
  }
  function diagnostics() {
    output.appendLine(
      JSON.stringify(
        {
          version: context.extension.packageJSON.version,
          vscode: vscode.version,
          model: model(),
          projects: [...projects.values()].map((project) => ({
            project: project.hooks.project,
            status: project.health.code,
            hookScope: project.health.scope ?? 'project',
            updateAvailable: Boolean(project.health.updateAvailable),
            observing: Boolean(project.events),
          })),
          recentEvents: trace,
          error,
        },
        null,
        2,
      ),
    );
    output.show(true);
  }
  const commands = {
    'codexActivity.show': () => vscode.commands.executeCommand('codexActivity.panel.focus'),
    'codexActivity.setup': () => setup.run(),
    'codexActivity.manageHooks': () => setup.run('manage'),
    'codexActivity.cleanupLegacy': () => setup.run('legacy'),
    'codexActivity.acknowledge': acknowledge,
    'codexActivity.chooseScope': chooseScope,
    'codexActivity.diagnostics': diagnostics,
  };
  // Old keybindings share the same handlers as the current commands.
  const compatibility = {
    'codexActivity.repair': () =>
      setup.run(selected()?.health.code === 'setup' ? 'setup' : 'manage'),
    'codexActivity.installProjectHooks': commands['codexActivity.setup'],
    'codexActivity.removeProjectHooks': () => setup.run('remove'),
    'codexActivity.openHooks': openHooks,
    'codexCompletion.setup': commands['codexActivity.setup'],
    'codexCompletion.acknowledge': acknowledge,
    'codexCompletion.diagnostics': diagnostics,
    'codexCompletion.cleanupLegacy': commands['codexActivity.cleanupLegacy'],
    'codexCompletion.removeIntegration': commands['codexActivity.cleanupLegacy'],
  };
  for (const [id, action] of Object.entries({ ...commands, ...compatibility }))
    context.subscriptions.push(vscode.commands.registerCommand(id, () => guarded(action)));
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(render),
    vscode.window.tabGroups.onDidChangeTabGroups(render),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.workspace.onDidChangeConfiguration((event) =>
      guarded(async () => {
        if (
          event.affectsConfiguration('codexActivity.enabled') &&
          context.workspaceState.get('activityEnabled') !== undefined
        )
          await context.workspaceState.update('activityEnabled', undefined);
        if (event.affectsConfiguration('codexActivity')) refresh();
      }),
    ),
    vscode.window.onDidChangeWindowState((state) => {
      const returned = state.focused && !focused;
      focused = state.focused;
      if (returned && settings().autoAcknowledge) guarded(acknowledge);
      if (state.focused) refresh();
    }),
  );
  const healthTimer = setInterval(refresh, 5000);
  healthTimer.unref();
  refresh();
  controller = {
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(saveTimer);
      clearInterval(healthTimer);
      for (const project of projects.values()) project.events?.dispose();
      await Promise.all([save(), publishTitle(null)]);
    },
  };
  context.subscriptions.push(controller);
  return {
    setupStatus: () => selected()?.health || { code: 'unsupported' },
    summary: () => model().summary,
    presentation: () => presentation(model()),
    beacon: () => presenter.snapshot(),
    panelVisible: () => Boolean(view.view?.visible),
  };
}
async function deactivate() {
  await controller?.dispose();
}
module.exports = { activate, deactivate };
