#!/usr/bin/env node
'use strict';
// Copied into the hook installation. Standalone and silent.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const EVENTS = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'Stop',
  'Interrupt',
  'PreModelRequest',
]);
const MAX_INPUT = 8 * 1024 * 1024;

function privateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  return (
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    stat.uid === process.getuid() &&
    !(stat.mode & 0o077)
  );
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const projectSpool = (parent, project) =>
  path.join(parent, 'project-' + hash(project).slice(0, 24));
// Finder-launched VS Code and a shell can have different TMPDIR values on macOS.
const globalSpool = (home) =>
  path.join('/private/tmp', `codex-activity-${process.getuid()}-user-${hash(home).slice(0, 24)}`);

function hasReceiver(root, project, now) {
  const names = fs.readdirSync(root);
  if (names.length > 1200) return false;
  return names
    .filter((name) => /^receiver-[a-f0-9-]+\.json$/.test(name))
    .some((name) => {
      try {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file);
        if (
          !stat.isFile() ||
          stat.uid !== process.getuid() ||
          stat.mode & 0o077 ||
          stat.size > 1024
        )
          return false;
        const lease = JSON.parse(fs.readFileSync(file, 'utf8'));
        return lease.project === project && lease.expiresAt > now && lease.expiresAt < now + 30000;
      } catch {
        return false;
      }
    });
}

function emit(raw, config) {
  if (config?.schema !== 1 || Buffer.byteLength(raw) > MAX_INPUT) return false;
  const now = Date.now();
  if (config.global) {
    if (!privateDirectory(config.root)) return false;
  } else if (!privateDirectory(config.root) || !hasReceiver(config.root, config.project, now)) {
    return false;
  }
  const input = JSON.parse(raw);
  if (
    !EVENTS.has(input.hook_event_name) ||
    input.review_only === true ||
    input.agent_id ||
    (input.hook_event_name === 'PreModelRequest' &&
      (input.kind === 'background_compaction' ||
        (input.thread_id && input.thread_id !== input.session_id))) ||
    typeof input.session_id !== 'string' ||
    !input.session_id ||
    input.session_id.length > 512
  )
    return false;
  const workspace = input.workspace_cwd || input.cwd;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) return false;
  const cwd = fs.realpathSync(workspace);
  const string = (value, limit = 512) =>
    typeof value === 'string' && value.length <= limit ? value : null;
  const event = {
    schema: 1,
    event: input.hook_event_name,
    sessionId: input.session_id,
    turnId: string(input.turn_id),
    cwd,
    toolName: string(input.tool_name),
    toolUseId: string(input.tool_use_id),
    transcriptPath: string(input.transcript_path, 4096),
    at: now,
  };
  if (config.global) {
    let project = cwd;
    let delivered = false;
    for (;;) {
      try {
        const root = projectSpool(config.root, project);
        if (privateDirectory(root) && hasReceiver(root, project, now)) {
          publish(root, project, event);
          delivered = true;
        }
      } catch {
        // An unopened or unavailable folder cannot prevent delivery to an ancestor.
      }
      const parent = path.dirname(project);
      if (parent === project) return delivered;
      project = parent;
    }
  }
  const relative = path.relative(config.project, cwd);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    return false;
  publish(config.root, config.project, event);
  return true;
}

function publish(root, project, event) {
  const id = crypto.randomUUID();
  const target = path.join(root, `event-${event.at}-${id}.json`);
  const temporary = target + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify({ ...event, id, project }), {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* Published or already gone. */
    }
  }
}

function main() {
  const chunks = [];
  let size = 0;
  const deadline = setTimeout(() => process.exit(0), 700);
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_INPUT) process.exit(0);
    chunks.push(chunk);
  });
  process.stdin.on('end', () => {
    try {
      const config =
        process.argv[2] === '--global'
          ? { schema: 1, global: true, root: globalSpool(path.dirname(__dirname)) }
          : JSON.parse(fs.readFileSync(path.join(__dirname, 'installation.json'), 'utf8'));
      emit(Buffer.concat(chunks, size).toString('utf8'), config);
    } catch {
      /* Every observer failure is an ordinary, silent success exit. */
    } finally {
      clearTimeout(deadline);
    }
  });
}
if (require.main === module) main();
module.exports = { emit, privateDirectory, projectSpool, globalSpool, hash, EVENTS, MAX_INPUT };
