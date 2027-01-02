'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
async function run() {
  const root = process.env.CODEX_ACTIVITY_TEST_ROOT;
  const url = process.env.CODEX_ACTIVITY_TEST_URL;
  const role = process.env.CODEX_ACTIVITY_TEST_ROLE;
  const result = { vscode: vscode.version, role, states: [] };
  const extension = vscode.extensions.getExtension('tloureiro.codex-activity-status');
  const api = await extension.activate();
  // Switch Window and --status both read BrowserWindow.getTitle().
  async function checkTitle(icon, label, first = 'project') {
    const response = await fetch(url + '/title');
    const title = await response.text();
    assert.ok(response.ok, title);
    assert.ok(title.includes(icon + ' ' + first) && title.includes(label), title);
    (result.titles ??= []).push(title.trim());
  }
  async function until(check, label) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Timed out: ' + label + '; summary=' + JSON.stringify(api.summary()));
  }
  async function prompt(comment) {
    await vscode.commands.executeCommand('chatgpt.implementTodo', {
      line: 0,
      fileName: path.join(root, 'project/example.txt'),
      cwd: path.join(root, 'project'),
      comment,
    });
  }
  const mark = (name) => fs.writeFileSync(path.join(root, name), '');
  const marked = (name) => fs.existsSync(path.join(root, name));
  try {
    assert.equal(api.setupStatus().code, 'installed');
    assert.equal(
      vscode.workspace.getConfiguration('window').get('title'),
      extension.packageJSON.contributes.configurationDefaults['window.title'],
    );
    assert.ok((await vscode.commands.getCommands()).includes('registerWindowTitleVariable'));
    assert.equal(api.panelVisible(), false, 'Large panel stays closed by default');
    const codex = path.join(root, 'project/.codex');
    const helper = path.join(codex, 'codex-activity/observer.js');
    const registration = fs.readFileSync(path.join(codex, 'hooks.json'));
    const installation = fs.readFileSync(path.join(codex, 'codex-activity/installation.json'));
    const helperBytes = fs.readFileSync(helper);
    assert.deepEqual(
      helperBytes,
      fs.readFileSync(path.join(extension.extensionPath, 'src/activity-helper.js')),
    );
    assert.equal(api.setupStatus().manifest.helperRelease, extension.packageJSON.version);
    result.helperUpgradedOnStartup = true;
    if (role === 'observer') {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.deepEqual(api.summary(), {
        state: 'idle',
        unread: 0,
        conversations: 0,
        connected: false,
      });
      result.olderEventsIgnored = true;
      mark('observer-ready');
      await until(() => api.summary().state === 'working', 'working in the second window');
      result.states.push('working');
      mark('observer-working');
      await until(() => api.summary().state === 'finished', 'completion in the second window');
      result.states.push('finished');
      await vscode.commands.executeCommand('codexActivity.acknowledge');
      assert.equal(api.summary().unread, 0);
      mark('observer-acknowledged');
      result.passed = true;
      return;
    }
    await vscode.extensions.getExtension('openai.chatgpt').activate();
    await vscode.commands.executeCommand('chatgpt.openSidebar');
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await prompt('HOOK_ACTIVITY_WORKING: Reply OK without using tools.');
    await until(
      () => api.summary().state === 'working' && api.beacon().color === '#2864e8',
      'blue working status-bar item',
    );
    assert.equal(api.presentation().color, '#2864e8');
    assert.equal(api.beacon().color, '#2864e8');
    assert.match(api.beacon().text, /^█{24} Codex: working$/);
    assert.equal(api.panelVisible(), false);
    result.states.push('working');
    const eventRoot = api.setupStatus().manifest.root;
    await until(
      () =>
        fs
          .readdirSync(eventRoot)
          .filter((file) => file.startsWith('event-') && file.endsWith('.json'))
          .some(
            (file) =>
              JSON.parse(fs.readFileSync(path.join(eventRoot, file))).event === 'PreModelRequest',
          ),
      'model-request lifecycle hook',
    );
    result.modelRequestHook = true;
    await checkTitle('🔵', ' - working');
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'project/example.txt')));
    await checkTitle('🔵', ' - working', 'example.txt');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await fetch(url + '/control/normal');
    await until(
      () => api.summary().state === 'finished' && api.beacon().color === '#8453d6',
      'purple confirmed completion in the status bar',
    );
    assert.equal(api.presentation().color, '#8453d6');
    assert.equal(api.beacon().color, '#8453d6');
    assert.equal(api.beacon().command, 'codexActivity.acknowledge');
    result.states.push('finished');
    await until(() => fs.existsSync(path.join(root, 'global-Stop')), 'global completion hook');
    result.globalCompletionHook = true;
    await checkTitle('🟣', ' - Finished');
    await vscode.commands.executeCommand('codexActivity.acknowledge');
    assert.equal(api.summary().unread, 0);
    mark('first-acknowledged');
    await until(() => marked('observer-ready'), 'second VS Code window ready');
    fs.unlinkSync(helper);
    await until(
      () => fs.existsSync(helper) && api.setupStatus().code === 'installed',
      'background recovery with two observers',
    );
    assert.deepEqual(fs.readFileSync(helper), helperBytes);
    assert.deepEqual(fs.readdirSync(path.dirname(helper)).sort(), [
      'installation.json',
      'observer.js',
    ]);
    result.concurrentHelperRecovery = true;
    await fetch(url + '/control/hold');
    await prompt('HOOK_ACTIVITY_SHARED: Reply OK without using tools.');
    await until(() => api.summary().state === 'working', 'working in the first window');
    await until(() => marked('observer-working'), 'working delivered to both windows');
    await fetch(url + '/control/normal');
    await until(() => api.summary().state === 'finished', 'completion in the first window');
    await until(() => marked('observer-acknowledged'), 'second window acknowledged');
    assert.equal(
      api.summary().unread,
      1,
      'Second window acknowledgement is scoped to its own workspace storage',
    );
    await vscode.commands.executeCommand('codexActivity.acknowledge');
    result.sharedProject = true;
    await fetch(url + '/control/failure');
    await prompt('HOOK_ACTIVITY_FAILURE: Reply OK without tools.');
    await until(() => api.summary().state === 'failed', 'separate failed outcome');
    result.states.push('failed');
    await vscode.commands.executeCommand('codexActivity.acknowledge');
    await fetch(url + '/control/normal');
    const preferences = vscode.workspace.getConfiguration('codexActivity');
    await preferences.update('enabled', false, vscode.ConfigurationTarget.Global);
    await until(() => api.presentation().title === 'Monitoring off', 'monitoring disabled');
    fs.unlinkSync(helper);
    try {
      await until(
        () => api.setupStatus().code === 'update',
        'missing helper detected in the background',
      );
      fs.unlinkSync(path.join(root, 'global-Stop'));
      await prompt('HOOK_ACTIVITY_HELPER_ABSENT: Reply OK without tools.');
      await until(
        () => fs.existsSync(path.join(root, 'global-Stop')),
        'global completion hook with missing activity helper',
      );
      result.globalCompletionWithoutHelper = true;
      assert.equal(
        fs.existsSync(helper),
        false,
        'Disabled monitoring leaves the missing helper alone',
      );
    } finally {
      await preferences.update('enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    await until(
      () => api.setupStatus().code === 'installed',
      'receiver recovered in the background',
    );
    assert.deepEqual(fs.readFileSync(helper), helperBytes);
    assert.deepEqual(fs.readFileSync(path.join(codex, 'hooks.json')), registration);
    assert.deepEqual(
      fs.readFileSync(path.join(codex, 'codex-activity/installation.json')),
      installation,
    );
    result.resumedOnEnable = true;
    await prompt('HOOK_ACTIVITY_RECOVERED: Reply OK without tools.');
    await until(() => api.summary().state === 'finished', 'recovered helper');
    result.states.push('recovered');
    await vscode.commands.executeCommand('codexActivity.acknowledge');
    await fetch(url + '/control/approval');
    await prompt('HOOK_ACTIVITY_APPROVAL: perform the synthetic fixture action.');
    await until(
      () => fs.existsSync(path.join(root, 'global-PermissionRequest')),
      'global permission hook',
    );
    result.globalPermissionHook = true;
    await until(
      () => api.summary().state === 'working' && api.beacon().color === '#2864e8',
      'approval request leaves the active turn blue',
    );
    await checkTitle('🔵', ' - working');
    assert.equal(api.presentation().color, '#2864e8');
    assert.equal(api.beacon().color, '#2864e8');
    assert.equal(api.panelVisible(), false, 'Activity never opens the detail panel');
    await vscode.commands.executeCommand('codexActivity.show');
    await until(() => api.panelVisible(), 'optional detail panel opens on request');
    result.states.push('working during approval');
    result.passed = true;
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    fs.writeFileSync(path.join(root, `result-${role}.json`), JSON.stringify(result, null, 2));
  }
}
module.exports = { run };
