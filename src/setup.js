'use strict';
const { resolveNode } = require('./project-hooks');

class Setup {
  constructor(vscode, context, options) {
    this.vscode = vscode;
    this.context = context;
    this.options = options;
  }
  async run(mode = 'setup', target) {
    if (this.busy) return;
    this.busy = true;
    try {
      if (mode === 'legacy') return await this.cleanupLegacy();
      this.options.refresh();
      const project = target || (await this.options.chooseProject());
      if (!project) return;
      const { hooks, name } = project;
      if (mode === 'setup' && project.health?.scope === 'global') {
        if (this.options.settings().enabled) {
          await this.vscode.window.showInformationMessage(project.health.detail);
        } else if (
          await this.confirm(
            'Enable Monitoring',
            `Enable Codex Activity in ${name}?`,
            'Receive activity from the installed global hooks in this workspace.',
            project,
          )
        ) {
          await this.context.workspaceState.update('activityEnabled', true);
        }
        return;
      }
      const status = hooks.status(this.options.settings().nodePath);
      if (mode === 'manage') {
        const choice = await this.vscode.window.showQuickPick(
          [
            ...(status.code === 'setup' ? ['Set Up Project'] : []),
            ...(status.updateAvailable ? ['Update Project Hooks'] : []),
            ...(status.manifest ? ['Remove Project Hooks'] : []),
            ...(!this.options.settings().enabled &&
            status.code === 'installed' &&
            !status.updateAvailable
              ? ['Enable Monitoring']
              : []),
            ...(status.hasHooks ? ['Open Project Hook File'] : []),
            'Clear Local Activity',
          ],
          { title: 'Codex Activity · ' + name, placeHolder: status.detail },
        );
        if (choice === 'Open Project Hook File') return await this.options.openHooks(project);
        if (choice === 'Clear Local Activity') return await this.options.clear(project);
        if (!choice) return;
        mode = choice === 'Remove Project Hooks' ? 'remove' : 'setup';
      }
      if (status.code === 'conflict') {
        const action = 'Open Project Hook File';
        const choice = await this.vscode.window.showWarningMessage(
          status.detail,
          ...(status.hasHooks ? [action] : []),
        );
        if (choice === action) await this.options.openHooks(project);
        return;
      }
      if (mode === 'remove') {
        if (!status.manifest) return;
        const plan = hooks.removalPlan();
        if (
          await this.confirm(
            'Remove Project Hooks',
            `Remove Codex Activity hooks from ${name}?`,
            'Remove the owned hook file, helper and installation record, and clear local activity in this workspace. An unchanged ignore file created by this extension is removed if there are no other helper files. Codex keeps its own trust records.',
            project,
          )
        ) {
          hooks.remove(plan);
          await this.options.clear(project);
        }
        return;
      }
      if (status.code === 'installed' && !status.updateAvailable) {
        if (
          !this.options.settings().enabled &&
          (await this.confirm(
            'Enable Monitoring',
            `Enable Codex Activity in ${name}?`,
            'Use the existing project hooks and enable monitoring in this VS Code workspace.',
            project,
          ))
        ) {
          await this.context.workspaceState.update('activityEnabled', true);
        } else if (this.options.settings().enabled) {
          await this.vscode.window.showInformationMessage(status.detail);
        }
        return;
      }
      if (!this.vscode.extensions.getExtension('openai.chatgpt'))
        throw new Error('Install the official Codex extension before setting up project activity.');
      const node = await resolveNode(this.options.settings().nodePath, status.manifest?.node);
      const plan = hooks.plan(node, { maintainHelper: true });
      const enableMonitoring = !this.options.settings().enabled;
      const updating = Boolean(plan.status.manifest);
      const label = updating ? 'Update Project Hooks' : 'Set Up Project';
      if (
        !(await this.confirm(
          label,
          updating
            ? `Update Codex Activity hooks in ${name}?`
            : `Set up Codex Activity in ${name}?`,
          `Review project files in ${hooks.project}. This writes the local .codex/hooks.json, the helper and its installation record in .codex/codex-activity/, and ignore rules in .codex/.gitignore. While monitoring is enabled, Codex Activity can restore and update its own helper in this project using the same hook definitions. The helper uses ${node}. Codex trust remains a separate review.`,
          project,
        ))
      )
        return;
      hooks.install(plan);
      if (enableMonitoring && !this.options.settings().enabled)
        await this.context.workspaceState.update('activityEnabled', true);
      this.options.refresh();
      await this.vscode.window.showInformationMessage(
        'Project hooks are ready. In Codex settings → Hooks, review any new or changed Codex Activity entries, then start a new chat.',
      );
    } finally {
      this.busy = false;
      this.options.refresh();
    }
  }
  async confirm(action, message, detail, project) {
    const choice = await this.vscode.window.showWarningMessage(
      message,
      { modal: true, detail },
      action,
    );
    if (choice !== action || this.options.disposed()) return false;
    if (project) {
      this.options.refresh();
      if (!this.vscode.workspace.isTrusted || !this.options.contains(project))
        throw new Error('The project or workspace trust changed during confirmation.');
    }
    return true;
  }
  async cleanupLegacy() {
    // Reading and changing legacy integration files requires this explicit action.
    const { LegacyCleanup } = require('./legacy-cleanup');
    const integration = new LegacyCleanup(this.vscode, this.context);
    const plan = integration.plan();
    if (!plan.needed) {
      await this.vscode.window.showInformationMessage(
        'No legacy Codex Activity integration found.',
      );
      return;
    }
    if (
      await this.confirm(
        'Clean Up Legacy Integration',
        'Clean up the legacy Codex Activity integration?',
        `${plan.detail}\n\nRemove recognized old activity settings and helpers. Your global sound hooks and Codex trust records are kept. Codex may ask you to re-review a hook if its position changes.`,
      )
    ) {
      await integration.remove(plan);
      await this.vscode.window.showInformationMessage(
        'Legacy integration cleaned up. Restart Codex to reload its configuration.',
      );
    }
  }
}
module.exports = { Setup };
