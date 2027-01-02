'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { ProjectHooks, runtimeRoot, IGNORE, hash } = require('../src/project-hooks');
const { emit, MAX_INPUT } = require('../src/activity-helper');
const { ActivityState, STALE_MS } = require('../src/activity-state');
const { ActivityEvents } = require('../src/activity-events');
const { html, presentation, ActivityView } = require('../src/activity-view');
function fixture(t, release) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-activity-test-')));
  const project = path.join(root, "project's space");
  const home = path.join(root, 'codex-home');
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  const hooks = new ProjectHooks(project, path.resolve(__dirname, '..'), { tmp: root, release });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project, home, hooks };
}
function input(project, overrides = {}) {
  return {
    hook_event_name: 'UserPromptSubmit',
    cwd: project,
    session_id: 'session',
    turn_id: 'turn',
    ...overrides,
  };
}
function signal(overrides = {}) {
  return {
    sessionId: 'session',
    turnId: 'turn',
    event: 'UserPromptSubmit',
    at: 1000,
    ...overrides,
  };
}
function sessionHeader(id, cwd, source = 'vscode') {
  return JSON.stringify({ type: 'session_meta', payload: { id, cwd, source } }) + '\n';
}
function turnRecord(type, turnId, at = Date.now()) {
  return (
    JSON.stringify({
      type: 'event_msg',
      timestamp: new Date(at).toISOString(),
      payload: { type, turn_id: turnId },
    }) + '\n'
  );
}

