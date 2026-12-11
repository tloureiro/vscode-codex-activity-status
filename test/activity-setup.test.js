'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

for (const initiallyEnabled of [true, false]) {
  test(`setup stays local when initially ${initiallyEnabled ? 'enabled' : 'disabled'}`, async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-activity-consent-')));
    const extensionPath = path.resolve(__dirname, '..');
    const home = path.join(root, 'codex-home');
    fs.mkdirSync(home);
    const soundConfig = `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "/usr/bin/afplay /System/Library/Sounds/Sosumi.aiff"\ntimeout = 3\n\n[[hooks.PermissionRequest]]\n[[hooks.PermissionRequest.hooks]]\ntype = "command"\ncommand = "/usr/bin/afplay /System/Library/Sounds/Ping.aiff"\ntimeout = 3\n\n[hooks.state."config.toml:stop:0:0"]\ntrusted_hash = "keep-stop"\n[hooks.state."config.toml:permission_request:0:0"]\ntrusted_hash = "keep-permission"\n`;
    const userConfig = path.join(home, 'config.toml');
    fs.writeFileSync(userConfig, soundConfig);
    const commands = new Map();
    const memory = new Map();
    const prompts = [];
    const errors = [];
    const executed = [];
    const disposable = { dispose() {} };
    let choice;
    let configuredEnabled = initiallyEnabled;
    let configurationChanged;
    const vscode = {
      version: '1.143.1',
      env: {},
      StatusBarAlignment: { Left: 1 },
      ConfigurationTarget: {},
      workspace: {
        isTrusted: true,
        workspaceFolders: [{ name: 'test', uri: { scheme: 'file', fsPath: root } }],
        getConfiguration: () => ({
          get: (key, fallback) =>
            key === 'nodePath'
              ? process.execPath
              : key === 'enabled'
                ? configuredEnabled
                : fallback,
          inspect: () => ({}),
          update: () => {
            throw new Error('Unexpected preference write');
          },
        }),
        onDidChangeWorkspaceFolders: () => disposable,
        onDidChangeConfiguration: (listener) => {
          configurationChanged = listener;
          return disposable;
        },
      },
      window: {
        state: { focused: true },
        createOutputChannel: () => ({ ...disposable, appendLine() {} }),
        createStatusBarItem: () => ({ ...disposable, show() {} }),
        registerWebviewViewProvider: () => disposable,
        onDidChangeWindowState: () => disposable,
        showWarningMessage: async (...args) => {
          prompts.push(args);
          return choice;
        },
        showInformationMessage: async () => undefined,
        showErrorMessage: async (message) => errors.push(message),
      },
      extensions: { getExtension: () => ({}) },
      commands: {
        registerCommand: (id, action) => {
          commands.set(id, action);
          return disposable;
        },
        executeCommand: async (id) => {
          executed.push(id);
        },
      },
    };
    const context = {
      globalStorageUri: { fsPath: path.join(root, 'storage') },
      extensionPath,
      extension: { packageJSON: { version: '0.4.0' } },
      subscriptions: [],
      workspaceState: {
        get: (key, fallback) => memory.get(key) ?? fallback,
        update: async (key, value) => memory.set(key, value),
      },
      globalState: {
        get: () => undefined,
        update() {
          throw new Error('Unexpected global integration write');
        },
      },
    };
    const file = path.join(extensionPath, 'src/extension.js');
    const localRequire = createRequire(file);
    const sandbox = {
      require: (name) => {
        if (name === 'vscode') return vscode;
        return localRequire(name);
      },
      module: { exports: {} },
      process,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    let api = await sandbox.module.exports.activate(context);
    let runtime;
    t.after(async () => {
      await sandbox.module.exports.deactivate();
      if (runtime) fs.rmSync(runtime, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });
    assert.equal(api.setupStatus().code, 'setup');
    assert.equal(api.beacon().command, 'codexActivity.setup');
    await commands.get('codexActivity.setup')();
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0][1].modal, true);
    assert.equal(fs.existsSync(path.join(root, '.codex')), false);
    assert.equal(fs.existsSync(path.join(root, '.vscode')), false);
    assert.equal(memory.has('activityEnabled'), false);
    choice = 'Set Up Project';
    await commands.get('codexActivity.setup')();
    assert.deepEqual(errors, []);
    assert.equal(api.setupStatus().code, 'installed');
    assert.equal(api.setupStatus().manifest.maintainHelper, true);
    assert.equal(memory.get('activityEnabled'), initiallyEnabled ? undefined : true);
    assert.equal(fs.readFileSync(userConfig, 'utf8'), soundConfig);
    runtime = api.setupStatus().manifest.root;
    assert.equal(fs.existsSync(path.join(root, '.codex/hooks.json')), true);
    assert.equal(fs.existsSync(path.join(root, '.vscode')), false);
    assert.equal(executed.includes('codexActivity.panel.focus'), false);
    assert.notEqual(api.presentation().title, 'Monitoring off');
    assert.equal(configuredEnabled, initiallyEnabled, 'Setup never changes configuration');
    const helper = path.join(root, '.codex/codex-activity/observer.js');
    const helperBytes = fs.readFileSync(helper);
    await sandbox.module.exports.deactivate();
    fs.unlinkSync(helper);
    api = await sandbox.module.exports.activate(context);
    assert.notEqual(api.presentation().title, 'Monitoring off', 'Local enablement survives reload');
    assert.deepEqual(fs.readFileSync(helper), helperBytes);
    assert.equal(prompts.length, 2, 'Reload and helper recovery never show a consent dialog');
    assert.equal(fs.existsSync(path.join(root, '.vscode')), false);
    configuredEnabled = false;
    await configurationChanged({
      affectsConfiguration: (section) =>
        section === 'codexActivity' || section === 'codexActivity.enabled',
    });
    assert.equal(
      api.presentation().title,
      'Monitoring off',
      'A later explicit setting takes effect',
    );
    assert.equal(memory.get('activityEnabled'), undefined);
    fs.unlinkSync(helper);
    await configurationChanged({ affectsConfiguration: (section) => section === 'codexActivity' });
    assert.equal(fs.existsSync(helper), false);
    configuredEnabled = true;
    await configurationChanged({ affectsConfiguration: (section) => section === 'codexActivity' });
    assert.deepEqual(fs.readFileSync(helper), helperBytes);
    choice = 'Remove Project Hooks';
    await commands.get('codexActivity.removeProjectHooks')();
    assert.equal(fs.existsSync(path.join(root, '.codex/hooks.json')), false);
    await configurationChanged({ affectsConfiguration: (section) => section === 'codexActivity' });
    assert.equal(api.setupStatus().code, 'setup');
    assert.equal(fs.existsSync(helper), false);
    assert.equal(fs.readFileSync(userConfig, 'utf8'), soundConfig);
    assert.deepEqual(errors, []);
  });
}
