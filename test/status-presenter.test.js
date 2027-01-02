'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StatusPresenter } = require('../src/status-presenter');

test('activity beacon uses only its own text and foreground with accessible labels and state-specific actions', () => {
  const item = {};
  Object.defineProperty(item, 'backgroundColor', {
    set() {
      throw new Error('Background must never change');
    },
  });
  const presenter = new StatusPresenter(item);
  const model = {
    enabled: true,
    project: '/project',
    projectName: 'Project',
    health: { code: 'installed' },
    summary: { connected: true, unread: 0, state: 'working' },
  };
  for (const [state, color] of [
    ['working', '#2864e8'],
    ['finished', '#8453d6'],
    ['failed', '#a13e4b'],
  ]) {
    model.summary.state = state;
    model.summary.unread = state === 'finished' || state === 'failed' ? 1 : 0;
    presenter.update(model);
    assert.equal(item.text.startsWith('█'.repeat(24) + ' Codex:'), true);
    assert.equal(item.color, color);
    assert.equal(
      item.command,
      model.summary.unread ? 'codexActivity.acknowledge' : 'chatgpt.openSidebar',
    );
    assert.doesNotMatch(item.accessibilityInformation.label, /█/);
    assert.notEqual(item.command, 'codexActivity.show');
  }
  model.enabled = false;
  presenter.update(model);
  assert.equal(item.color, undefined);
  assert.doesNotMatch(item.text, /█/);
  model.enabled = true;
  model.health.code = 'update';
  presenter.update(model);
  assert.doesNotMatch(item.text, /█/);
  assert.equal(item.command, 'codexActivity.setup');
});

test('beacon width is bounded and idle or stale signals remain compact', () => {
  const item = {};
  const presenter = new StatusPresenter(item);
  const model = {
    enabled: true,
    project: '/project',
    health: { code: 'installed' },
    summary: { connected: true, unread: 0, state: 'working' },
  };
  presenter.update(model, 1000);
  assert.equal(item.text.match(/^█+/)[0].length, 48);
  presenter.update(model, 2);
  assert.equal(item.text.match(/^█+/)[0].length, 8);
  for (const state of ['idle', 'unknown', 'checking', 'interrupted']) {
    model.summary.state = state;
    presenter.update(model);
    assert.doesNotMatch(item.text, /█/);
    assert.equal(item.color, undefined);
  }
});

test('restored outcomes remain acknowledgeable without presenting a current completion', () => {
  const item = {};
  const presenter = new StatusPresenter(item);
  const model = {
    enabled: true,
    project: '/project',
    health: { code: 'installed' },
    summary: { connected: false, unread: 1, state: 'idle' },
  };
  presenter.update(model);
  assert.equal(item.text, '$(pulse) Codex: unread outcomes');
  assert.equal(item.color, undefined);
  assert.equal(item.command, 'codexActivity.acknowledge');

  model.summary = { connected: true, unread: 1, state: 'unknown' };
  presenter.update(model);
  assert.equal(item.text, '$(pulse) Codex: activity unknown');
  assert.equal(item.command, 'chatgpt.openSidebar');
  assert.match(item.tooltip, /Unread outcomes: 1/);
});

test('window title follows the beacon automatically and clears when inactive', async () => {
  const { createTitlePublisher } = require('../src/status-presenter');
  const calls = [];
  const publish = createTitlePublisher(
    { executeCommand: (...args) => calls.push(args) },
    assert.fail,
  );
  const template = require('../package.json').contributes.configurationDefaults['window.title'];
  assert.ok(template.startsWith('${codexEditorIcon}${activeEditorShort}'));
  assert.ok(template.includes('${codexWorkspaceIcon}${windowIdLabel}'));
  assert.ok(!template.includes('${rootName}'));
  assert.ok(template.endsWith('${profileName}${separator}${codexActivityStatus}'));
  assert.equal(
    require('../package.json').contributes.configurationDefaults['window.titleSeparator'],
    ' - ',
  );
  const presenter = new StatusPresenter({}, publish);
  const model = {
    enabled: true,
    health: { code: 'installed' },
    project: '/project',
    summary: { connected: true, state: 'working', unread: 0 },
  };
  presenter.update(model);
  await publish('working');
  assert.deepEqual(calls.splice(0), [
    ['registerWindowTitleVariable', 'codexActivityIcon', 'codexActivityIcon'],
    ['registerWindowTitleVariable', 'codexActivityStatus', 'codexActivityStatus'],
    ['registerWindowTitleVariable', 'codexEditorIcon', 'codexEditorIcon'],
    ['registerWindowTitleVariable', 'codexWorkspaceIcon', 'codexWorkspaceIcon'],
    ['setContext', 'codexActivityIcon', '🔵 '],
    ['setContext', 'codexActivityStatus', 'working'],
    ['setContext', 'codexEditorIcon', ''],
    ['setContext', 'codexWorkspaceIcon', '🔵 '],
  ]);
  await publish('working', true);
  assert.deepEqual(calls.splice(0).slice(-2), [
    ['setContext', 'codexEditorIcon', '🔵 '],
    ['setContext', 'codexWorkspaceIcon', ''],
  ]);
  for (const [state, icon, label] of [
    ['finished', '🟣 ', 'Finished'],
    [null, '', ''],
    ['failed', '🔴 ', 'Failed'],
    ['idle', '', ''],
  ]) {
    model.summary.state = state || 'checking';
    presenter.update(model);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.splice(0), [
      ['setContext', 'codexActivityIcon', icon],
      ['setContext', 'codexActivityStatus', label],
      ['setContext', 'codexEditorIcon', ''],
      ['setContext', 'codexWorkspaceIcon', icon],
    ]);
  }
});

test('unavailable title command leaves the status bar operational', async () => {
  const { createTitlePublisher } = require('../src/status-presenter');
  const errors = [];
  const publish = createTitlePublisher(
    {
      executeCommand: async () => {
        throw new Error('unsupported');
      },
    },
    (error) => errors.push(error.message),
  );
  await publish('working');
  assert.deepEqual(errors, ['unsupported']);
});

test('a failed title clear is retried on the next idle refresh', async () => {
  const { createTitlePublisher } = require('../src/status-presenter');
  let label;
  let fail = true;
  const errors = [];
  const publish = createTitlePublisher(
    {
      async executeCommand(command, name, value) {
        if (command !== 'setContext' || name !== 'codexActivityStatus') return;
        if (fail && value === '') {
          fail = false;
          throw new Error('temporary failure');
        }
        label = value;
      },
    },
    (error) => errors.push(error.message),
  );
  await publish('working');
  await publish(null);
  assert.equal(label, 'working');
  await publish(null);
  assert.equal(label, '');
  assert.deepEqual(errors, ['temporary failure']);
});