test('installation is planned without writes, ignored by default, and removed without touching unrelated files', (t) => {
  const { hooks, project } = fixture(t);
  assert.equal(hooks.status().code, 'setup');
  const plan = hooks.plan(process.execPath);
  assert.equal(fs.existsSync(hooks.codex), false);
  const manifest = hooks.install(plan);
  assert.equal(hooks.status().code, 'installed');
  assert.ok(fs.readFileSync(hooks.ignoreFile, 'utf8').includes(IGNORE));
  const config = JSON.parse(fs.readFileSync(hooks.hooksFile));
  assert.equal(Object.keys(config.hooks).length, 8);
  for (const groups of Object.values(config.hooks)) {
    assert.match(groups[0].hooks[0].statusMessage, /^Codex Activity — .+/);
    assert.equal(groups[0].hooks[0].async, true);
    assert.equal(groups[0].hooks[0].timeout, 1);
  }
  fs.writeFileSync(
    path.join(manifest.root, 'receiver-0000.json'),
    JSON.stringify({ project, expiresAt: Date.now() + 10000 }),
    { mode: 0o600 },
  );
  const run = spawnSync('/bin/sh', ['-c', config.hooks.UserPromptSubmit[0].hooks[0].command], {
    input: JSON.stringify(input(project)),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, '');
  assert.equal(fs.readdirSync(manifest.root).filter((name) => name.startsWith('event-')).length, 1);
  fs.writeFileSync(path.join(hooks.directory, 'personal.txt'), 'keep');
  hooks.remove();
  assert.equal(fs.existsSync(hooks.hooksFile), false);
  assert.equal(fs.readFileSync(path.join(hooks.directory, 'personal.txt'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(hooks.ignoreFile), true);
});

test('an existing installation missing the self-ignore rule offers a consented update', (t) => {
  const { hooks } = fixture(t);
  hooks.install(hooks.plan(process.execPath));
  const legacy = '# Codex Activity (local installation)\n/hooks.json\n/codex-activity/\n';
  const previous = '/personal-cache/\n' + legacy;
  fs.writeFileSync(hooks.ignoreFile, previous);
  const hooksBefore = fs.readFileSync(hooks.hooksFile);
  assert.equal(hooks.status().code, 'installed');
  assert.equal(hooks.status().updateAvailable, true);
  const update = hooks.plan(process.execPath);
  assert.equal(fs.readFileSync(hooks.ignoreFile, 'utf8'), previous, 'Planning writes nothing');
  hooks.install(update);
  const updatedIgnore = fs.readFileSync(hooks.ignoreFile, 'utf8');
  assert.ok(updatedIgnore.startsWith(previous), 'Existing ignore rules are preserved');
  assert.ok(updatedIgnore.split('\n').includes('/.gitignore'));
  assert.equal(updatedIgnore.split('\n').filter((line) => line === '/hooks.json').length, 1);
  assert.deepEqual(fs.readFileSync(hooks.hooksFile), hooksBefore);
  assert.equal(hooks.status().code, 'installed');
  hooks.install(hooks.plan(process.execPath));
  assert.equal(
    fs.readFileSync(hooks.ignoreFile, 'utf8'),
    updatedIgnore,
    'Repeated setup is idempotent',
  );
});

test('unlabelled owned hooks require an explicit update; planning preserves them and updating adds labels', (t) => {
  const { hooks } = fixture(t);
  const plan = hooks.plan(process.execPath);
  const legacy = JSON.parse(plan.hooks);
  for (const groups of Object.values(legacy.hooks)) delete groups[0].hooks[0].statusMessage;
  const original = JSON.stringify(legacy, null, 2) + '\n';
  const manifest = hooks.install({ ...plan, hooks: original });
  const helper = fs.readFileSync(path.join(hooks.directory, 'observer.js'));
  assert.equal(fs.existsSync(hooks.legacyConfig), false);
  assert.equal(hooks.status().code, 'installed');
  assert.equal(hooks.status().updateAvailable, true);
  const update = hooks.plan(process.execPath);
  assert.equal(fs.readFileSync(hooks.hooksFile, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(hooks.codex, 'config.toml')), false);
  const labelled = JSON.parse(update.hooks);
  assert.deepEqual(
    Object.values(labelled.hooks).map((groups) => groups[0].hooks[0].statusMessage),
    [
      'Codex Activity — session started',
      'Codex Activity — prompt submitted',
      'Codex Activity — tool starting',
      'Codex Activity — permission requested',
      'Codex Activity — tool finished',
      'Codex Activity — turn stopped; check completion',
      'Codex Activity — turn interrupted',
      'Codex Activity — model request starting',
    ],
  );
  for (const groups of Object.values(labelled.hooks)) delete groups[0].hooks[0].statusMessage;
  assert.deepEqual(labelled, legacy, 'Only descriptive labels change in the hook definitions');
  hooks.install(update);
  assert.equal(hooks.status().code, 'installed');
  assert.deepEqual(fs.readFileSync(path.join(hooks.directory, 'observer.js')), helper);
  assert.equal(fs.existsSync(hooks.legacyConfig), false);
  assert.equal(hooks.status().manifest.root, manifest.root);
});

test('installer preserves existing hooks, edited helpers, and files changed during confirmation', (t) => {
  const { hooks } = fixture(t);
  fs.mkdirSync(hooks.codex);
  fs.writeFileSync(hooks.hooksFile, '{"hooks":{"Stop":[{"hooks":[{"command":"keep me"}]}]}}');
  const original = fs.readFileSync(hooks.hooksFile, 'utf8');
  assert.throws(() => hooks.plan(process.execPath), /already has/);
  assert.equal(fs.readFileSync(hooks.hooksFile, 'utf8'), original);
  fs.unlinkSync(hooks.hooksFile);
  const plan = hooks.plan(process.execPath);
  fs.writeFileSync(hooks.ignoreFile, 'changed during review\n');
  assert.throws(() => hooks.install(plan), /changed during confirmation/);
  hooks.install(hooks.plan(process.execPath));
  fs.appendFileSync(path.join(hooks.directory, 'observer.js'), '\n// personal edit\n');
  assert.equal(hooks.status().code, 'conflict');
  assert.throws(() => hooks.remove(), /edited or unrecognized/);
  assert.equal(fs.existsSync(hooks.hooksFile), true);
});

test('symlinked project paths and unsafe runtime storage are refused', (t) => {
  const { root, project, hooks } = fixture(t);
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(other, hooks.codex);
  assert.equal(hooks.status().code, 'conflict');
  assert.throws(() => hooks.plan(process.execPath), /ordinary directories/);
  assert.deepEqual(fs.readdirSync(other), []);
  const storage = runtimeRoot(project, root);
  fs.chmodSync(storage, 0o755);
  assert.equal(emit(JSON.stringify(input(project)), { schema: 1, project, root: storage }), false);
  assert.throws(() => runtimeRoot(project, root), /Unsafe/);
});

test('helper keeps only metadata, fails open without a receiver, and rejects oversized or foreign input', (t) => {
  const { hooks, project } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const config = JSON.parse(fs.readFileSync(hooks.manifestFile));
  assert.equal(emit(JSON.stringify(input(project)), config), false);
  fs.writeFileSync(
    path.join(manifest.root, 'receiver-aaaa.json'),
    JSON.stringify({ project, expiresAt: Date.now() + 10000 }),
    { mode: 0o600 },
  );
  assert.equal(
    emit(
      JSON.stringify(
        input(project, {
          prompt: 'PRIVATE PROMPT',
          last_assistant_message: 'PRIVATE RESPONSE',
          tool_input: { command: 'PRIVATE COMMAND' },
        }),
      ),
      config,
    ),
    true,
  );
  const event = fs.readdirSync(manifest.root).find((name) => name.startsWith('event-'));
  const data = fs.readFileSync(path.join(manifest.root, event), 'utf8');
  assert.doesNotMatch(data, /PRIVATE|prompt|tool_input|assistant/);
  assert.equal(fs.statSync(path.join(manifest.root, event)).mode & 0o777, 0o600);
  assert.equal(emit(JSON.stringify(input(path.dirname(project))), config), false);
  assert.equal(emit('x'.repeat(MAX_INPUT + 1), config), false);
  const command = JSON.parse(fs.readFileSync(hooks.hooksFile)).hooks.Stop[0].hooks[0].command;
  fs.unlinkSync(path.join(hooks.directory, 'observer.js'));
  const missing = spawnSync('/bin/sh', ['-c', command], { input: '{}', encoding: 'utf8' });
  assert.equal(missing.status, 0);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, '');
});

test('state confirms outcomes, preserves unread state across reload, ignores late events and expires stale signals', () => {
  const state = new ActivityState();
  state.accept(signal());
  assert.equal(state.summary(1000).state, 'working');
  state.accept(signal({ event: 'PermissionRequest', toolName: 'Bash', at: 1010 }));
  assert.equal(state.summary(1010).state, 'working');
  state.accept(signal({ event: 'Stop', at: 1020 }));
  assert.equal(state.summary(1020).state, 'checking');
  assert.equal(state.summary(1020 + STALE_MS).state, 'unknown');
  state.terminal('session', { type: 'task_complete', turn_id: 'turn' }, 1030);
  state.accept(signal({ event: 'PermissionRequest', at: 2000 }));
  assert.equal(state.summary(2000).state, 'finished');
  assert.equal(state.summary(1030 + STALE_MS).state, 'idle');
  assert.equal(state.summary(1030 + STALE_MS).unread, 1);
  const saved = state.serialize();
  const restored = new ActivityState(saved);
  assert.deepEqual(restored.summary(2000), {
    state: 'idle',
    unread: 1,
    conversations: 1,
    connected: false,
  });
  assert.deepEqual(restored.serialize(), saved);
  restored.accept(signal({ turnId: 'new', at: 2010 }));
  assert.equal(restored.summary(2010).state, 'working');
  assert.equal(restored.summary(2010 + STALE_MS).state, 'unknown');
  restored.terminal('session', { type: 'task_complete', turn_id: 'new' }, 2020);
  assert.equal(restored.summary(2020).state, 'finished');
  assert.equal(restored.summary(2020).unread, 2);
  restored.acknowledge();
  assert.equal(new ActivityState(restored.serialize()).summary(2020).unread, 0);
  state.accept(signal({ turnId: 'failed', at: 3000 }));
  state.terminal('session', { type: 'task_complete', turn_id: 'failed', failed: true }, 3010);
  assert.equal(state.summary(3020).state, 'failed');
  state.acknowledge();
  state.accept(signal({ turnId: 'cancelled', at: 4000 }));
  state.terminal('session', { type: 'turn_aborted', turn_id: 'cancelled' }, 4010);
  assert.equal(state.summary(4020).state, 'interrupted');
});

function unreadHistory() {
  return Array.from({ length: 128 }, (_, at) => ({
    sessionId: 'history',
    turnId: 'old-' + at,
    at,
    phase: 'finished',
    terminal: true,
    unread: true,
  }));
}

test('128 restored unread outcomes allow working, finished and scoped acknowledgement', () => {
  const saved = unreadHistory();
  const state = new ActivityState(saved);
  assert.equal(state.summary(1000).unread, 128);
  assert.equal(state.summary(1000).state, 'idle');

  state.accept(signal());
  assert.equal(state.summary(1000).state, 'working');
  assert.equal(state.summary(1000, 'session').state, 'working');
  assert.equal(state.summary(1000, 'history').state, 'idle');
  assert.equal(state.summary(1000).unread, 127);
  assert.deepEqual(state.serialize(), saved.slice(1));

  assert.equal(state.terminal('session', { type: 'task_complete', turn_id: 'turn' }, 1010), true);
  assert.equal(state.summary(1010).state, 'finished');
  assert.equal(state.summary(1010).unread, 128);
  assert.equal(state.summary(1010, 'session').unread, 1);
  const restored = new ActivityState(state.serialize());
  assert.equal(restored.summary(1020).unread, 128);
  assert.equal(restored.summary(1020).state, 'idle');

  assert.equal(state.acknowledge('session'), true);
  assert.equal(state.summary(1020).state, 'idle');
  assert.equal(state.summary(1020, 'session').unread, 0);
  assert.deepEqual(state.serialize(), saved.slice(1));
  state.acknowledge();
  assert.deepEqual(state.serialize(), []);
});

test('overflow evicts acknowledged then oldest completed turns before any live turn', () => {
  const state = new ActivityState();
  for (const sessionId of ['active', 'checking', 'stopping']) state.accept(signal({ sessionId }));
  state.accept(signal({ sessionId: 'checking', event: 'Stop' }));
  state.accept(signal({ sessionId: 'stopping', event: 'Interrupt' }));
  for (let i = 0; i < 125; i++) {
    const sessionId = 'done-' + i;
    state.accept(signal({ sessionId }));
    // The first turn started finishes last.
    state.terminal(sessionId, { type: 'task_complete', turn_id: 'turn' }, 1200 - i);
  }
  state.acknowledge('done-0');
  state.accept(signal({ turnId: 'new', at: 1300 }));
  assert.equal(state.sessions().includes('done-0'), false);
  assert.equal(state.summary(1300).unread, 124);
  state.accept(signal({ turnId: 'next', event: 'PreModelRequest', at: 1310 }));
  assert.equal(state.sessions().includes('done-124'), false);
  assert.equal(state.summary(1310).unread, 123);
  assert.equal(state.summary(1310, 'active').state, 'working');
  assert.equal(state.summary(1310, 'checking').state, 'checking');
  assert.equal(state.summary(1310, 'stopping').state, 'checking');
  assert.equal(state.turns.size, 128);
});

test('all-active overflow keeps the newest 128 starts and accepts their completions', () => {
  const state = new ActivityState();
  for (let i = 0; i < 256; i++) state.accept(signal({ turnId: String(i), at: i }));
  assert.equal(state.turns.size, 128);
  assert.deepEqual(state.serialize(), []);
  assert.equal(state.terminal('session', { turn_id: '127' }, 300), false);
  for (let i = 128; i < 256; i++)
    assert.equal(state.terminal('session', { turn_id: String(i) }, 300 + i), true);
  assert.equal(state.summary(600).state, 'finished');
  assert.equal(state.summary(600).unread, 128);
  state.accept(signal());
  assert.equal(state.summary(1000).state, 'working');
  assert.equal(state.summary(1000).unread, 127);
});

test('oversized saved history keeps the newest valid unread outcomes by completion time', () => {
  const saved = unreadHistory();
  const state = new ActivityState([
    ...saved,
    { ...saved[0], turnId: 'older', at: -1 },
    { ...saved[0], turnId: 'read', unread: false },
    null,
  ]);
  assert.deepEqual(state.serialize(), saved);
});

test('an unread completion cannot mask a newer turn whose signals go quiet', () => {
  const state = new ActivityState();
  state.accept(signal());
  state.terminal('session', { type: 'task_complete', turn_id: 'turn' }, 1010);
  state.accept(signal({ turnId: 'next', at: 1020 }));
  assert.equal(state.summary(1020).state, 'working');
  assert.equal(state.summary(1020 + STALE_MS).state, 'unknown');
  assert.equal(state.summary(1020 + STALE_MS).unread, 1);
});

test('tool, permission and stop signals cannot establish a turn', () => {
  const state = new ActivityState();
  for (const event of ['PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt'])
    state.accept(signal({ event, toolName: 'Bash', toolUseId: 'tool' }));
  assert.equal(state.terminal('session', { type: 'task_complete', turn_id: 'turn' }, 1010), false);
  assert.deepEqual(state.summary(1020), {
    state: 'idle',
    connected: false,
    conversations: 0,
    unread: 0,
  });
});

test('questions stay blue and permission requests never extend the activity timeout', () => {
  const state = new ActivityState();
  state.accept(signal({ event: 'PreModelRequest' }));
  state.accept(
    signal({
      event: 'PreToolUse',
      toolUseId: 'question',
      toolName: 'request_user_input',
      at: 1010,
    }),
  );
  assert.equal(state.summary(1020).state, 'working');
  state.accept(signal({ event: 'PermissionRequest', toolName: 'Bash', at: 1030 }));
  assert.equal(state.summary(1040).state, 'working');
  assert.equal(state.summary(1010 + STALE_MS).state, 'unknown');
});

test('another project running tools here, CLI hooks and unverified sessions stay silent', async (t) => {
  const { project, home, hooks } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const events = [];
  const receiver = new ActivityEvents(
    manifest,
    (e) => events.push(e),
    (e) => events.push(e),
    { codexHome: home },
  );
  t.after(() => receiver.dispose());
  receiver.lease();
  fs.mkdirSync(path.join(home, 'sessions'));
  const child = path.join(project, 'child');
  fs.mkdirSync(child);
  for (const [id, cwd, source] of [
    ['sibling', home, 'vscode'],
    ['nested', child, 'vscode'],
    ['terminal', project, 'cli'],
    ['unknown', project, null],
  ]) {
    const transcript = path.join(home, 'sessions', id + '.jsonl');
    fs.writeFileSync(
      transcript,
      sessionHeader(id, cwd, source) + turnRecord('task_started', 'turn'),
    );
    for (const event of ['PreToolUse', 'PermissionRequest', 'PostToolUse', 'PreModelRequest']) {
      const hook = input(project, {
        hook_event_name: event,
        session_id: id,
        transcript_path: transcript,
      });
      assert.equal(emit(JSON.stringify(hook), manifest), true);
    }
    await receiver.scan();
    fs.appendFileSync(transcript, turnRecord('task_complete', 'turn'));
    receiver.noteTranscriptChange(transcript, Date.now());
    await receiver.scan();
  }
  assert.equal(emit(JSON.stringify(input(project)), manifest), true);
  await receiver.scan();
  assert.deepEqual(events, []);
});

test('a hook waits for a complete session header and a large backlog drains without polling pauses', async (t) => {
  const { project, home, hooks } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const state = new ActivityState();
  const receiver = new ActivityEvents(
    manifest,
    (e) => state.accept(e),
    (...args) => state.terminal(...args),
    { codexHome: home },
  );
  t.after(() => receiver.dispose());
  receiver.lease();
  fs.mkdirSync(path.join(home, 'sessions'));
  const transcript = path.join(home, 'sessions/session.jsonl');
  emit(JSON.stringify(input(project, { transcript_path: transcript })), manifest);
  await receiver.scan();
  assert.equal(state.summary().state, 'idle');
  fs.writeFileSync(transcript, sessionHeader('session', project).trimEnd());
  await receiver.scan();
  assert.equal(state.summary().state, 'idle');
  fs.appendFileSync(transcript, '\n');
  await receiver.scan();
  assert.equal(state.summary().state, 'working');

  const large = JSON.stringify({ type: 'response_item', text: 'x'.repeat(1024 * 1024) });
  fs.appendFileSync(transcript, large + '\n' + turnRecord('task_complete', 'turn'));
  await receiver.scan();
  assert.equal(receiver.changed, true, 'schedule another batch immediately');
  for (let i = 0; i < 8 && receiver.changed; i++) await receiver.scan();
  assert.equal(receiver.changed, false, 'stop draining when the reader catches up');
  assert.equal(state.summary().state, 'finished');
  assert.equal(state.summary().unread, 1);
});

test('receiver confirms outcomes even when hooks arrive late and never retains transcript content', async (t) => {
  const { hooks, home, project } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const state = new ActivityState();
  const events = new ActivityEvents(
    manifest,
    (event) => state.accept(event),
    (sessionId, payload, at, unread) => state.terminal(sessionId, payload, at, unread),
    { codexHome: home },
  );
  t.after(() => events.dispose());
  const directory = path.join(home, 'sessions');
  fs.mkdirSync(directory);
  const transcript = path.join(directory, 'test.jsonl');
  fs.writeFileSync(
    transcript,
    sessionHeader('session', project) +
      JSON.stringify({
        type: 'event_msg',
        timestamp: new Date().toISOString(),
        payload: { type: 'task_complete', turn_id: 'late', last_agent_message: 'PRIVATE RESPONSE' },
      }) +
      '\n',
  );
  events.lease();
  const config = { schema: 1, root: manifest.root, project };
  emit(JSON.stringify(input(project, { turn_id: 'first', transcript_path: transcript })), config);
  await events.scan();
  assert.equal(state.summary().state, 'working');
  emit(JSON.stringify(input(project, { turn_id: 'late', transcript_path: transcript })), config);
  await events.scan();
  assert.equal([...state.turns.values()].find((turn) => turn.turnId === 'late').phase, 'finished');
  assert.doesNotMatch(
    JSON.stringify([...events.transcripts.get(transcript).terminals.values()]),
    /PRIVATE RESPONSE|last_agent_message/,
  );
  const foreign = path.join(hooks.project, 'outside.jsonl');
  fs.writeFileSync(foreign, '{}\n');
  emit(JSON.stringify(input(project, { turn_id: 'foreign', transcript_path: foreign })), config);
  await events.scan();
  assert.equal(events.transcripts.has(foreign), false);
  assert.equal(state.turns.size, 2);
  events.dispose();
  assert.equal(fs.existsSync(events.receiver), false);
  assert.equal(emit(JSON.stringify(input(project)), config), false);
});

test(
  'a project VS Code transcript updates activity when its hooks send nothing',
  { timeout: 8000 },
  async (t) => {
    const { hooks, home, project } = fixture(t);
    const manifest = hooks.install(hooks.plan(process.execPath));
    const state = new ActivityState();
    const date = new Date();
    const sessionDirectory = path.join(
      home,
      'sessions',
      String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, '0'),
      String(date.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(sessionDirectory, { recursive: true });
    const receiver = new ActivityEvents(
      manifest,
      (event) => state.accept(event),
      (...args) => state.terminal(...args),
      { codexHome: home },
    );
    t.after(() => receiver.dispose());
    receiver.start();
    const waitForState = async (expected) => {
      const deadline = Date.now() + 3200;
      while (state.summary().state !== expected && Date.now() < deadline) await wait(25);
      assert.equal(state.summary().state, expected);
    };
    const write = (id, cwd, source, lines) => {
      const file = path.join(sessionDirectory, id + '.jsonl');
      fs.writeFileSync(file, sessionHeader(id, cwd, source) + lines);
      return file;
    };
    write('foreign', home, 'vscode', turnRecord('task_started', 'foreign'));
    const child = path.join(project, 'child');
    fs.mkdirSync(child);
    write('nested', child, 'vscode', turnRecord('task_started', 'nested'));
    write('terminal-client', project, 'cli', turnRecord('task_started', 'terminal-client'));
    const transcript = write(
      'project',
      project,
      'vscode',
      turnRecord('task_started', 'previous', receiver.startedAt - 10000) +
        turnRecord('task_complete', 'previous', receiver.startedAt - 9000) +
        turnRecord('task_started', 'current'),
    );
    await waitForState('working');
    assert.deepEqual(state.sessions(), ['project']);
    assert.equal(state.summary().unread, 0);
    fs.appendFileSync(transcript, turnRecord('task_complete', 'current'));
    await waitForState('finished');
    assert.equal(state.summary().unread, 1);
    assert.equal(state.turns.size, 1);
    assert.equal(
      fs.readdirSync(manifest.root).some((name) => name.startsWith('event-')),
      false,
    );
  },
);

test('webview escapes project names, constrains scripts, and repaints a recreated view', () => {
  const model = {
    enabled: true,
    project: '/local',
    projectName: '<img onerror="bad">',
    health: { code: 'installed' },
    summary: { state: 'working', connected: true, unread: 0 },
  };
  assert.equal(presentation(model).color, '#2864e8');
  const rendered = html(model);
  assert.doesNotMatch(rendered, /<img onerror/);
  assert.match(rendered, /default-src 'none'/);
  assert.match(rendered, /Working/);
  let clicks = 0;
  const provider = new ActivityView(() => model, { acknowledge: () => clicks++ });
  const view = () => {
    const events = {};
    const on = (event) => (listener) => {
      events[event] = listener;
      return { dispose: () => delete events[event] };
    };
    return {
      visible: true,
      events,
      webview: { onDidReceiveMessage: on('message') },
      onDidChangeVisibility: on('visibility'),
      onDidDispose: on('dispose'),
    };
  };
  const first = view();
  provider.resolveWebviewView(first);
  assert.ok(first.webview.html);
  const previous = { ...first.events };
  const second = view();
  provider.resolveWebviewView(second);
  assert.deepEqual(first.events, {});
  assert.ok(second.webview.html);
  previous.message({ action: 'acknowledge' });
  previous.dispose();
  second.events.message({ action: 'openHooks' });
  assert.equal(clicks, 0);
  second.events.message({ action: 'acknowledge' });
  assert.equal(clicks, 1);
  second.visible = false;
  model.summary.state = 'finished';
  provider.update(model);
  assert.match(second.webview.html, /Working/);
  second.visible = true;
  second.events.visibility();
  assert.match(second.webview.html, /Finished/);
  provider.dispose();
  assert.deepEqual(second.events, {});
});

test('update restores every missing owned installation file and refuses ownership loss', (t) => {
  const { hooks } = fixture(t);
  hooks.install(hooks.plan(process.execPath));
  for (const file of [
    hooks.hooksFile,
    hooks.ignoreFile,
    path.join(hooks.directory, 'observer.js'),
  ]) {
    fs.unlinkSync(file);
    assert.equal(hooks.status().code, file === hooks.ignoreFile ? 'installed' : 'update');
    assert.equal(hooks.status().updateAvailable, true);
    const plan = hooks.plan(process.execPath);
    assert.equal(fs.existsSync(file), false, 'Planning does not recreate missing files');
    hooks.install(plan);
    assert.equal(hooks.status().code, 'installed');
  }
  fs.unlinkSync(hooks.manifestFile);
  assert.equal(hooks.status().code, 'conflict');
  assert.throws(() => hooks.plan(process.execPath), /already has/);
});

test('update refuses helper and ownership edits made while confirmation is open', (t) => {
  const { hooks } = fixture(t);
  hooks.install(hooks.plan(process.execPath));
  for (const file of [path.join(hooks.directory, 'observer.js'), hooks.manifestFile]) {
    const before = fs.readFileSync(file);
    const plan = hooks.plan(process.execPath);
    fs.appendFileSync(file, '\n ');
    assert.throws(() => hooks.install(plan), /changed during confirmation/);
    fs.writeFileSync(file, before);
  }
});

test('orphaned helpers without a manifest are preserved even when hooks.json is missing', (t) => {
  const { hooks } = fixture(t);
  hooks.install(hooks.plan(process.execPath));
  fs.unlinkSync(hooks.hooksFile);
  fs.unlinkSync(hooks.manifestFile);
  const helper = fs.readFileSync(path.join(hooks.directory, 'observer.js'));
  assert.equal(hooks.status().code, 'conflict');
  assert.throws(() => hooks.plan(process.execPath), /no ownership manifest/);
  assert.deepEqual(fs.readFileSync(path.join(hooks.directory, 'observer.js')), helper);
});

test('0.4 hooks remain usable and an explicit update removes the redundant helper config', (t) => {
  const { hooks, project } = fixture(t);
  const plan = hooks.plan(process.execPath);
  const manifest = hooks.install(plan);
  const legacyHooks = JSON.parse(plan.hooks);
  delete legacyHooks.hooks.PreModelRequest;
  const oldText = JSON.stringify(legacyHooks, null, 2) + '\n';
  const config = JSON.stringify({ schema: 1, project, root: manifest.root });
  fs.writeFileSync(hooks.legacyConfig, config);
  fs.writeFileSync(hooks.hooksFile, oldText);
  delete manifest.schema;
  delete manifest.ignoreOwnedHash;
  manifest.hooksHash = hash(oldText);
  manifest.configHash = hash(config);
  fs.writeFileSync(hooks.manifestFile, JSON.stringify(manifest));
  assert.equal(hooks.status().code, 'installed');
  assert.equal(hooks.status().updateAvailable, true);
  const update = hooks.plan(process.execPath);
  assert.equal(fs.readFileSync(hooks.hooksFile, 'utf8'), oldText);
  assert.equal(fs.existsSync(hooks.legacyConfig), true);
  hooks.install(update);
  assert.equal(fs.existsSync(hooks.legacyConfig), false);
  const updated = JSON.parse(fs.readFileSync(hooks.hooksFile));
  delete updated.hooks.PreModelRequest;
  assert.deepEqual(updated, legacyHooks, 'Existing hook definitions keep their trust hashes');
});

test('an interrupted installation can be reviewed again and concurrent or stale plans cannot overwrite it', (t) => {
  const { hooks } = fixture(t);
  const initial = hooks.plan(process.execPath);
  const competing = hooks.plan(process.execPath);
  const installed = hooks.install(initial);
  assert.throws(() => hooks.install(competing), /changed during confirmation/);
  const lockPath = path.join(installed.root, 'installation.lock');
  const fd = fs.openSync(lockPath, 'r+');
  try {
    const lock = spawnSync('/usr/bin/lockf', ['-s', '-t', '0', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    assert.equal(lock.status, 0);
    assert.throws(() => hooks.install(hooks.plan(process.execPath)), /Another window/);
  } finally {
    fs.closeSync(fd);
  }
  const old = fs.readFileSync(hooks.helperFile, 'utf8') + '\n// previous version\n';
  fs.writeFileSync(hooks.helperFile, old);
  fs.writeFileSync(
    hooks.manifestFile,
    JSON.stringify({
      ...installed,
      previous: { helperHash: hash(old) },
    }),
  );
  assert.equal(hooks.status().code, 'update');
  hooks.install(hooks.plan(process.execPath));
  assert.equal(hooks.status().updateAvailable, false);
});

test('an owned installation moved with its project can be updated without touching the old path', (t) => {
  const { hooks, project, root } = fixture(t);
  hooks.install(hooks.plan(process.execPath));
  const moved = path.join(root, 'renamed-project');
  fs.renameSync(project, moved);
  const next = new ProjectHooks(moved, path.resolve(__dirname, '..'), { tmp: root });
  assert.equal(next.status().code, 'update');
  next.install(next.plan(process.execPath));
  assert.equal(next.status().code, 'installed');
  assert.equal(fs.existsSync(project), false);
  assert.match(fs.readFileSync(next.hooksFile, 'utf8'), /renamed-project/);
});

test('only a new model request resumes activity after an unconfirmed Stop', () => {
  const state = new ActivityState();
  state.accept(signal());
  assert.equal(state.summary(1002).state, 'working');
  state.accept(signal({ event: 'Stop', at: 1003 }));
  state.accept(signal({ event: 'PreToolUse', toolUseId: 'tool', at: 1004 }));
  state.accept(signal({ event: 'PostToolUse', at: 1004 }));
  assert.equal(state.summary(1004).state, 'checking');
  state.accept(signal({ event: 'PreModelRequest', at: 1005 }));
  assert.equal(state.summary(1005).state, 'working');
  state.accept(signal({ event: 'Interrupt', at: 1006 }));
  state.accept(signal({ event: 'PreModelRequest', at: 1007 }));
  assert.equal(state.summary(1007).state, 'checking');
  assert.deepEqual(state.serialize(), []);
});

test('new receivers skip a backlog and reject a rollout from another session', async (t) => {
  const { hooks, home, project } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const events = [];
  const terminals = [];
  const receiver = new ActivityEvents(
    manifest,
    (e) => events.push(e),
    (...values) => terminals.push(values),
    { codexHome: home },
  );
  t.after(() => receiver.dispose());
  for (let index = 0; index < 140; index++) {
    const at = receiver.startedAt - 1000 - index;
    fs.writeFileSync(
      path.join(manifest.root, `event-${at}-a.json`),
      JSON.stringify({
        schema: 1,
        project,
        cwd: project,
        at,
        event: 'UserPromptSubmit',
        sessionId: 'session',
        turnId: 'old',
      }),
      { mode: 0o600 },
    );
  }
  receiver.lease();
  const directory = path.join(home, 'sessions');
  fs.mkdirSync(directory);
  const transcript = path.join(directory, 'other.jsonl');
  fs.writeFileSync(
    transcript,
    sessionHeader('different-session', project) + turnRecord('task_complete', 'turn'),
  );
  emit(JSON.stringify(input(project, { transcript_path: transcript })), manifest);
  await receiver.scan();
  assert.deepEqual(events, []);
  assert.deepEqual(terminals, []);
});

test('a completed record older than the current observer cannot become unread through a late hook', async (t) => {
  const { hooks, home, project } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const state = new ActivityState();
  const receiver = new ActivityEvents(
    manifest,
    (event) => state.accept(event),
    (...args) => state.terminal(...args),
    { codexHome: home },
  );
  t.after(() => receiver.dispose());
  receiver.lease();
  const directory = path.join(home, 'sessions');
  fs.mkdirSync(directory);
  const transcript = path.join(directory, 'turn.jsonl');
  fs.writeFileSync(
    transcript,
    sessionHeader('session', project) +
      turnRecord('task_complete', 'turn', receiver.startedAt - 1000),
  );
  emit(JSON.stringify(input(project, { transcript_path: transcript })), manifest);
  await receiver.scan();
  assert.equal(state.summary().state, 'idle');
  assert.equal(state.summary().unread, 0);
});

test('background maintenance restores only the approved helper of an older owned install', (t) => {
  const { hooks } = fixture(t);
  assert.equal(hooks.maintain().code, 'setup');
  assert.equal(fs.existsSync(hooks.codex), false);
  hooks.install(hooks.plan(process.execPath));
  const original = hooks.snapshot();
  fs.unlinkSync(hooks.helperFile);
  assert.equal(hooks.status().maintenance, 'restore');
  assert.equal(hooks.maintain().code, 'installed');
  assert.deepEqual(hooks.snapshot(), original);
  assert.deepEqual(fs.readdirSync(hooks.directory).sort(), ['installation.json', 'observer.js']);
});

test('background maintenance preserves removed registrations, local edits, and removed ignore rules', (t) => {
  const { hooks } = fixture(t);
  hooks.install(hooks.plan(process.execPath, { maintainHelper: true }));
  const original = hooks.snapshot();
  fs.unlinkSync(hooks.hooksFile);
  fs.unlinkSync(hooks.helperFile);
  assert.equal(hooks.maintain().code, 'update');
  assert.equal(fs.existsSync(hooks.hooksFile), false);
  assert.equal(fs.existsSync(hooks.helperFile), false);
  fs.writeFileSync(hooks.hooksFile, original[hooks.hooksFile]);
  fs.unlinkSync(hooks.ignoreFile);
  assert.equal(hooks.maintain().code, 'update');
  assert.equal(fs.existsSync(hooks.ignoreFile), false);
  assert.equal(fs.existsSync(hooks.helperFile), false);
  fs.writeFileSync(hooks.ignoreFile, original[hooks.ignoreFile] + '\n!/codex-activity/\n');
  assert.equal(hooks.maintain().code, 'update');
  assert.equal(fs.existsSync(hooks.helperFile), false);
  fs.writeFileSync(hooks.ignoreFile, original[hooks.ignoreFile]);
  fs.writeFileSync(hooks.helperFile, '// user edit\n');
  assert.equal(hooks.maintain().code, 'conflict');
  assert.equal(fs.readFileSync(hooks.helperFile, 'utf8'), '// user edit\n');
  assert.equal(fs.readFileSync(hooks.manifestFile, 'utf8'), original[hooks.manifestFile]);
  fs.unlinkSync(hooks.manifestFile);
  assert.equal(hooks.maintain().code, 'conflict');
  assert.equal(fs.existsSync(hooks.manifestFile), false);
});

test('an approved newer helper replaces only its owned files and older releases cannot replace it', (t) => {
  const { hooks, project, root } = fixture(t, '0.5.2');
  const oldManifest = hooks.install(hooks.plan(process.execPath));
  const old = hooks.snapshot();
  const extension = path.join(root, 'next-build');
  fs.mkdirSync(path.join(extension, 'src'), { recursive: true });
  const updated = new ProjectHooks(project, extension, { tmp: root, release: '0.5.3' });
  const source = old[hooks.helperFile] + '\n// newer helper fixture\n';
  fs.writeFileSync(updated.source, source);
  assert.equal(updated.maintain().updateAvailable, true, 'Preserve older consent');
  assert.deepEqual(updated.snapshot(), old);
  hooks.install(hooks.plan(process.execPath, { maintainHelper: true }));
  const beforeUpgrade = hooks.snapshot();
  assert.equal(updated.status().maintenance, 'upgrade');
  assert.equal(updated.maintain().updateAvailable, false);
  const afterUpgrade = updated.snapshot();
  assert.equal(afterUpgrade[hooks.hooksFile], beforeUpgrade[hooks.hooksFile]);
  assert.equal(afterUpgrade[hooks.ignoreFile], beforeUpgrade[hooks.ignoreFile]);
  assert.equal(afterUpgrade[hooks.helperFile], source);
  assert.equal(afterUpgrade[hooks.legacyConfig], null);
  const record = JSON.parse(afterUpgrade[hooks.manifestFile]);
  assert.equal(record.hooksHash, oldManifest.hooksHash);
  assert.equal(record.helperRelease, '0.5.3');
  assert.equal(record.previous, undefined);
  assert.equal(hooks.maintain().code, 'installed');
  assert.deepEqual(updated.snapshot(), afterUpgrade);
  assert.deepEqual(fs.readdirSync(hooks.directory).sort(), ['installation.json', 'observer.js']);
});

test('background updates resume an interrupted helper change under the project lock', (t) => {
  const { hooks, root, project } = fixture(t, '0.5.2');
  const installed = hooks.install(hooks.plan(process.execPath, { maintainHelper: true }));
  const extension = path.join(root, 'new-build');
  fs.mkdirSync(path.join(extension, 'src'), { recursive: true });
  const updated = new ProjectHooks(project, extension, { tmp: root, release: '0.5.3' });
  const replacement = fs.readFileSync(hooks.helperFile, 'utf8') + '\n// recovered update\n';
  fs.writeFileSync(updated.source, replacement);
  const pending = {
    ...installed,
    helperHash: hash(replacement),
    helperRelease: '0.5.3',
    previous: { helperHash: installed.helperHash, helperMaintenance: true },
  };
  fs.writeFileSync(hooks.manifestFile, JSON.stringify(pending));
  assert.equal(hooks.maintain().code, 'update', 'An older host leaves the new transaction alone');
  assert.equal(updated.maintain().code, 'installed');
  assert.equal(fs.readFileSync(hooks.helperFile, 'utf8'), replacement);
  assert.equal(updated.status().manifest.previous, undefined);
  fs.writeFileSync(hooks.manifestFile, JSON.stringify(pending));
  assert.equal(
    updated.maintain().code,
    'installed',
    'Finalizes a transaction whose helper was already published',
  );
  assert.equal(hooks.status().manifest.previous, undefined);
});

test('background spool pruning removes expired temporary leases and preserves active and unrelated files', async (t) => {
  const { hooks } = fixture(t);
  const manifest = hooks.install(hooks.plan(process.execPath));
  const receiver = new ActivityEvents(
    manifest,
    () => {},
    () => {},
  );
  t.after(() => receiver.dispose());
  const abandoned = path.join(manifest.root, 'receiver-abcd.json.aaff-11.tmp');
  const fresh = path.join(manifest.root, 'receiver-acdc.json.aabb-11.tmp');
  const unknown = path.join(manifest.root, 'personal-note.tmp');
  for (const file of [abandoned, fresh, unknown]) fs.writeFileSync(file, '', { mode: 0o600 });
  const past = new Date(Date.now() - 60000);
  for (const file of [abandoned, unknown]) fs.utimesSync(file, past, past);
  receiver.lease();
  await receiver.scan();
  assert.equal(fs.existsSync(abandoned), false);
  for (const file of [receiver.receiver, fresh, unknown]) assert.equal(fs.existsSync(file), true);
});
