'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { EVENTS, privateDirectory, projectSpool, hash } = require('./activity-helper');
const release = require('../package.json').version;

const OWNER = 'tloureiro.codex-activity-status/project-hooks/v1';
const HOOK_LABELS = {
  SessionStart: 'Codex Activity — session started',
  UserPromptSubmit: 'Codex Activity — prompt submitted',
  PreToolUse: 'Codex Activity — tool starting',
  PermissionRequest: 'Codex Activity — permission requested',
  PostToolUse: 'Codex Activity — tool finished',
  Stop: 'Codex Activity — turn stopped; check completion',
  Interrupt: 'Codex Activity — turn interrupted',
  PreModelRequest: 'Codex Activity — model request starting',
};
const LEGACY_IGNORE = '# Codex Activity (local installation)\n/hooks.json\n/codex-activity/\n';
const IGNORE = LEGACY_IGNORE + '/.gitignore\n';
const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
function hookDefinitions(node, helper, global = false) {
  const command = `${quote(node)} ${quote(helper)}${global ? ' --global' : ''} >/dev/null 2>&1 || :`;
  return Object.fromEntries(
    [...EVENTS].map((event) => [
      event,
      [
        {
          hooks: [
            {
              type: 'command',
              command,
              statusMessage: global
                ? HOOK_LABELS[event].replace(' —', ' (global) —')
                : HOOK_LABELS[event],
              async: true,
              timeout: 1,
            },
          ],
        },
      ],
    ]),
  );
}
function read(file) {
  let fd;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error('Project integration files must be regular files under 1 MiB.');
    const bytes = Buffer.alloc(stat.size);
    const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, length).toString('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function atomic(file, text, mode = 0o600, { createOnly = false } = {}) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, text, { mode, flag: 'wx' });
    if (createOnly) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* Already published. */
    }
  }
}
function newerRelease(candidate, installed) {
  const stable = /^\d+\.\d+\.\d+$/;
  if (typeof installed !== 'string' || !stable.test(candidate) || !stable.test(installed))
    return false;
  const next = candidate.split('.').map(Number);
  const previous = installed.split('.').map(Number);
  const difference = next.findIndex((value, index) => value !== previous[index]);
  return difference !== -1 && next[difference] > previous[difference];
}
function runtimePath(project, tmp = os.tmpdir()) {
  const parent = path.join(tmp, 'codex-activity-' + process.getuid());
  return projectSpool(parent, project);
}
function createProjectSpool(parent, project) {
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!privateDirectory(parent)) throw new Error('Unsafe activity storage directory.');
  const root = projectSpool(parent, project);
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  if (!privateDirectory(root)) throw new Error('Unsafe project activity storage.');
  return root;
}
function runtimeRoot(project, tmp) {
  return createProjectSpool(path.dirname(runtimePath(project, tmp)), project);
}
function withInstallationLock(lock, action, busy) {
  const fd = fs.openSync(
    lock,
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    0o600,
  );
  try {
    // macOS lockf locks the inherited open file description until it is closed.
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw new Error('Unsafe hook installation lock.');
    const result = spawnSync('/usr/bin/lockf', ['-s', '-t', '0', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    });
    if (result.status === 75) throw busy;
    if (result.status !== 0) throw new Error('Could not lock the hook installation.');
    return action();
  } finally {
    fs.closeSync(fd);
  }
}
async function resolveNode(configured = '', installed) {
  const candidates = configured
    ? [configured]
    : [
        installed,
        '/opt/homebrew/bin/node',
        '/usr/local/bin/node',
        ...(process.env.PATH || '')
          .split(path.delimiter)
          .filter(Boolean)
          .map((directory) => path.join(directory, 'node')),
      ];
  for (const candidate of [...new Set(candidates)]) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const version = await new Promise((resolve, reject) =>
        execFile(
          candidate,
          ['--version'],
          {
            timeout: 2000,
            maxBuffer: 1024,
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
        ),
      );
      if (/^v(\d+)\./.test(version) && Number(version.slice(1).split('.')[0]) >= 18)
        return candidate;
    } catch {
      /* Try another independently installed Node runtime. */
    }
  }
  throw new Error(
    'Node.js 18+ is required for the project helper. Install Node or set codexActivity.nodePath.',
  );
}

