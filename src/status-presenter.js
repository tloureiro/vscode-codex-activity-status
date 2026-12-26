'use strict';
const { presentation } = require('./activity-view');

class StatusPresenter {
  constructor(item) {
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

module.exports = { StatusPresenter };
