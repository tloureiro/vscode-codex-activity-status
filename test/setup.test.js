'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { LegacyCleanup } = require('../src/legacy-cleanup');
const { ProjectHooks } = require('../src/project-hooks');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'activity-setup-')));
  const home = path.join(root, 'codex-home');
  const workspace = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const memory = new Map();
  const values = new Map();
  const prompts = [];
  let choice;
  let onReview = () => {};
  let available = true;
  const context = {
    globalStorageUri: { fsPath: path.join(root, 'storage') },
    globalState: {
      get: (key) => memory.get(key),
      update: async (key, value) => memory.set(key, value),
    },
    workspaceState: { update: async (key, value) => memory.set(key, value) },
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    extensions: { getExtension: () => ({}) },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({
        inspect: (key) => ({ globalValue: values.get(key) }),
        update: async (key, value) => values.set(key, value),
      }),
    },
    window: {
      showWarningMessage: async (...args) => {
        prompts.push(args);
        await onReview();
        return choice;
      },
      showInformationMessage: async () => {},
    },
  };
  class LocalCleanup extends LegacyCleanup {
    constructor(v, c) {
      super(v, c, { codexHome: home });
    }
  }
  const file = path.resolve(__dirname, '../src/setup.js');
  const localRequire = createRequire(file);
  const sandbox = {
    module: { exports: {} },
    require: (id) =>
      id === './legacy-cleanup' ? { LegacyCleanup: LocalCleanup } : localRequire(id),
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  const hooks = new ProjectHooks(workspace, path.resolve(__dirname, '..'), { tmp: root });
  const setup = new sandbox.module.exports.Setup(vscode, context, {
    refresh() {},
    contains: () => available,
    chooseProject: async () => available && { name: 'test', hooks },
    settings: () => ({ nodePath: process.execPath }),
    disposed: () => false,
    openHooks: async () => {},
    clear: async () => {},
  });
  const integration = new LocalCleanup(vscode, context);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    setup,
    hooks,
    integration,
    memory,
    values,
    prompts,
    vscode,
    choose: (value) => {
      choice = value;
    },
    review: (fn) => {
      onReview = fn;
    },
    noWorkspace: () => {
      available = false;
    },
    legacy: () => {
      fs.writeFileSync(
        integration.config,
        '# BEGIN codex-completion notifier\nnotify = ["old"]\n# END codex-completion notifier\nmodel = "fixture"\n',
      );
      fs.mkdirSync(integration.directory);
      fs.writeFileSync(integration.launcher, 'old helper');
    },
  };
}

test('fresh setup is project-only even with malformed legacy configuration', async (t) => {
  const f = fixture(t);
  f.legacy();
  fs.writeFileSync(f.integration.hooksJson, '{broken');
  const before = fs.readFileSync(f.integration.config);
  f.choose('Set Up Project');
  await f.setup.run();
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0][0], /Set up Codex Activity/);
  assert.doesNotMatch(f.prompts[0][1].detail, /repair|legacy/i);
  assert.equal(f.hooks.status().code, 'installed');
  assert.deepEqual(fs.readFileSync(f.integration.config), before);
  assert.equal(fs.readFileSync(f.integration.hooksJson, 'utf8'), '{broken');
  assert.equal(fs.existsSync(f.integration.launcher), true);
  assert.equal(f.memory.get('activityEnabled'), true);
});

test('cancelling first-time setup changes neither project nor legacy files', async (t) => {
  const f = fixture(t);
  f.legacy();
  await f.setup.run();
  assert.equal(f.integration.plan().needed, true);
  assert.equal(fs.existsSync(f.hooks.codex), false);
  assert.equal(f.memory.size, 0);
});

test('legacy cleanup is explicitly confirmed and works without a workspace', async (t) => {
  const f = fixture(t);
  f.legacy();
  f.noWorkspace();
  await f.setup.run('legacy');
  assert.equal(f.integration.plan().needed, true);
  f.choose('Clean Up Legacy Integration');
  await f.setup.run('legacy');
  assert.equal(f.integration.plan().needed, false);
  assert.equal(fs.existsSync(f.hooks.codex), false);
});

test('changed project files abort setup and preserve the new file', async (t) => {
  const f = fixture(t);
  f.legacy();
  f.choose('Set Up Project');
  f.review(() => {
    fs.mkdirSync(f.hooks.codex);
    fs.writeFileSync(f.hooks.hooksFile, 'user edit');
  });
  await assert.rejects(f.setup.run(), /changed during confirmation/);
  assert.equal(f.integration.plan().needed, true);
  assert.equal(fs.readFileSync(f.hooks.hooksFile, 'utf8'), 'user edit');
});

test('lost workspace trust or removed workspace folder cancels project setup', async (t) => {
  const f = fixture(t);
  f.choose('Set Up Project');
  f.review(() => {
    f.vscode.workspace.isTrusted = false;
  });
  await assert.rejects(f.setup.run(), /trust changed/);
  assert.equal(fs.existsSync(f.hooks.codex), false);
});

test('removal does not accept a fresh plan after the original approval', async (t) => {
  const f = fixture(t);
  f.legacy();
  f.hooks.install(f.hooks.plan(process.execPath));
  f.choose('Remove Project Hooks');
  f.review(() => f.hooks.install(f.hooks.plan(process.execPath)));
  await assert.rejects(f.setup.run('remove'), /changed during confirmation/);
  assert.equal(fs.existsSync(f.hooks.hooksFile), true);
  f.review(() => {});
  await f.setup.run('remove');
  assert.equal(fs.existsSync(f.hooks.hooksFile), false);
  assert.equal(f.integration.plan().needed, true);
  assert.equal(fs.existsSync(f.hooks.ignoreFile), false);
});