class ProjectHooks {
  constructor(project, extensionPath, options = {}) {
    this.project = fs.realpathSync(project);
    this.source = path.join(extensionPath, 'src/activity-helper.js');
    this.release = options.release || release;
    this.codex = path.join(this.project, '.codex');
    this.directory = path.join(this.codex, 'codex-activity');
    this.hooksFile = path.join(this.codex, 'hooks.json');
    this.ignoreFile = path.join(this.codex, '.gitignore');
    this.manifestFile = path.join(this.directory, 'installation.json');
    this.helperFile = path.join(this.directory, 'observer.js');
    this.legacyConfig = path.join(this.directory, 'observer-config.json');
    this.tmp = options.tmp;
  }
  snapshot() {
    if (fs.realpathSync(this.project) !== this.project)
      throw new Error('The project path changed. Reopen it to review its hook installation.');
    for (const directory of [this.codex, this.directory]) {
      try {
        if (!fs.lstatSync(directory).isDirectory())
          throw new Error('Project integration paths must be ordinary directories.');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return Object.fromEntries(
      [this.hooksFile, this.ignoreFile, this.manifestFile, this.helperFile, this.legacyConfig].map(
        (file) => [file, read(file)],
      ),
    );
  }
  status(preferredNode = '') {
    try {
      return this.inspect(this.snapshot(), preferredNode);
    } catch (error) {
      return { code: 'conflict', detail: error.message };
    }
  }
  inspect(files, preferredNode = '', bundledHelper) {
    const hooks = files[this.hooksFile];
    const hasHooks = hooks !== null;
    const installed = files[this.manifestFile];
    if (!installed) {
      const orphaned = [this.helperFile, this.legacyConfig].some((file) => files[file] !== null);
      return hooks === null && !orphaned
        ? { code: 'setup', detail: 'Enable activity for this project.' }
        : {
            code: 'conflict',
            hasHooks,
            detail:
              hooks !== null
                ? 'This project already has hooks.json. It has been left unchanged.'
                : 'Local helper files have no ownership manifest. Review them manually; no files were changed.',
          };
    }
    const manifest = JSON.parse(installed);
    if (
      manifest?.owner !== OWNER ||
      typeof manifest.project !== 'string' ||
      !path.isAbsolute(manifest.project) ||
      typeof manifest.node !== 'string' ||
      !path.isAbsolute(manifest.node) ||
      typeof manifest.root !== 'string' ||
      !['hooksHash', 'helperHash'].every((key) => /^[a-f0-9]{64}$/.test(manifest[key])) ||
      (manifest.schema !== 1 && !/^[a-f0-9]{64}$/.test(manifest.configHash))
    )
      return {
        code: 'conflict',
        hasHooks,
        detail: 'Unrecognized project integration. No files were changed.',
      };
    const matches = (data, key) =>
      data === null || [manifest[key], manifest.previous?.[key]].includes(hash(data));
    if (!matches(hooks, 'hooksHash'))
      return {
        code: 'conflict',
        hasHooks,
        detail:
          'The project hooks were edited. Automatic updates are paused to preserve your changes.',
      };
    const helper = files[this.helperFile];
    const config = files[this.legacyConfig];
    if (!matches(helper, 'helperHash') || !matches(config, 'configHash'))
      return {
        code: 'conflict',
        hasHooks,
        detail:
          'The local helper was edited. Automatic updates are paused to preserve your changes.',
      };
    const root = runtimePath(this.project, this.tmp);
    const expectedConfig = JSON.stringify({ schema: 1, project: this.project, root });
    const configReady = manifest.schema === 1 ? config === null : config === expectedConfig;
    const sameEnvironment =
      manifest.project === this.project &&
      hasHooks &&
      configReady &&
      manifest.root === root &&
      executable(manifest.node);
    const ready = sameEnvironment && !manifest.previous && helper !== null;
    const declarationsMatch = hooks === this.configuration(manifest.node);
    const ignore = files[this.ignoreFile] || '';
    const source = bundledHelper ?? fs.readFileSync(this.source, 'utf8');
    const maintenance = this.helperMaintenance(
      manifest,
      helper,
      source,
      sameEnvironment && declarationsMatch && ignore.endsWith(IGNORE),
    );
    const updateAvailable =
      !ready ||
      manifest.schema !== 1 ||
      !declarationsMatch ||
      helper !== source ||
      !ignore.includes(IGNORE) ||
      Boolean(preferredNode && preferredNode !== manifest.node);
    return {
      code: ready ? 'installed' : 'update',
      hasHooks,
      updateAvailable,
      maintenance,
      detail: ready
        ? updateAvailable
          ? 'Hooks are installed. A project update is available.'
          : 'Project hooks are installed.'
        : !hasHooks
          ? 'Project hooks are missing. Review setup to reinstall them.'
          : 'Review the project installation to restore monitoring.',
      manifest,
    };
  }
  helperMaintenance(manifest, helper, source, currentRegistration) {
    if (!currentRegistration || manifest.schema !== 1) return;
    if (
      manifest.previous &&
      (manifest.maintainHelper !== true ||
        manifest.previous.helperMaintenance !== true ||
        !/^[a-f0-9]{64}$/.test(manifest.previous.helperHash))
    )
      return;
    const shippedHash = hash(source);
    if (shippedHash === manifest.helperHash) {
      if (helper === null) return 'restore';
      if (manifest.previous) return 'finish';
      return;
    }
    if (manifest.maintainHelper === true && newerRelease(this.release, manifest.helperRelease))
      return 'upgrade';
    if (manifest.previous && helper !== null && hash(helper) === manifest.helperHash)
      return 'finish';
  }
  maintain(preferredNode) {
    const initial = this.status(preferredNode);
    if (!initial.maintenance) return initial;
    // Reinspect under the same lock used for explicit setup and removal.
    return this.withLock(() => {
      const files = this.snapshot();
      const source = fs.readFileSync(this.source, 'utf8');
      const status = this.inspect(files, preferredNode, source);
      if (!status.maintenance) return status;
      const { previous, ...manifest } = status.manifest;
      const installed = files[this.helperFile];
      const shippedHash = hash(source);
      const operation = status.maintenance;
      if (operation === 'upgrade') {
        const helperHash =
          installed === null ? previous?.helperHash || manifest.helperHash : hash(installed);
        manifest.helperHash = shippedHash;
        manifest.helperRelease = this.release;
        atomic(
          this.manifestFile,
          JSON.stringify(
            {
              ...manifest,
              previous: { helperHash, helperMaintenance: true },
            },
            null,
            2,
          ) + '\n',
        );
      }
      if (installed === null || hash(installed) !== manifest.helperHash) {
        if (shippedHash !== manifest.helperHash || read(this.helperFile) !== installed)
          throw new Error('The local observer changed during background maintenance.');
        atomic(this.helperFile, source, 0o600, { createOnly: installed === null });
      }
      if (previous || operation === 'upgrade')
        atomic(this.manifestFile, JSON.stringify(manifest, null, 2) + '\n');
      return this.status(preferredNode);
    });
  }
  configuration(node) {
    const hooks = {
      description: OWNER,
      hooks: hookDefinitions(node, this.helperFile),
    };
    return JSON.stringify(hooks, null, 2) + '\n';
  }
  plan(node, { maintainHelper = false } = {}) {
    const beforeFiles = this.snapshot();
    const status = this.inspect(beforeFiles);
    if (status.code === 'conflict') throw new Error(status.detail);
    return { node, hooks: this.configuration(node), beforeFiles, status, maintainHelper };
  }
  check(plan) {
    if (!isDeepStrictEqual(this.snapshot(), plan.beforeFiles))
      throw new Error('Project files changed during confirmation. Review setup again.');
  }
  withLock(action) {
    const root = runtimeRoot(this.project, this.tmp);
    return withInstallationLock(
      path.join(root, 'installation.lock'),
      () => action(root),
      Object.assign(
        new Error('Another window is changing these project hooks. Review the project again.'),
        { code: 'PROJECT_HOOKS_BUSY' },
      ),
    );
  }
  install(plan) {
    return this.withLock((root) => this.writeInstallation(plan, root));
  }
  writeInstallation(plan, root) {
    this.check(plan);
    if (!executable(plan.node))
      throw new Error('The selected Node executable is no longer available. Review setup again.');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const helper = fs.readFileSync(this.source, 'utf8');
    const current = plan.beforeFiles;
    const ignore = current[this.ignoreFile];
    const ignoreOwned =
      ignore === null || plan.status.manifest?.ignoreOwnedHash === hash(ignore ?? '');
    const manifest = {
      owner: OWNER,
      schema: 1,
      project: this.project,
      root,
      node: plan.node,
      hooksHash: hash(plan.hooks),
      helperHash: hash(helper),
      ...(plan.maintainHelper ? { maintainHelper: true, helperRelease: this.release } : {}),
      ...(ignoreOwned ? { ignoreOwnedHash: hash(IGNORE) } : {}),
      installedAt: new Date().toISOString(),
    };
    // Keep both sets of hashes until the last write so an interrupted update
    // can distinguish files from either version from subsequent user edits.
    const previous = {};
    for (const [key, file] of [
      ['hooksHash', this.hooksFile],
      ['helperHash', this.helperFile],
      ['configHash', this.legacyConfig],
    ]) {
      const text = current[file];
      if (text !== null) previous[key] = hash(text);
    }
    atomic(this.manifestFile, JSON.stringify({ ...manifest, previous }, null, 2) + '\n');
    const nextIgnore = (ignore || '').includes(IGNORE)
      ? ignore
      : ignore?.includes(LEGACY_IGNORE)
        ? ignore.replace(LEGACY_IGNORE, IGNORE)
        : (ignore || '') + (ignore && !ignore.endsWith('\n') ? '\n' : '') + IGNORE;
    if (nextIgnore !== ignore)
      atomic(
        this.ignoreFile,
        nextIgnore,
        ignore === null ? 0o644 : fs.lstatSync(this.ignoreFile).mode & 0o777,
      );
    if (current[this.helperFile] !== helper) atomic(this.helperFile, helper);
    if (current[this.legacyConfig] !== null) fs.unlinkSync(this.legacyConfig);
    if (plan.hooks !== read(this.hooksFile)) atomic(this.hooksFile, plan.hooks);
    atomic(this.manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  }
  removalPlan() {
    const beforeFiles = this.snapshot();
    const { manifest } = this.inspect(beforeFiles);
    if (!manifest)
      throw new Error(
        'Cannot remove edited or unrecognized project hooks automatically. Open the hook file to review it.',
      );
    return { beforeFiles, ignoreOwnedHash: manifest.ignoreOwnedHash };
  }
  remove(plan = this.removalPlan()) {
    this.withLock(() => this.removeInstallation(plan));
  }
  removeInstallation(plan) {
    this.check(plan);
    // Unregister before removing the helper. Never remove somebody else's edits.
    if (read(this.hooksFile) !== null) fs.unlinkSync(this.hooksFile);
    for (const file of [this.helperFile, this.legacyConfig]) {
      if (read(file) !== null) fs.unlinkSync(file);
    }
    fs.unlinkSync(this.manifestFile);
    try {
      fs.rmdirSync(this.directory);
    } catch {
      return; // Keep ignore rules when unknown files remain.
    }
    const ignore = read(this.ignoreFile);
    if (ignore !== null && hash(ignore) === plan.ignoreOwnedHash) fs.unlinkSync(this.ignoreFile);
  }
}
function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
module.exports = {
  ProjectHooks,
  resolveNode,
  runtimeRoot,
  createProjectSpool,
  hookDefinitions,
  withInstallationLock,
  atomic,
  executable,
  IGNORE,
  hash,
};
