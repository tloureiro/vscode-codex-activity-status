'use strict';
const { presentation } = require('./activity-view');

class StatusPresenter {
  constructor(item, publish = () => {}) {
    this.publish = publish;
    this.item = item;
  }
  update(model, width = 24) {
    const p = presentation(model);
    const openCodex = ['working', 'attention', 'checking', 'unknown'].includes(model.summary.state);
    const active =
      model.enabled &&
      model.health.code === 'installed' &&
      (model.summary.connected || model.summary.unread > 0) &&
      ['working', 'attention', 'finished', 'failed'].includes(model.summary.state);
    this.publish(active ? model.summary.state : null);
    const blocks = Math.max(8, Math.min(48, Number.isFinite(width) ? Math.round(width) : 24));
    const text = `${active ? '█'.repeat(blocks) : '$(pulse)'} Codex: ${p.title.toLowerCase()}`;
    const color = active ? p.color : undefined;
    let command = 'codexActivity.chooseScope';
    let action = 'Click to choose a project or conversation.';
    if (!model.project || model.health.code === 'error') {
      command = 'codexActivity.diagnostics';
      action = 'Click for diagnostics.';
    } else if (!model.enabled || ['setup', 'update'].includes(model.health.code)) {
      command = 'codexActivity.setup';
      action =
        model.health.code === 'setup'
          ? 'Click to set up project activity.'
          : model.health.code === 'update'
            ? 'Click to review the hook update.'
            : 'Click to enable monitoring.';
    } else if (model.health.code === 'conflict') {
      command = 'codexActivity.manageHooks';
      action = 'Click to manage project hooks.';
    } else if (openCodex || (!model.summary.connected && !model.summary.unread)) {
      command = 'chatgpt.openSidebar';
      action = 'Click to open Codex.';
    } else if (model.summary.unread > 0) {
      command = 'codexActivity.acknowledge';
      action = 'Click to acknowledge.';
    }
    const scope = model.sessionId
      ? 'Thread ' + model.sessionId.slice(0, 8)
      : 'All project conversations';
    const tooltip = `${p.detail}${model.projectName ? '\n' + model.projectName + ' · ' + scope : ''}${model.summary.unread ? '\nUnread outcomes: ' + model.summary.unread : ''}\n${action}`;
    const label = `Codex Activity: ${p.title}. ${p.detail}. ${action}`;
    if (this.item.text !== text) this.item.text = text;
    if (this.item.color !== color) this.item.color = color;
    if (this.item.command !== command) this.item.command = command;
    if (this.item.tooltip !== tooltip) this.item.tooltip = tooltip;
    if (this.item.accessibilityInformation?.label !== label)
      this.item.accessibilityInformation = { label, role: 'button' };
  }
  snapshot() {
    return {
      text: this.item.text,
      color: this.item.color || null,
      command: this.item.command,
    };
  }
}

const titles = {
  working: ['🔵 ', 'Working'],
  attention: ['🟠 ', 'Needs attention'],
  finished: ['🟣 ', 'Finished'],
  failed: ['🔴 ', 'Failed'],
};

function createTitlePublisher(commands, report) {
  const names = [
    'codexActivityIcon',
    'codexActivityStatus',
    'codexEditorIcon',
    'codexWorkspaceIcon',
  ];
  let registered = false;
  let previous;
  let pending = Promise.resolve();
  return (state, hasEditor = false) => {
    const key = state && hasEditor ? state + ':editor' : state;
    if (previous === key) return pending;
    previous = key;
    const update = pending
      .then(async () => {
        if (!registered) {
          await Promise.all(
            names.map((name) => commands.executeCommand('registerWindowTitleVariable', name, name)),
          );
          registered = true;
        }
        // An icon before an empty editor would keep VS Code's separator visible.
        const [icon, label] = titles[state] || ['', ''];
        const values = [icon, label, hasEditor ? icon : '', hasEditor ? '' : icon];
        await Promise.all(
          names.map((name, index) => commands.executeCommand('setContext', name, values[index])),
        );
      })
      .catch((error) => {
        // Allow the next refresh to retry unless a newer title is already queued.
        if (pending === update) previous = undefined;
        report(error);
      });
    pending = update;
    return pending;
  };
}

module.exports = { StatusPresenter, createTitlePublisher };
