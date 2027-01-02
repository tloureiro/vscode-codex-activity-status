'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { privateDirectory, EVENTS } = require('./activity-helper');
const { startsTurn } = require('./activity-state');
const { atomic } = require('./project-hooks');

const RETAIN_MS = 5 * 60 * 1000;
const OUTCOME_WAIT_MS = 30 * 60 * 1000;
const HEADER_WAIT_MS = 5000;
const ACTIVE_POLL_MS = 100;
const BATCH = 128;
const CHUNK = 256 * 1024;
const MAX_LINE = 2 * CHUNK;
const SESSION_SCAN_LIMIT = 512;
const SESSION_STAT_LIMIT = 24;
const EVENT_NAME = /^event-([0-9]+)-[a-f0-9-]+\.json$/;
const RECEIVER_NAME = /^receiver-[a-f0-9-]+\.json$/;
const RECEIVER_TEMP = /^receiver-[a-f0-9-]+\.json\.[a-f0-9-]+\.tmp$/;
const READ_ONLY = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const contained = (root, target) => target.startsWith(root + path.sep);
const identifier = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');

class ActivityEvents {
  constructor(manifest, onEvent, onTerminal, options = {}) {
    this.root = manifest.root;
    this.project = manifest.project;
    this.onEvent = onEvent;
    this.onTerminal = onTerminal;
    this.onBatch = options.onBatch || (() => {});
    this.onError = options.onError || (() => {});
    const home = path.resolve(
      options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
    );
    this.folders = ['sessions', 'archived_sessions'].map((folder) => path.join(home, folder));
    this.home = home;
    this.receiver = path.join(this.root, 'receiver-' + crypto.randomUUID() + '.json');
    this.seen = new Map();
    this.transcripts = new Map();
    this.sessionsScannedAt = 0;
    this.startedAt = Date.now();
    this.closed = false;
  }
  start() {
    this.lease();
    this.running = true;
    try {
      const watcher = fs.watch(this.root, { persistent: false }, (_type, name) => {
        if (!name || EVENT_NAME.test(name)) this.wake();
      });
      watcher.on('error', () => {
        watcher.close();
        this.watcher = null;
        this.wake();
      });
      this.watcher = watcher;
    } catch {
      // The fallback timer also handles unsupported or dropped watch events.
    }
    this.scan();
    return this;
  }
  watchSessions(now) {
    if (this.sessionWatcher || now < (this.sessionWatchRetryAt || 0)) return;
    this.sessionWatchRetryAt = now + 5000;
    const directory = this.folders[0];
    try {
      const watcher = fs.watch(directory, { persistent: false, recursive: true }, (_type, name) => {
        if (this.closed || !name?.endsWith('.jsonl')) return;
        const file = path.resolve(directory, name);
        if (!contained(directory, file)) return;
        if (this.noteTranscriptChange(file, Date.now())) this.wake();
      });
      watcher.on('error', () => {
        watcher.close();
        this.sessionWatcher = null;
      });
      this.sessionWatcher = watcher;
    } catch {
      // Codex may not have created its sessions directory yet.
    }
  }
  noteTranscriptChange(file, at) {
    if (this.closed) return false;
    const cursor = this.transcript(file);
    if (!cursor) return false;
    cursor.changed = true;
    cursor.lastEvent = at;
    return true;
  }
  async scanRecentSessions(now) {
    if (now - this.sessionsScannedAt < (this.sessionWatcher ? 5000 : 1000)) return;
    const since = this.sessionsScannedAt || this.startedAt;
    this.sessionsScannedAt = now;
    const date = new Date(now);
    const home = await fsp.realpath(this.home).catch(() => null);
    if (!home) return;
    const sessions = path.join(home, 'sessions');
    for (let day = 0; day < 2 && !this.closed; day++, date.setDate(date.getDate() - 1)) {
      const relative = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map((part) => String(part).padStart(2, '0'))
        .join(path.sep);
      const directory = path.join(this.folders[0], relative);
      try {
        const real = await fsp.realpath(directory);
        if (!contained(sessions, real)) continue;
        const names = [];
        const entries = await fsp.opendir(real);
        let inspected = 0;
        for await (const entry of entries) {
          if (++inspected > SESSION_SCAN_LIMIT || this.closed) break;
          if (entry.isFile() && entry.name.endsWith('.jsonl')) names.push(entry.name);
        }
        await Promise.all(
          names
            .sort()
            .slice(-SESSION_STAT_LIMIT)
            .map(async (name) => {
              const file = path.join(directory, name);
              const stat = await fsp.lstat(file).catch(() => null);
              if (stat?.isFile() && stat.mtimeMs >= since) this.noteTranscriptChange(file, now);
            }),
        );
      } catch {
        // There may be no sessions for a day.
      }
    }
  }
  wake() {
    if (this.closed || this.changed) return;
    this.changed = true;
    if (!this.scanning) this.schedule(0);
  }
  schedule(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.scan(), delay);
    this.timer.unref();
  }
  lease() {
    const now = Date.now();
    if (this.closed || now - (this.lastLease || 0) < 4000) return;
    if (!privateDirectory(this.root)) throw new Error('Activity storage is no longer private.');
    atomic(this.receiver, JSON.stringify({ project: this.project, expiresAt: now + 15000 }));
    this.lastLease = now;
  }
  async scan() {
    if (this.closed || this.scanning) return;
    this.scanning = true;
    this.changed = false;
    this.updated = false;
    let pending = false;
    try {
      this.lease();
      const now = Date.now();
      if (this.running) this.watchSessions(now);
      const names = await fsp.readdir(this.root);
      const candidates = names
        .map((name) => ({ name, at: Number(EVENT_NAME.exec(name)?.[1]) }))
        .filter(
          ({ name, at }) => at >= this.startedAt && at >= now - RETAIN_MS && !this.seen.has(name),
        )
        .sort((a, b) => a.at - b.at);
      for (const { name, at } of candidates.slice(0, BATCH)) {
        if (this.closed) return;
        this.seen.set(name, at);
        const event = await this.readEvent(name, at, now);
        if (this.closed) return;
        if (event) this.trackTranscript(event);
      }
      if (this.running) await this.scanRecentSessions(now);
      // Use bounded, round-robin cursor work when several chats have outstanding turns.
      let reads = 0;
      for (const [file, cursor] of [...this.transcripts]) {
        if (this.closed) return;
        if (this.transcripts.get(file) !== cursor) continue;
        for (const [id, at] of cursor.pending)
          if (now - at >= OUTCOME_WAIT_MS) cursor.pending.delete(id);
        while (cursor.hooks.length && now - cursor.hooks[0].at > HEADER_WAIT_MS)
          cursor.hooks.shift();
        if (!cursor.pending.size && !cursor.changed && !cursor.hooks.length) {
          if (now - cursor.lastEvent >= RETAIN_MS) this.transcripts.delete(file);
          continue;
        }
        pending = true;
        if (reads++ >= 4) {
          if (cursor.changed) this.changed = true;
          continue;
        }
        this.transcripts.delete(file);
        this.transcripts.set(file, cursor);
        cursor.changed = false;
        // Yield between bounded chunks, but don't wait for a timer or another write
        // when the file already contains more data.
        if (await this.readTranscript(file, cursor)) {
          cursor.changed = true;
          this.changed = true;
        }
        for (const [turnId, terminal] of cursor.terminals) {
          if (this.closed) return;
          if (cursor.pending.delete(turnId)) {
            this.updated = true;
            this.onTerminal(
              cursor.sessionId,
              terminal.payload,
              terminal.at,
              terminal.at >= this.startedAt,
            );
          }
        }
        if (!cursor.pending.size && !cursor.changed && cursor.remainder?.length) {
          cursor.offset -= cursor.remainder.length;
          cursor.remainder = Buffer.alloc(0);
        }
      }
      // The extension's regular refresh also expires old states. Empty polls
      // and unrelated session writes don't need to repaint the window.
      if (!this.closed && this.updated) this.onBatch();
      if (candidates.length > BATCH) this.changed = true;
      for (const [name, at] of this.seen) if (at < now - RETAIN_MS) this.seen.delete(name);
      while (this.seen.size > 4096) this.seen.delete(this.seen.keys().next().value);
      if (now - (this.lastCleanup || 0) > (names.length > 768 ? 3000 : 30000)) {
        this.lastCleanup = now;
        await this.prune(names, now);
      }
    } catch (error) {
      if (!this.closed) {
        this.dispose();
        this.onError(error);
      }
    } finally {
      this.scanning = false;
      if (!this.closed && this.running)
        this.schedule(this.changed ? 0 : pending || !this.watcher ? ACTIVE_POLL_MS : 1000);
    }
  }
  async readEvent(name, at, now) {
    if (at > now + 5000) return;
    let handle;
    try {
      handle = await fsp.open(path.join(this.root, name), READ_ONLY);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 16384)
        return;
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const event = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
      if (
        event.schema === 1 &&
        event.project === this.project &&
        event.at === at &&
        EVENTS.has(event.event) &&
        event.event !== 'PermissionRequest' &&
        identifier(event.sessionId) &&
        (event.turnId === null || identifier(event.turnId)) &&
        event.cwd === this.project
      )
        return event;
    } catch {
      // A malformed or concurrently removed record does not invalidate the stream.
    } finally {
      await handle?.close();
    }
  }
  trackTranscript(event) {
    if (typeof event.transcriptPath !== 'string' || !path.isAbsolute(event.transcriptPath)) return;
    const file = path.resolve(event.transcriptPath);
    if (!file.endsWith('.jsonl') || !this.folders.some((folder) => contained(folder, file))) return;
    // A tool can run in a different project. The hook is only a hint until
    // the session file independently identifies this VS Code project.
    const cursor = this.transcript(file, true);
    const { sessionId, turnId, at } = event;
    cursor.hooks.push({ event: event.event, sessionId, turnId, at });
    if (cursor.hooks.length > BATCH) cursor.hooks.shift();
    cursor.lastEvent = Math.max(at, cursor.lastEvent || 0);
    cursor.changed = true;
  }
  transcript(file, fromHook = false) {
    const existing = this.transcripts.get(file);
    if (existing) return existing;
    if (this.transcripts.size >= 64) {
      const idle = [...this.transcripts].find(
        ([, cursor]) => !cursor.pending.size && !cursor.hooks.length,
      )?.[0];
      if (!idle && !fromHook) return null;
      this.transcripts.delete(idle ?? this.transcripts.keys().next().value);
    }
    const cursor = { hooks: [], pending: new Map(), terminals: new Map() };
    this.transcripts.set(file, cursor);
    return cursor;
  }
  accept(cursor, event) {
    if (this.closed || event.sessionId !== cursor.sessionId) return;
    const { turnId } = event;
    if (event.event !== 'SessionStart') {
      if (!turnId || (!startsTurn(event.event) && !cursor.pending.has(turnId))) return;
      cursor.pending.set(turnId, event.at);
      if (cursor.pending.size > BATCH) cursor.pending.delete(cursor.pending.keys().next().value);
    }
    this.updated = true;
    this.onEvent(event);
  }
  async readTranscript(file, cursor) {
    let handle;
    try {
      const real = await fsp.realpath(file);
      const home = await fsp.realpath(this.home);
      if (
        !['sessions', 'archived_sessions'].some((folder) =>
          contained(path.join(home, folder), real),
        )
      )
        return;
      handle = await fsp.open(file, READ_ONLY);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid()) return;
      const identity = stat.dev + ':' + stat.ino;
      if (cursor.identity !== identity || cursor.offset > stat.size) {
        const header = Buffer.alloc(Math.min(64 * 1024, stat.size));
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const end = header.subarray(0, bytesRead).indexOf(10);
        if (end < 0) return;
        const meta = JSON.parse(header.subarray(0, end).toString('utf8'));
        const sessionId = meta.payload?.session_id || meta.payload?.id;
        const cwd = meta.payload?.cwd;
        const workspace =
          meta.type === 'session_meta' &&
          identifier(sessionId) &&
          meta.payload.source === 'vscode' &&
          typeof cwd === 'string' &&
          path.isAbsolute(cwd)
            ? await fsp.realpath(cwd).catch(() => null)
            : null;
        if (workspace !== this.project || cursor.sessionId !== sessionId) cursor.pending.clear();
        cursor.identity = identity;
        cursor.sessionId = workspace === this.project ? sessionId : null;
        cursor.terminals.clear();
        cursor.offset = Math.max(end + 1, stat.size - MAX_LINE);
        cursor.remainder = Buffer.alloc(0);
        cursor.skipLine = false;
        if (cursor.sessionId && cursor.offset > end + 1) {
          const previous = Buffer.alloc(1);
          await handle.read(previous, 0, 1, cursor.offset - 1);
          cursor.skipLine = previous[0] !== 10;
        }
      }
      if (this.closed) return;
      for (const event of cursor.hooks) this.accept(cursor, event);
      cursor.hooks.length = 0;
      if (!cursor.sessionId) return;
      const bytes = Math.min(CHUNK, stat.size - cursor.offset);
      if (!bytes) return;
      const buffer = Buffer.alloc(bytes);
      const { bytesRead } = await handle.read(buffer, 0, bytes, cursor.offset);
      cursor.offset += bytesRead;
      const data = Buffer.concat([cursor.remainder, buffer.subarray(0, bytesRead)]);
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        if (!cursor.skipLine && end - start <= MAX_LINE)
          this.readRecord(data.subarray(start, end), cursor);
        cursor.skipLine = false;
        start = end + 1;
      }
      cursor.remainder = data.subarray(start);
      if (cursor.remainder.length > MAX_LINE || cursor.skipLine) {
        cursor.remainder = Buffer.alloc(0);
        cursor.skipLine = true;
      }
      return bytesRead > 0 && cursor.offset < stat.size;
    } catch {
      // Session files can be delayed, moved, truncated or unavailable.
    } finally {
      await handle?.close();
    }
  }
  readRecord(line, cursor) {
    try {
      const record = JSON.parse(line.toString('utf8'));
      const payload = record.payload;
      if (this.closed || record.type !== 'event_msg' || !payload) return;
      const turnId = payload.turn_id || payload.root_turn_id;
      const at = Date.parse(record.timestamp);
      if (!identifier(turnId) || !Number.isFinite(at)) return;
      if (payload.type === 'task_started' || payload.type === 'turn_started') {
        if (
          at >= this.startedAt &&
          at <= Date.now() + 5000 &&
          !cursor.pending.has(turnId) &&
          !cursor.terminals.has(turnId)
        ) {
          this.accept(cursor, {
            event: 'TranscriptTurnStarted',
            sessionId: cursor.sessionId,
            turnId,
            at,
          });
        }
        return;
      }
      if (!['task_complete', 'turn_complete', 'turn_aborted'].includes(payload.type)) return;
      cursor.terminals.set(turnId, {
        payload: { type: payload.type, turn_id: turnId, failed: Boolean(payload.error) },
        at,
      });
      if (cursor.terminals.size > BATCH)
        cursor.terminals.delete(cursor.terminals.keys().next().value);
    } catch {
      // Discard malformed lines. Keep only terminal metadata.
    }
  }
  async prune(names, now) {
    const maxAge = names.length > 768 ? 30000 : RETAIN_MS;
    let removed = 0;
    for (const name of names) {
      if (this.closed || removed >= BATCH) return;
      const isReceiver = RECEIVER_NAME.test(name) || RECEIVER_TEMP.test(name);
      if (!isReceiver && !/^event-[0-9]+-[a-f0-9-]+\.json(?:\.tmp)?$/.test(name)) continue;
      const file = path.join(this.root, name);
      if (file === this.receiver) continue;
      try {
        const stat = await fsp.lstat(file);
        if (
          stat.isFile() &&
          stat.uid === process.getuid() &&
          now - stat.mtimeMs > (isReceiver ? 30000 : maxAge)
        ) {
          await fsp.unlink(file);
          removed++;
        }
      } catch {
        // Another receiver can prune concurrently.
      }
    }
  }
  dispose() {
    this.closed = true;
    clearTimeout(this.timer);
    this.watcher?.close();
    this.sessionWatcher?.close();
    try {
      fs.unlinkSync(this.receiver);
    } catch {
      // The receiver is already absent or its lease will expire.
    }
  }
}
module.exports = { ActivityEvents };
