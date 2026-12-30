import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { createPoServerHost, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { serverPlugin as gitPlugin } from '@agimon-ai/po-git/extensions/server';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { serverPlugin as runnerPlugin } from '@agimon-ai/po-runner/extensions/server';
import { PO_RUNNER_LAUNCH_CONTRACT } from '@agimon-ai/po-session/runnerLaunch';

// Copied into the installed consumer, never imported from the source worktree.
// Session creation and notification admission are synthetic host transports. Git,
// Sparo, the setup handoff, runner launch/supervision and shell process are real.
const root = process.cwd();
const home = process.env.HOME;
assert.equal(home, path.join(root, 'home'));
assert.equal(process.env.PO_HOME, path.join(home, 'po'));
const requireGit = createRequire(import.meta.resolve('@agimon-ai/po-git'));
const sparoManifest = requireGit('@agimon-ai/po-sparo/package.json');
const cli = requireGit.resolve('@agimon-ai/po-sparo/bin/cli');
assert.equal(sparoManifest.license, 'FSL-1.1-MIT');
assert.ok(!Object.keys(sparoManifest.exports).some((key) => key.includes('*')));
assert.equal(typeof requireGit('@agimon-ai/po-sparo').createGitEngineService, 'function');
assert.ok(fs.realpathSync(cli).startsWith(`${fs.realpathSync(root)}${path.sep}`));
assert.equal(
  fs.realpathSync(cli),
  fs.realpathSync(
    path.resolve(path.dirname(requireGit.resolve('@agimon-ai/po-sparo/package.json')), sparoManifest.bin.sparo),
  ),
);
assert.throws(() => requireGit.resolve('@agimon-ai/po-sparo/src/services/SparoEngine.js'), {
  code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
});

const repository = path.join(root, 'repository');
fs.mkdirSync(repository);
const environment = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
fs.writeFileSync(environment.GIT_CONFIG_GLOBAL, '');
const git = (...args) =>
  execFileSync('git', args, { cwd: repository, env: environment, encoding: 'utf8', timeout: 15_000 });
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'packed@example.test');
git('config', 'user.name', 'Packed setup');
git('config', 'commit.gpgsign', 'false');
const policy = { profilePattern: 'profiles/{profile}.json', baseFolders: ['.po'], excludeFolders: [] };
fs.mkdirSync(path.join(repository, '.po'));
fs.mkdirSync(path.join(repository, 'profiles'));
fs.mkdirSync(path.join(repository, 'apps/child'), { recursive: true });
fs.writeFileSync(path.join(repository, 'profiles/dev.json'), JSON.stringify({ includeFolders: ['apps/child'] }));
fs.writeFileSync(path.join(repository, 'apps/child/source.txt'), 'child source\n');
fs.writeFileSync(
  path.join(repository, 'package.json'),
  JSON.stringify({ name: 'packed-setup-fixture', private: true, version: '1.0.0' }),
);
fs.writeFileSync(
  path.join(repository, 'pnpm-lock.yaml'),
  "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n",
);
// No registry lookup or lifecycle scripts are needed for this empty-dependency install.
fs.writeFileSync(
  path.join(repository, '.npmrc'),
  'offline=true\nignore-scripts=true\nregistry=https://registry.npmjs.org/\n',
);
const markerScript =
  "require('node:fs').writeFileSync('setup-marker.json', JSON.stringify({cwd:process.cwd(),home:process.env.HOME,poHome:process.env.PO_HOME}))";
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
fs.writeFileSync(
  path.join(repository, '.po/worktree.yaml'),
  JSON.stringify({ sparse: policy, setup: `${quote(process.execPath)} -e ${quote(markerScript)}` }),
);
git('add', '.');
git('commit', '-q', '-m', 'packed setup fixture');
// Explicit user prerequisite, not a production-side shared-config mutation.
execFileSync(process.execPath, [cli, '--policy-json', JSON.stringify(policy), 'init', '--repo', repository], {
  cwd: root,
  env: environment,
  timeout: 15_000,
});
const parentHead = git('rev-parse', 'HEAD');
const parentStatus = git('status', '--porcelain');
const committedLockfile = fs.readFileSync(path.join(repository, 'pnpm-lock.yaml'), 'utf8');

