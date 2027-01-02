'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { ActivityEvents } = require('../src/activity-events');
const { globalHookStatus } = require('../src/global-hooks');
const { createProjectSpool } = require('../src/project-hooks');

const expectedEvents = [
  'SessionStart',
  'UserPromptSubmit',
  'PreModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Stop',
  'Interrupt',
];

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-global-test-')));
  const home = path.join(root, "Codex user's home");
  fs.mkdirSync(home);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hooksFile = path.join(home, 'hooks.json');
  const run = () =>
    spawnSync(path.join(__dirname, '..', 'install-global-hooks.sh'), {
      cwd: root,
      env: {
        ...process.env,
        CODEX_HOME: home,
        PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      },
      encoding: 'utf8',
    });
  const read = () => JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  const write = (config) => fs.writeFileSync(hooksFile, JSON.stringify(config, null, 2) + '\n');
  return { root, home, hooksFile, run, read, write };
}

test('global installer appends eight reviewed definitions while preserving existing hook groups and config', (t) => {
  const { home, hooksFile, run, read, write } = fixture(t);
  const previous = {
    description: 'Personal hooks',
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'play-sound' }] }] },
  };
  const userConfig = path.join(home, 'config.toml');
  write(previous);
  fs.writeFileSync(userConfig, '# my Codex configuration\n');
  fs.chmodSync(hooksFile, 0o640);
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const config = read();
  assert.equal(config.description, previous.description);
  assert.deepEqual(config.hooks.Stop[0], previous.hooks.Stop[0]);
  assert.deepEqual(Object.keys(config.hooks).sort(), expectedEvents.sort());
  for (const groups of Object.values(config.hooks)) {
    const global = groups.at(-1).hooks[0];
    assert.match(global.statusMessage, /^Codex Activity \(global\) — /);
    assert.equal(global.async, true);
    assert.equal(global.timeout, 1);
  }
  assert.equal(fs.statSync(hooksFile).mode & 0o777, 0o640);
  assert.equal(fs.readFileSync(userConfig, 'utf8'), '# my Codex configuration\n');
  const before = fs.readFileSync(hooksFile, 'utf8');
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already installed/);
  assert.equal(fs.readFileSync(hooksFile, 'utf8'), before);
  assert.equal(globalHookStatus(home).codexHome, home);

  config.hooks.Stop.at(-1).hooks[0].timeout = 2;
  write(config);
  const edited = run();
  assert.equal(edited.status, 1);
  assert.match(edited.stderr, /Stop hook has been edited/);
  assert.deepEqual(read(), config);
  assert.equal(globalHookStatus(home), null);
});

test('global hooks reach both windows on the exact session folder and skip its parent', async (t) => {
  const { root, home, run, read } = fixture(t);
  const installed = run();
  assert.equal(installed.status, 0, installed.stderr);
  const global = globalHookStatus(home);
  t.after(() => fs.rmSync(global.parent, { recursive: true, force: true }));

  const first = path.join(root, 'one');
  const nested = path.join(first, 'nested');
  const second = path.join(root, 'two');
  const closed = path.join(root, 'closed');
  for (const folder of [nested, second, closed]) fs.mkdirSync(folder, { recursive: true });
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions);
  const transcript = path.join(sessions, 'session.jsonl');
  const other = path.join(sessions, 'other.jsonl');
  const record = (type, payload) =>
    JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
  fs.writeFileSync(
    transcript,
    record('session_meta', { id: 'session-one', cwd: nested, source: 'vscode' }),
  );
  fs.writeFileSync(
    other,
    record('session_meta', { id: 'session-two', cwd: second, source: 'vscode' }),
  );

  const receivers = [];
  t.after(() => receivers.forEach(({ receiver }) => receiver.dispose()));
  const receive = (project) => {
    const events = [];
    const outcomes = [];
    const root = createProjectSpool(global.parent, project);
    const receiver = new ActivityEvents(
      { project, root },
      (event) => events.push(event.sessionId),
      (session) => outcomes.push(session),
      { codexHome: global.codexHome },
    ).start();
    receivers.push({ receiver, events, outcomes });
  };
  [nested, nested, second, first, closed].forEach(receive);
  receivers.at(-1).receiver.dispose();

  const command = read().hooks.UserPromptSubmit[0].hooks[0].command;
  function hook(cwd, session, transcriptPath) {
    const result = spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd,
        session_id: session,
        turn_id: 'turn',
        transcript_path: transcriptPath,
        prompt: 'private fixture prompt',
      }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  }
  hook(nested, 'session-one', transcript);
  hook(second, 'session-two', other);
  hook(closed, 'session-closed');
  fs.appendFileSync(transcript, record('event_msg', { type: 'task_complete', turn_id: 'turn' }));
  const cutoff = Date.now() + 3000;
  while (
    receivers.slice(0, 3).some(({ events }) => !events.length) ||
    receivers.slice(0, 2).some(({ outcomes }) => !outcomes.length) ||
    !receivers[3].receiver.seen.size
  ) {
    if (Date.now() >= cutoff) assert.fail('Timed out waiting for global activity.');
    await delay(25);
  }
  assert.deepEqual(
    receivers.map(({ events }) => events),
    [['session-one'], ['session-one'], ['session-two'], [], []],
  );
  assert.deepEqual(
    receivers.map(({ outcomes }) => outcomes),
    [['session-one'], ['session-one'], [], [], []],
  );
  assert.deepEqual(fs.readdirSync(receivers.at(-1).receiver.root), []);
  const spool = receivers[0].receiver.root;
  const event = fs.readdirSync(spool).find((name) => name.startsWith('event-'));
  assert.doesNotMatch(fs.readFileSync(path.join(spool, event), 'utf8'), /private fixture prompt/);
});
