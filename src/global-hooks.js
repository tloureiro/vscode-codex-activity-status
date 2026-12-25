'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { globalSpool, hash, privateDirectory } = require('./activity-helper');
const { atomic, executable, hookDefinitions, withInstallationLock } = require('./project-hooks');

const OWNER = 'tloureiro.codex-activity-status/user-hooks/v1';
const bundledHelper = path.join(__dirname, 'activity-helper.js');
const codexHome = (env = process.env) =>
  path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const isObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function read(file) {
  let fd;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 1024 * 1024)
      throw new Error('Expected a user-owned regular file under 1 MiB at ' + file);
    const buffer = Buffer.alloc(stat.size);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return { text: buffer.subarray(0, length).toString('utf8'), mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function installationFiles(home) {
  const directory = path.join(home, 'codex-activity-status');
  return {
    directory,
    registration: path.join(home, 'hooks.json'),
    receipt: path.join(directory, 'installation.json'),
    helper: path.join(directory, 'observer.js'),
  };
}

function readReceipt(file) {
  const record = read(file);
  if (!record) return null;
  const receipt = JSON.parse(record.text);
  const valid = (item) =>
    typeof item?.node === 'string' &&
    path.isAbsolute(item.node) &&
    /^[a-f0-9]{64}$/.test(item.helperHash);
  if (receipt?.owner !== OWNER || !valid(receipt) || (receipt.previous && !valid(receipt.previous)))
    throw new Error('Unrecognized global hook installation at ' + file);
  return receipt;
}

function globalHookStatus(home = codexHome()) {
  try {
    const canonical = fs.realpathSync(home);
    const files = installationFiles(canonical);
    if (!privateDirectory(files.directory)) return null;
    const receipt = readReceipt(files.receipt);
    if (!receipt || !executable(receipt.node)) return null;
    const config = read(files.registration);
    const helper = read(files.helper);
    if (!config || !helper || hash(helper.text) !== receipt.helperHash) return null;
    const hooks = JSON.parse(config.text)?.hooks;
    const expected = hookDefinitions(receipt.node, files.helper, true);
    if (
      !Object.entries(expected).every(
        ([event, [group]]) =>
          Array.isArray(hooks?.[event]) &&
          hooks[event].some((entry) => isDeepStrictEqual(entry, group)),
      )
    )
      return null;
    return { parent: globalSpool(canonical), codexHome: canonical };
  } catch {
    return null;
  }
}

function mergeHooks(config, definitions, ownedDefinitions, helper) {
  if (!isObject(config) || ('hooks' in config && !isObject(config.hooks)))
    throw new Error('Expected a hooks.json object containing a hooks object.');
  const hooks = config.hooks ?? {};
  const helperArgument = "'" + helper.replace(/'/g, "'\\''") + "'";
  for (const [event, [definition]] of Object.entries(definitions)) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups) || (event in hooks && hooks[event] === null))
      throw new Error(`Expected a hook group array for ${event}.`);
    const previous = ownedDefinitions.map((entry) => entry[event][0]);
    const matches = groups
      .map((group, index) => ({ group, index }))
      .filter(
        ({ group }) =>
          Array.isArray(group?.hooks) &&
          group.hooks.some(
            (handler) =>
              handler?.statusMessage === definition.hooks[0].statusMessage ||
              (typeof handler?.command === 'string' && handler.command.includes(helperArgument)),
          ),
      );
    if (
      matches.length > 1 ||
      matches.some(({ group }) => !previous.some((entry) => isDeepStrictEqual(entry, group)))
    )
      throw new Error(
        `The global ${event} hook has been edited or duplicated. Review its entry in hooks.json.`,
      );
    if (matches.length) groups[matches[0].index] = definition;
    else groups.push(definition);
    hooks[event] = groups;
  }
  return { ...config, hooks };
}

function installGlobalHooks(home = codexHome(), node = process.execPath) {
  if (process.platform !== 'darwin') throw new Error('Global Codex Activity hooks require macOS.');
  const runtime = fs.realpathSync(node);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const canonical = fs.realpathSync(home);
  if (fs.statSync(canonical).uid !== process.getuid())
    throw new Error('The Codex home must be owned by the current user.');
  const files = installationFiles(canonical);
  // Check the registration before preparing any extension-owned files.
  read(files.registration);
  fs.mkdirSync(files.directory, { recursive: true, mode: 0o700 });
  if (!privateDirectory(files.directory))
    throw new Error('Expected a private installation directory at ' + files.directory);
  return withInstallationLock(
    path.join(files.directory, 'installation.lock'),
    () => writeInstallation(files, runtime),
    new Error('Another installer is changing the global Codex Activity hooks. Run it again.'),
  );
}

function writeInstallation(files, node) {
  const receipt = readReceipt(files.receipt);
  const original = read(files.registration);
  const helper = read(files.helper);
  const originalHelperHash = helper && hash(helper.text);
  if (helper && ![receipt?.helperHash, receipt?.previous?.helperHash].includes(originalHelperHash))
    throw new Error('The global observer is edited or unowned. Review ' + files.helper);

  const config = original ? JSON.parse(original.text) : {};
  const previous = [receipt, receipt?.previous].filter(Boolean);
  const owned = previous.map((item) => hookDefinitions(item.node, files.helper, true));
  const next = hookDefinitions(node, files.helper, true);
  const merged = mergeHooks(structuredClone(config), next, owned, files.helper);
  const source = fs.readFileSync(bundledHelper, 'utf8');
  const expected = { owner: OWNER, node, helperHash: hash(source) };
  const registrationChanged = !isDeepStrictEqual(config, merged);
  if (isDeepStrictEqual(receipt, expected) && !registrationChanged && helper?.text === source)
    return { changed: false, file: files.registration };

  // Keep the observed prior command and helper hash recognizable if interrupted.
  const previousIndex = owned.findIndex((definitions) =>
    Object.entries(definitions).some(([event, [group]]) =>
      config.hooks?.[event]?.some((entry) => isDeepStrictEqual(entry, group)),
    ),
  );
  const prior = previous[previousIndex] ?? receipt;
  const staged = prior
    ? {
        ...expected,
        previous: { node: prior.node, helperHash: originalHelperHash ?? prior.helperHash },
      }
    : expected;
  const json = (value) => JSON.stringify(value, null, 2) + '\n';
  if (
    !isDeepStrictEqual(read(files.registration), original) ||
    !isDeepStrictEqual(read(files.helper), helper)
  )
    throw new Error('Global hook files changed during setup. Run the installer again.');
  atomic(files.receipt, json(staged), 0o600, { createOnly: !receipt });
  if (helper?.text !== source) atomic(files.helper, source, 0o600, { createOnly: !helper });
  if (registrationChanged) {
    if (!isDeepStrictEqual(read(files.registration), original))
      throw new Error('hooks.json changed during setup. Run the installer again.');
    atomic(files.registration, json(merged), original?.mode ?? 0o600, { createOnly: !original });
  }
  if (prior) atomic(files.receipt, json(expected));
  return { changed: true, file: files.registration };
}

if (require.main === module) {
  try {
    if (Number(process.versions.node.split('.')[0]) < 18)
      throw new Error('Node.js 18 or newer is required.');
    const { changed, file } = installGlobalHooks();
    console.log(
      changed
        ? `Installed Codex Activity hooks in ${file}`
        : `Hooks are already installed in ${file}`,
    );
    console.log(
      'Review the Codex Activity (global) hooks in Codex settings → Hooks, then start a new chat.',
    );
  } catch (error) {
    console.error(`Global hook setup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
module.exports = { codexHome, globalHookStatus };