const events = [];
const listeners = new Map();
const retained = new Map();
const bus = {
  publish(type, sessionId, payload) {
    events.push({ type, sessionId, payload: structuredClone(payload) });
    const key = JSON.stringify([type, sessionId]);
    retained.set(key, payload);
    for (const listener of listeners.get(key) ?? []) listener(payload);
  },
  subscribe(type, sessionId, listener, options) {
    const key = JSON.stringify([type, sessionId]);
    const group = listeners.get(key) ?? new Set();
    group.add(listener);
    listeners.set(key, group);
    if (options?.replayLatest && retained.has(key)) listener(retained.get(key));
    return () => group.delete(listener);
  },
  close() {
    listeners.clear();
    retained.clear();
  },
};
const registration = () => ({ mounted: true, dispose() {} });
const wakes = [];
const sessions = new Map();
const scopes = [];
const hosts = [];
const activityTasks = new Set();
const notice = (message) => process.stderr.write(`${message}\n`);
const workspace = await PoServerScope.open('workspace');
scopes.push(workspace);
let nextSession = 0;
const sessionService = {
  async create(request) {
    const sessionId = `packed-child-${++nextSession}`;
    await mountSession(sessionId, request.cwd);
    return { sessionId, cwd: request.cwd };
  },
  async close(sessionId) {
    await sessions.get(sessionId)?.scope.dispose();
    sessions.delete(sessionId);
  },
  isLive: (sessionId) => sessions.has(sessionId),
};
function host(scope, sessionId, cwd, env) {
  const mounted = createPoServerHost({
    scope,
    context: {
      scope,
      sessionId,
      workspaceId: 'packed-workspace',
      workspaceRoot: repository,
      cwd,
      homeDirectory: home,
      environment: env,
      directEvents: bus,
      sessionService,
      onNotice: notice,
    },
    channelHost: {
      homeDirectory: home,
      sessionService,
      directEvents: bus,
      sessions: () => [...sessions].map(([id, entry]) => ({ sessionId: id, cwd: entry.cwd })),
      publish() {},
      async requestSessionApi(target, request) {
        const entry = sessions.get(target.sessionId);
        assert.ok(entry && entry.cwd === target.cwd, 'channel target is an admitted fixture session');
        const handler = entry.host.handlerFor(request.basePath);
        assert.ok(handler, `mounted session API ${request.basePath}`);
        return handler.fetch(
          new Request(`http://packed.local${request.path}`, {
            method: request.method,
            body: request.body,
            signal: request.signal,
          }),
        );
      },
      onNotice: notice,
    },
  });
  hosts.push(mounted);
  return mounted;
}
// Model selection and notification persistence remain simulated. Unlike a no-op
// registration, this host transport runs each published activity and its disposer.
function registerActivity(entry, execution, activity) {
  assert.equal(activity.when, undefined, `fixture cannot evaluate gated activity ${activity.name}`);
  let disposed = false;
  let stop;
  const started = Promise.resolve()
    .then(() => activity.start(execution))
    .then(async (cleanup) => {
      stop = cleanup;
      if (disposed) await cleanup();
      else entry.activeActivities.add(activity.name);
    });
  activityTasks.add(started);
  // Keep a rejection observed until the fixture's readiness barrier reports it.
  void started.catch(() => {});
  return {
    mounted: true,
    dispose() {
      if (disposed) return;
      disposed = true;
      entry.activeActivities.delete(activity.name);
      if (stop) {
        const stopped = Promise.resolve().then(stop);
        activityTasks.add(stopped);
        void stopped.catch(() => {});
      }
    },
  };
}
async function settleActivities() {
  while (activityTasks.size) {
    const pending = [...activityTasks];
    for (const task of pending) activityTasks.delete(task);
    await Promise.all(pending);
  }
}
async function mountSession(sessionId, cwd) {
  const scope = await PoServerScope.open('session', workspace);
  scopes.push(scope);
  const temporaryDirectory = path.join(root, 'session-tmp', sessionId);
  fs.mkdirSync(temporaryDirectory, { recursive: true });
  const env = {
    ...environment,
    PO_SESSION_TEMP_DIR: temporaryDirectory,
  };
  const entry = { scope, cwd, host: host('session', sessionId, cwd, env), activeActivities: new Set() };
  sessions.set(sessionId, entry);
  await scope.serve({
    platform: { ...createNodePlatform({ homeDirectory: home, temporaryDirectory }), homeDirectory: home },
    host: entry.host,
  });
  const execution = {
    sessionId,
    cwd,
    repoRoot: repository,
    environment: env,
    model: { provider: 'synthetic', id: 'packed-setup' },
    selection: { preset: 'test', activeLayers: [], domains: [], modes: [] },
    client: { notify() {}, setStatus() {}, request() {} },
    session: {
      entries: () => [],
      appendCustomEntry() {},
      async admitMessage(message, delivery, requestId) {
        wakes.push({ sessionId, message, delivery, requestId });
      },
      activity: async () => ({ hasPendingMessages: false, isIdle: true }),
    },
  };
  await scope.bind(PoHeadlessHost, {
    context: execution,
    isSourceActive: () => true,
    registerTool: registration,
    registerResource: registration,
    registerActivity: (activity) => registerActivity(entry, execution, activity),
    registerHook: registration,
    registerCommand: registration,
    registerToolRestriction: registration,
  });
  const installed = await scope.install([runnerPlugin, gitPlugin], { onNotice: notice });
  assert.ok(installed.includes('@agimon-ai/po-runner'), 'installed runner session plugin');
  assert.ok(installed.includes('@agimon-ai/po-git'), 'installed Git session plugin');
  await settleActivities();
  assert.ok(entry.activeActivities.has('api:git'), 'Git API activity started');
  assert.ok(entry.activeActivities.has('runner'), 'Runner supervision activity started');
  assert.ok(entry.host.handlerFor('git'), 'Git API mounted in the actual session host');
  assert.ok(scope.resolve(PO_RUNNER_LAUNCH_CONTRACT), 'Runner launch service mounted in the actual session scope');
  return entry;
}
async function waitFor(check, label) {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
try {
  const workspaceHost = host('workspace', undefined, repository, environment);
  await workspace.serve({
    platform: { ...createNodePlatform({ homeDirectory: home }), homeDirectory: home },
    host: workspaceHost,
  });
  await workspace.install([gitPlugin], { onNotice: notice });
  assert.ok(workspaceHost.handlerFor('git'), 'workspace Git API mounted');
  const parent = await mountSession('packed-parent', repository);
  const response = await parent.host.handlerFor('git').fetch(
    new Request('http://packed.local/session-worktrees', {
      method: 'POST',
      body: JSON.stringify({ action: 'create', branch: 'packed-child', baseRef: 'main', sparseProfile: 'dev' }),
    }),
  );
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  const record = result.worktree;
  assert.equal(record.setupStage, 'started');
  assert.equal(record.parentSessionId, 'packed-parent');
  assert.equal(record.sparseProfile, 'dev');
  assert.notEqual(record.path, repository);
  const child = sessions.get(record.sessionId);
  assert.ok(child);
  const runner = child.scope.resolve(PO_RUNNER_LAUNCH_CONTRACT);
  assert.ok(runner, 'installed runner launch service in child');
  const marker = path.join(record.path, 'setup-marker.json');
  await waitFor(() => fs.existsSync(marker), 'setup marker in child');
  await waitFor(
    () => wakes.some((wake) => wake.sessionId === record.sessionId && wake.message.type === 'po-runner-finished'),
    'runner completion wake admission',
  );
  const launched = (await runner.list()).find((entry) => entry.name === 'worktree-setup');
  assert.ok(launched);
  assert.equal(launched.cwd, record.path);
  assert.equal(launched.backend, 'native');
  assert.equal(launched.state, 'completed');
  assert.equal(launched.exit.code, 0, await runner.logs(launched.id));
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), {
    cwd: record.path,
    home,
    poHome: environment.PO_HOME,
  });
  assert.equal(fs.existsSync(path.join(repository, 'setup-marker.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'setup-marker.json')), false);
  const wake = wakes.find(
    (entry) => entry.sessionId === record.sessionId && entry.message.type === 'po-runner-finished',
  );
  assert.equal(wake.delivery, 'steer');
  assert.equal(wake.requestId, `runner-finished:${JSON.stringify([record.sessionId, launched.id])}`);
  assert.equal(git('rev-parse', 'HEAD'), parentHead);
  assert.equal(git('status', '--porcelain'), parentStatus);
  assert.equal(fs.readFileSync(path.join(record.path, 'pnpm-lock.yaml'), 'utf8'), committedLockfile);
  const setup = events.find(
    (event) =>
      event.type === 'git_worktree_setup' && event.sessionId === record.sessionId && event.payload.kind === 'request',
  );
  assert.ok(setup);
  assert.ok(
    setup.payload.command.includes(`${quote(cli)} --policy-json ${quote(JSON.stringify(policy))} install . &&`),
  );
  assert.ok(
    events.some(
      (event) =>
        event.type === 'git_worktree_setup' &&
        event.sessionId === record.sessionId &&
        event.payload.kind === 'receipt' &&
        event.payload.requestId === setup.payload.requestId &&
        event.payload.stage === 'started',
    ),
  );
  assert.equal(
    wakes.some((wake) => wake.sessionId === 'packed-parent'),
    false,
  );
  process.stdout.write(
    `${JSON.stringify({ setupStage: record.setupStage, markerInChildOnly: true, runnerBackend: launched.backend, exitCode: launched.exit.code, receipt: true, wake: true, simulated: ['host session creation', 'notification admission transport'] })}\n`,
  );
} finally {
  for (const scope of scopes.reverse()) await scope.dispose();
  await settleActivities();
  for (const mounted of hosts.reverse()) mounted.dispose();
  bus.close();
}
