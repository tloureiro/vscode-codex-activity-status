'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomic } = require('./project-hooks');

const START = '# BEGIN codex-completion notifier';
const END = '# END codex-completion notifier';
// Cleanup signatures only. They are never used to observe current Codex activity.
const LEGACY_START = '# BEGIN codex-activity-status completion notifier';
const LEGACY_END = '# END codex-activity-status completion notifier';

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function codexHome(env = process.env) {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(os.homedir(), '.codex');
}

function markerPattern(start, end) {
  return new RegExp(
    `^[ \\t]*${escapeRegex(start)}[\\s\\S]*?[ \\t]*${escapeRegex(end)}[ \\t]*(?:\\n{1,2}|$)`,
    'gm',
  );
}

function removeOwnedNotify(text) {
  const cleaned = text
    .replace(markerPattern(START, END), '')
    .replace(markerPattern(LEGACY_START, LEGACY_END), '');
  checkTomlEdit(text, cleaned);
  return cleaned;
}

function tableSegments(text) {
  const headers = [...text.matchAll(/^[ \t]*(\[{1,2}[^\n]+\]{1,2})[ \t]*(?:\n|$)/gm)];
  return headers.map((match, index) => ({
    header: match[1].replace(/\s/g, ''),
    start: match.index,
    end: headers[index + 1]?.index ?? text.length,
    body: text.slice(match.index, headers[index + 1]?.index ?? text.length),
  }));
}

