'use strict';
const STALE_MS = 2 * 60 * 1000;
const MAX_TURNS = 128;
const TERMINAL_PHASES = new Set(['finished', 'failed', 'interrupted']);
const keyOf = (sessionId, turnId) => sessionId + '\0' + turnId;
const startsTurn = (event) =>
  event === 'UserPromptSubmit' || event === 'PreModelRequest' || event === 'TranscriptTurnStarted';

function evictionCandidate(turns) {
  let oldestUnread;
  for (const turn of turns.values()) {
    if (!turn.terminal) continue;
    if (!turn.unread) return turn;
    // Turns can finish in a different order than they started.
    if (!oldestUnread || turn.at < oldestUnread.at) oldestUnread = turn;
  }
  // Only drop the first live turn when every slot is live.
  return oldestUnread ?? turns.values().next().value;
}

class ActivityState {
  constructor(saved = []) {
    this.turns = new Map();
    this.connected = false;
    for (const turn of Array.isArray(saved) ? saved : []) {
      if (
        turn?.terminal === true &&
        turn.unread === true &&
        typeof turn.sessionId === 'string' &&
        typeof turn.turnId === 'string' &&
        Number.isFinite(turn.at) &&
        TERMINAL_PHASES.has(turn.phase)
      )
        this.add({ ...turn, restored: true });
    }
  }
  add(turn) {
    this.turns.set(keyOf(turn.sessionId, turn.turnId), turn);
    if (this.turns.size <= MAX_TURNS) return;
    const evicted = evictionCandidate(this.turns);
    this.turns.delete(keyOf(evicted.sessionId, evicted.turnId));
    return evicted;
  }
  accept(event) {
    if (event.event === 'SessionStart') {
      this.connected = true;
      return;
    }
    if (!event.turnId || event.event === 'PermissionRequest') return;
    const turn = this.turns.get(keyOf(event.sessionId, event.turnId));
    if (!turn) {
      if (!startsTurn(event.event)) return;
      this.connected = true;
      return this.add({
        sessionId: event.sessionId,
        turnId: event.turnId,
        at: event.at,
        phase: 'working',
      });
    }
    if (turn.terminal || event.at < turn.at || turn.phase === 'stopping') return;
    if (event.event === 'Interrupt') turn.phase = 'stopping';
    else if (event.event === 'Stop') turn.phase = 'checking';
    else if (event.event === 'PreModelRequest') turn.phase = 'working';
    else if (turn.phase !== 'working') return;
    turn.at = event.at;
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
    const working = fresh.some((turn) => turn.phase === 'working');
    const unread = turns.filter((turn) => turn.unread);
    const latest = unread.filter((turn) => !turn.restored).sort((a, b) => b.at - a.at)[0];
    const stale = live.some((turn) => !latest || turn.at >= latest.at);
    const phase = working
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
module.exports = { ActivityState, STALE_MS, startsTurn };
