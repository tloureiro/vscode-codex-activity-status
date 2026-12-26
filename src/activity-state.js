'use strict';
const STALE_MS = 2 * 60 * 1000;
const MAX_TURNS = 128;
const MAX_TOOLS = 256;
const TERMINAL_PHASES = new Set(['finished', 'failed', 'interrupted']);
const keyOf = (sessionId, turnId) => sessionId + '\0' + turnId;
const remember = (map, id, value) => {
  map.set(id, value);
  if (map.size > MAX_TOOLS) map.delete(map.keys().next().value);
};

class ActivityState {
  constructor(saved = []) {
    this.turns = new Map();
    this.connected = false;
    for (const turn of (Array.isArray(saved) ? saved : []).slice(-MAX_TURNS)) {
      if (
        turn?.terminal === true &&
        turn.unread === true &&
        typeof turn.sessionId === 'string' &&
        typeof turn.turnId === 'string' &&
        Number.isFinite(turn.at) &&
        TERMINAL_PHASES.has(turn.phase)
      )
        this.turns.set(keyOf(turn.sessionId, turn.turnId), { ...turn, restored: true });
    }
  }
  accept(event) {
    this.connected = true;
    if (!event.turnId) return;
    const key = keyOf(event.sessionId, event.turnId);
    let turn = this.turns.get(key);
    if (!turn) {
      turn = {
        sessionId: event.sessionId,
        turnId: event.turnId,
        at: event.at,
        phase: 'working',
        toolStarts: new Map(),
        toolEnds: new Set(),
        questions: new Map(),
        permissions: new Map(),
      };
      this.turns.set(key, turn);
      if (this.turns.size > MAX_TURNS) {
        const entries = [...this.turns];
        const evict =
          entries.find(([, value]) => value.terminal && !value.unread) ||
          entries.find(([, value]) => !value.unread) ||
          entries[0];
        this.turns.delete(evict[0]);
      }
    }
    if (turn.terminal) return;
    const { at, toolName, toolUseId } = event;
    const startingTool = event.event === 'PreToolUse' && toolUseId && !turn.toolEnds.has(toolUseId);
    if (
      turn.phase === 'checking' &&
      at >= turn.at &&
      (event.event === 'PreModelRequest' || (startingTool && !turn.toolStarts.has(toolUseId)))
    )
      turn.phase = 'working';
    if (event.event === 'PostToolUse') {
      if (toolUseId) {
        turn.toolEnds.add(toolUseId);
        if (turn.toolEnds.size > MAX_TOOLS)
          turn.toolEnds.delete(turn.toolEnds.values().next().value);
        turn.toolStarts.delete(toolUseId);
        turn.questions.delete(toolUseId);
      }
      if (
        toolName &&
        at >= (turn.permissions.get(toolName) ?? Infinity) &&
        ![...turn.toolStarts.values()].includes(toolName)
      )
        turn.permissions.delete(toolName);
    } else if (turn.phase === 'working' && startingTool) {
      remember(turn.toolStarts, toolUseId, toolName);
      if (toolName === 'request_user_input') remember(turn.questions, toolUseId, at);
    } else if (turn.phase === 'working' && event.event === 'PermissionRequest' && toolName) {
      remember(turn.permissions, toolName, Math.max(at, turn.permissions.get(toolName) || 0));
    }
    if (at < turn.at) return;
    turn.at = at;
    if (event.event === 'Interrupt' || (event.event === 'Stop' && turn.phase !== 'stopping')) {
      turn.phase = event.event === 'Interrupt' ? 'stopping' : 'checking';
      turn.questions.clear();
      turn.permissions.clear();
    }
  }
  terminal(sessionId, payload, at, unread = true) {
    const turnId = payload.turn_id || payload.root_turn_id;
    const key = keyOf(sessionId, turnId);
    const turn = this.turns.get(key);
    if (!turn || turn.terminal) return false;
    this.turns.set(key, {
      sessionId,
      turnId,
      terminal: true,
      at: Number.isFinite(at) ? at : turn.at,
      phase: payload.failed
        ? 'failed'
        : payload.type === 'turn_aborted'
          ? 'interrupted'
          : 'finished',
      unread,
    });
    return true;
  }
  resetLive() {
    this.connected = false;
    for (const [key, turn] of this.turns) if (!turn.terminal) this.turns.delete(key);
  }
  acknowledge(sessionId = null) {
    let changed = false;
    for (const turn of this.turns.values()) {
      if (turn.unread && (!sessionId || turn.sessionId === sessionId)) {
        turn.unread = false;
        changed = true;
      }
    }
    return changed;
  }
  summary(now = Date.now(), sessionId = null) {
    const turns = [...this.turns.values()].filter(
      (turn) => !sessionId || turn.sessionId === sessionId,
    );
    const live = turns.filter((turn) => !turn.terminal);
    const fresh = live.filter((turn) => now - turn.at < STALE_MS);
    const working = fresh.filter((turn) => turn.phase === 'working');
    const attention = working.some((turn) =>
      [...turn.permissions.values(), ...turn.questions.values()].some((at) => now - at < STALE_MS),
    );
    const unread = turns.filter((turn) => turn.unread);
    const latest = unread.filter((turn) => !turn.restored).sort((a, b) => b.at - a.at)[0];
    const stale = live.some((turn) => !latest || turn.at >= latest.at);
    const phase = attention
      ? 'attention'
      : working.length
        ? 'working'
        : fresh.length
          ? 'checking'
          : stale
            ? 'unknown'
            : latest && now - latest.at < STALE_MS
              ? latest.phase
              : 'idle';
    return {
      state: phase,
      unread: unread.length,
      conversations: new Set(turns.map((turn) => turn.sessionId)).size,
      connected: this.connected,
    };
  }
  sessions() {
    const recent = [...this.turns.values()].sort((a, b) => b.at - a.at);
    return [...new Set(recent.map((turn) => turn.sessionId))];
  }
  serialize() {
    return [...this.turns.values()]
      .filter((turn) => turn.unread)
      .map(({ sessionId, turnId, at, phase }) => ({
        sessionId,
        turnId,
        at,
        phase,
        terminal: true,
        unread: true,
      }));
  }
}
module.exports = { ActivityState, STALE_MS };