function isLegacyHookCommand(command) {
  return (
    /(?:^|[/'"\s])codex-activity-helper(?=$|['"\s])/i.test(command) ||
    /\/tloureiro\.codex-activity-status(?:-[^/'"\s]+)?\//i.test(command)
  );
}

function commandFromSegment(segment) {
  const match = /^[ \t]*command[ \t]*=[ \t]*(["'])(.*?)\1[ \t]*$/m.exec(segment.body);
  return match?.[2] || '';
}

function removeLegacyTomlHooks(text) {
  const segments = tableSegments(text);
  const remove = new Set();
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const eventMatch = /^\[\[hooks\.([^.\]]+)\.hooks\]\]$/.exec(segment.header);
    if (!eventMatch) continue;
    const command = commandFromSegment(segment);
    if (!command || !isLegacyHookCommand(command)) continue;
    remove.add(index);
    const groupHeader = `[[hooks.${eventMatch[1]}]]`;
    let group = index - 1;
    while (group >= 0 && segments[group].header !== groupHeader) group--;
    if (group >= 0) {
      const nextGroup = segments.findIndex(
        (candidate, candidateIndex) => candidateIndex > group && candidate.header === groupHeader,
      );
      const end = nextGroup < 0 ? segments.length : nextGroup;
      const remainingHandler = segments.some(
        (candidate, candidateIndex) =>
          candidateIndex > group &&
          candidateIndex < end &&
          candidate.header === segment.header &&
          !remove.has(candidateIndex),
      );
      if (!remainingHandler) remove.add(group);
    }
  }
  if (!remove.size) return { text, removed: [] };
  const removed = [...remove].map((index) => commandFromSegment(segments[index])).filter(Boolean);
  let output = '';
  let cursor = 0;
  for (let index = 0; index < segments.length; index++) {
    output += text.slice(cursor, segments[index].start);
    if (!remove.has(index)) output += text.slice(segments[index].start, segments[index].end);
    cursor = segments[index].end;
  }
  output += text.slice(cursor);
  checkTomlEdit(text, output);
  return { text: output, removed: [...new Set(removed)] };
}

function checkTomlEdit(original, updated) {
  if (updated !== original && /"{3}|'{3}/.test(original))
    throw new Error(
      'Legacy TOML cleanup needs manual review when config.toml contains multiline strings.',
    );
}

function removeLegacyJsonHooks(text) {
  const data = JSON.parse(text);
  const removed = [];
  if (!data?.hooks || typeof data.hooks !== 'object') return { text, removed };
  for (const [event, groups] of Object.entries(data.hooks)) {
    if (!Array.isArray(groups)) continue;
    const cleaned = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [group];
      const hooks = group.hooks.filter((hook) => {
        if (typeof hook?.command !== 'string' || !isLegacyHookCommand(hook.command)) return true;
        removed.push(hook.command);
        return false;
      });
      if (hooks.length === group.hooks.length) return [group];
      return hooks.length ? [{ ...group, hooks }] : [];
    });
    if (!cleaned.length && groups.length) delete data.hooks[event];
    else data.hooks[event] = cleaned;
  }
  return { text: removed.length ? JSON.stringify(data, null, 2) + '\n' : text, removed };
}

function atomicWrite(file, text) {
  atomic(file, text, fs.lstatSync(file).mode & 0o777);
}

class LegacyCleanup {
  constructor(vscode, context, options = {}) {
    this.vscode = vscode;
    this.context = context;
    this.directory = context.globalStorageUri.fsPath;
    this.launcher = path.join(this.directory, 'codex-completion-notify');
    this.notifier = path.join(this.directory, 'notifier.js');
    const home = options.codexHome || codexHome();
    this.config = path.join(home, 'config.toml');
    this.hooksJson = path.join(home, 'hooks.json');
  }
  snapshot(targets) {
    return targets.map((file) => {
      for (const candidate of [path.dirname(file), file]) {
        try {
          if (fs.lstatSync(candidate).isSymbolicLink())
            throw new Error('Legacy cleanup paths must not be symlinks.');
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 1024 * 1024)
          throw new Error('Legacy cleanup expects ordinary files under 1 MiB.');
        return [file, fs.readFileSync(file, 'utf8')];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [file, null];
      }
    });
  }
  plan() {
    const saved = this.context.globalState.get('bridge');
    const executable = this.vscode.workspace
      .getConfiguration('chatgpt')
      .inspect('cliExecutable')?.globalValue;
    const proxy = path.join(this.directory, 'codex-activity-proxy');
    const ownedLauncher =
      executable === proxy ||
      (typeof executable === 'string' &&
        executable === saved?.launcher &&
        path.dirname(executable) === this.directory);
    const helpers = new Set([this.launcher, this.notifier, proxy]);
    if (typeof saved?.launcher === 'string' && path.dirname(saved.launcher) === this.directory)
      helpers.add(saved.launcher);
    const before = this.snapshot([this.config, this.hooksJson, ...helpers]);
    const [[, config], [, json]] = before;
    const original = config ?? '';
    const withoutNotify = removeOwnedNotify(original);
    const notify = withoutNotify !== original;
    const toml = removeLegacyTomlHooks(withoutNotify);
    const jsonHooks = json === null ? null : removeLegacyJsonHooks(json);
    const hooks = [...new Set([...toml.removed, ...(jsonHooks?.removed || [])])];
    const artifacts = before
      .filter(([file, text]) => helpers.has(file) && text !== null)
      .map(([file]) => file);
    return {
      before,
      executable,
      saved,
      ownedLauncher,
      hooks,
      artifacts,
      changes: [
        ...(toml.text !== original ? [[this.config, toml.text]] : []),
        ...(jsonHooks?.removed.length ? [[this.hooksJson, jsonHooks.text]] : []),
      ],
      needed: Boolean(notify || ownedLauncher || hooks.length || artifacts.length || saved),
      detail: `${hooks.length} legacy hook(s), ${notify ? 1 : 0} notify block, ${ownedLauncher ? 1 : 0} executable override, ${artifacts.length} old helper file(s).`,
    };
  }
  async remove(plan = this.plan()) {
    const current = this.plan();
    const changed = () =>
      new Error('Legacy integration changed during confirmation. Review legacy cleanup again.');
    if (JSON.stringify(current) !== JSON.stringify(plan)) throw changed();
    if (!plan.needed) return { proxy: false, hooks: [] };
    if (plan.ownedLauncher) {
      await this.vscode.workspace
        .getConfiguration('chatgpt')
        .update(
          'cliExecutable',
          plan.saved?.had ? plan.saved.previous : undefined,
          this.vscode.ConfigurationTarget.Global,
        );
      // VS Code saves the preference asynchronously. Recheck files before removing anything.
      const files = plan.before.map(([file]) => file);
      if (JSON.stringify(this.snapshot(files)) !== JSON.stringify(plan.before)) throw changed();
    }
    for (const [file, text] of plan.changes) atomicWrite(file, text);
    for (const file of plan.artifacts) fs.unlinkSync(file);
    if (plan.saved) await this.context.globalState.update('bridge', undefined);
    return { proxy: plan.ownedLauncher, hooks: plan.hooks };
  }
}

module.exports = {
  LegacyCleanup,
  removeOwnedNotify,
  removeLegacyTomlHooks,
  removeLegacyJsonHooks,
};
