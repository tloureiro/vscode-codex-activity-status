'use strict';
const crypto = require('node:crypto');
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const PRESENTATION = {
  working: {
    title: 'Working',
    detail: 'Activity observed in this project',
    color: '#2864e8',
    ink: '#ffffff',
    symbol: '◌',
  },
  attention: {
    title: 'Attention requested',
    detail: 'Check the latest request in Codex',
    color: '#edb537',
    ink: '#27200f',
    symbol: '!',
  },
  finished: {
    title: 'Finished',
    detail: 'Ready for your review',
    color: '#8453d6',
    ink: '#ffffff',
    symbol: '✓',
  },
  interrupted: {
    title: 'Interrupted',
    detail: 'The turn ended before completion',
    color: '#454553',
    ink: '#ffffff',
    symbol: '■',
  },
  checking: {
    title: 'Checking outcome',
    detail: 'Waiting for the final session record',
    color: '#454553',
    ink: '#ffffff',
    symbol: '…',
  },
  failed: {
    title: 'Failed',
    detail: 'Check the error in Codex',
    color: '#a13e4b',
    ink: '#ffffff',
    symbol: '!',
  },
  unknown: {
    title: 'Activity unknown',
    detail: 'No recent signal · check Codex',
    color: '#454553',
    ink: '#ffffff',
    symbol: '?',
  },
  idle: {
    title: 'Ready',
    detail: 'No unread completions',
    color: '#303039',
    ink: '#e5e5ef',
    symbol: '○',
  },
};
const neutral = (title, detail, symbol = '○') => ({
  title,
  detail,
  color: PRESENTATION.idle.color,
  ink: PRESENTATION.idle.ink,
  symbol,
});

function presentation(model) {
  if (!model.enabled)
    return neutral('Monitoring off', 'Enable activity monitoring to receive project signals');
  if (!model.project)
    return neutral('Open a local project', 'Activity is available in local macOS workspaces');
  const { code, detail } = model.health;
  if (code === 'error' || code === 'conflict') return neutral('Setup needs attention', detail, '!');
  if (code === 'setup' || code === 'update')
    return neutral(code === 'update' ? 'Update project hooks' : 'Set up project', detail);
  if (model.summary.state === 'idle' && model.summary.unread)
    return neutral('Unread outcomes', 'Earlier activity has outcomes to review and acknowledge');
  if (!model.summary.connected && !model.summary.unread)
    return neutral(
      'Waiting for activity',
      'Waiting for this workspace to receive a hook signal. If you just set up, review the hooks in Codex settings → Hooks and start a new chat.',
    );
  return PRESENTATION[model.summary.state] || PRESENTATION.unknown;
}

function html(model) {
  const { title, detail, color, ink, symbol } = presentation(model);
  const nonce = crypto.randomBytes(18).toString('base64');
  const attention = model.summary.state === 'attention';
  const needsSetup = model.project && ['setup', 'update'].includes(model.health.code);
  const scope = model.sessionId
    ? 'Thread ' + model.sessionId.slice(0, 8)
    : 'All project conversations';
  const actions = [];
  if (needsSetup)
    actions.push([
      'setup',
      model.health.code === 'setup' ? 'Set up project' : 'Update project hooks',
    ]);
  if (model.summary.unread > 0) actions.push(['acknowledge', 'Acknowledge']);
  if (model.project) actions.push(['select', 'Choose scope']);
  if (model.project && !needsSetup) actions.push(['manage', 'Manage hooks']);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
    <style nonce="${nonce}">
      * { box-sizing: border-box; }
      html, body { margin: 0; width: 100%; height: 100%; min-height: 90px; }
      body { font-family: var(--vscode-font-family); background: ${color}; color: ${ink}; }
      main {
        height: 100%; min-height: 90px; display: flex; align-items: center;
        gap: 20px; padding: 16px 28px; overflow: hidden;
      }
      .symbol {
        font-size: 36px; font-weight: 600; width: 48px; min-width: 48px; height: 48px;
        display: grid; place-items: center; border: 3px solid currentColor;
        border-radius: ${attention ? '10px' : '50%'}; line-height: 1;
      }
      h1 { font-size: clamp(18px, 3vw, 27px); letter-spacing: -.5px; font-weight: 650; margin: 0 0 5px; }
      .detail { font-size: 12px; opacity: .9; line-height: 1.4; max-width: 65ch; }
      .right { margin-left: auto; text-align: right; min-width: 100px; }
      .project {
        max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-size: 12px; font-weight: 600;
      }
      .scope { font-size: 10px; opacity: .8; margin-top: 5px; }
      .actions { display: flex; gap: 7px; flex-wrap: wrap; justify-content: flex-end; margin-top: 10px; }
      button {
        cursor: pointer; background: transparent; color: inherit; border: 1px solid currentColor;
        border-radius: 5px; padding: 5px 9px; font-family: inherit; font-size: 11px;
      }
      button:hover { background: #ffffff20; }
      button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
      @media (max-width: 500px) {
        main { gap: 12px; padding: 12px; }
        .symbol { min-width: 35px; width: 35px; height: 35px; font-size: 25px; }
        .right { min-width: 65px; }
        .scope { display: none; }
        .detail { font-size: 11px; }
      }
    </style>
  </head>
  <body>
    <main role="status" aria-live="polite">
      <div class="symbol" aria-hidden="true">${symbol}</div>
      <div>
        <h1>${escape(title)}</h1>
        <div class="detail">${escape(detail)}</div>
      </div>
      <div class="right">
        <div class="project">${escape(model.projectName || 'Codex Activity')}</div>
        <div class="scope">${escape(scope)}</div>
        <div class="actions">
          ${actions.map(([action, label]) => `<button data-action="${action}">${label}</button>`).join('\n          ')}
        </div>
      </div>
    </main>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
      for (const button of document.querySelectorAll('[data-action]')) {
        button.addEventListener('click', () => api.postMessage({ action: button.dataset.action }));
      }
    </script>
  </body>
</html>`;
}
class ActivityView {
  constructor(getModel, actions) {
    this.getModel = getModel;
    this.actions = new Map(Object.entries(actions));
  }
  resolveWebviewView(view) {
    this.dispose();
    this.view = view;
    this.signature = null;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    this.listeners = [
      view.webview.onDidReceiveMessage((message) => {
        if (this.view === view) this.actions.get(message?.action)?.();
      }),
      view.onDidChangeVisibility(() => this.update()),
      view.onDidDispose(() => {
        if (this.view === view) this.dispose();
      }),
    ];
    this.update();
  }
  update(model) {
    if (!this.view?.visible) return;
    model ??= this.getModel();
    const signature = JSON.stringify(model);
    if (signature !== this.signature) {
      this.view.webview.html = html(model);
      this.signature = signature;
    }
  }
  dispose() {
    this.view = null;
    for (const listener of this.listeners || []) listener.dispose();
    this.listeners = [];
  }
}
module.exports = { ActivityView, presentation, html };
