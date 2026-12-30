import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  assertWorkspacePlan,
  containerName,
  sandboxDirectory,
  volumeName,
  volumePrimePlan,
  workspaceKey,
  workspacePlan,
} from '../../../src/services/workspacePlan';
import type { WorkspacePlanOptions } from '../../../src/services/workspacePlan/type';
import { path } from '../../hostPath';

const POHOME = '/home/ada/.po';
const P = '/home/ada/.po/sandboxes/w1';
const TOKEN = '/home/ada/.po/sandbox-tokens/w1';

function options(overrides: Partial<WorkspacePlanOptions> = {}): WorkspacePlanOptions {
  return {
    hubId: 'hub0123456789abc',
    image: 'po-sandbox:abc',
    port: 41234,
    poHome: POHOME,
    sandboxDirectory: P,
    agentDirectory: `${POHOME}/agent`,
    hostArtifactsDirectory: `${POHOME}/agent/po-host-artifacts`,
    seedFiles: [
      { name: 'presets.yaml', hostPath: `${POHOME}/presets.yaml` },
      { name: 'domains.yaml', hostPath: `${POHOME}/domains.yaml` },
      { name: 'config.yaml', hostPath: `${POHOME}/config.yaml` },
    ],
    tokenFile: TOKEN,
    user: { uid: 1000, gid: 1001 },
    ...overrides,
  };
}

const workspace = { key: await workspaceKey('w1'), id: 'w1', root: '/home/ada/code/app' };

/** Every value that follows `flag` in the engine options (before the image). */
function values(args: readonly string[], flag: string): string[] {
  const image = args.indexOf('po-sandbox:abc');
  return args.slice(0, image).flatMap((arg, index) => (arg === flag ? [args[index + 1] as string] : []));
}

const policy = { poHome: POHOME, poHomeSources: [P, TOKEN] };
const base = [
  'run',
  '-d',
  '--init',
  '--cap-drop=ALL',
  '--security-opt',
  'no-new-privileges',
  '--pids-limit',
  '2048',
  '--user',
  '1000:1001',
];

describe('workspaceKey', () => {
  it('keeps a plain id and hashes anything else', async () => {
    expect(await workspaceKey('w_1-A')).toBe('w_1-A');
    for (const id of ['../etc', 'a b', 'a/b', 'x'.repeat(65), 'é', 'C:\\目录\\test', 'x\0🌐', '\ud800']) {
      expect(await workspaceKey(id)).toBe('sha-' + createHash('sha256').update(id).digest('hex').slice(0, 32));
    }
    expect(await workspaceKey('a/b')).not.toBe(await workspaceKey('a/c'));
  });

  it('uses the key for names, volumes and the sandbox folder', async () => {
    const hashed = await workspaceKey('../x');
    expect(containerName(hashed)).toBe(`po-ws-${hashed}`);
    expect(volumeName(hashed, 'home')).toBe(`po-ws-${hashed}-home`);
    expect(sandboxDirectory(path, POHOME, hashed)).toBe(`${POHOME}/sandboxes/${hashed}`);
  });
});

describe('workspacePlan', () => {
  const args = workspacePlan(path, workspace, options());

  it('runs detached with the name and ownership labels', () => {
    expect(args.slice(0, 4)).toEqual(['run', '-d', '--name', 'po-ws-w1']);
    expect(values(args, '--label')).toEqual(['po.owner=hub0123456789abc', 'po.workspace=w1', 'po.port=41234']);
  });

  it('carries the fixed hardening flags', () => {
    expect(args).toContain('--init');
    expect(args).toContain('--cap-drop=ALL');
    expect(values(args, '--security-opt')).toEqual(['no-new-privileges']);
    expect(values(args, '--pids-limit')).toEqual(['2048']);
  });

  it('publishes on host loopback only, the same port on both sides', () => {
    expect(values(args, '-p')).toEqual(['127.0.0.1:41234:41234']);
  });

  it('mounts exactly the workspace, P, its volumes, the seed files and the token', () => {
    expect(values(args, '-v')).toEqual([
      '/home/ada/code/app:/home/ada/code/app',
      `${P}:${P}`,
      `${POHOME}/agent/po-host-artifacts:/po-home/po-host-artifacts:rw`,
      `po-ws-w1-runtime:${P}/runtime`,
      `po-ws-w1-git:${P}/git`,
      'po-ws-w1-home:/po-home',
      `${POHOME}/presets.yaml:${P}/presets.yaml:ro`,
      `${POHOME}/domains.yaml:${P}/domains.yaml:ro`,
      `${POHOME}/config.yaml:${P}/config.yaml:ro`,
      `${TOKEN}:/run/po/auth-token:ro`,
    ]);
    expect(values(args, '-w')).toEqual(['/home/ada/code/app']);
  });

  it('sets PO_HOME to P, the volume home and temp folder, nothing else', async () => {
    expect(values(args, '-e')).toEqual([
      `PO_HOME=${P}`,
      'PO_HOST_ARTIFACTS_DIR=/po-home/po-host-artifacts',
      'HOME=/po-home',
      'TMPDIR=/po-home/tmp',
    ]);
    expect(args.join(' ')).not.toContain('PI_CODING_AGENT_DIR');
  });

  it('runs the baked server contained on the published port with the mounted token file', () => {
    const image = args.indexOf('po-sandbox:abc');
    expect(args.slice(image + 1)).toEqual([
      'po-server',
      '--contained',
      '--workspace-id',
      'w1',
      '--host',
      '0.0.0.0',
      '--web',
      '41234',
      '--auth-token-file',
      '/run/po/auth-token',
      '--no-session',
    ]);
  });

  it('always runs as the given user', () => {
    expect(values(args, '--user')).toEqual(['1000:1001']);
    expect(values(workspacePlan(path, workspace, options({ user: { uid: 501, gid: 20 } })), '--user')).toEqual([
      '501:20',
    ]);
    expect(() => workspacePlan(path, workspace, options({ user: { uid: -1, gid: 0 } }))).toThrow(/cannot run as/);
  });

  it('hashes an unsafe workspace id for names but labels and passes the real id', async () => {
    const id = 'team/app one';
    const key = await workspaceKey(id);
    const sandbox = `${POHOME}/sandboxes/${key}`;
    const plan = workspacePlan(path, { id, key, root: '/srv/app' }, options({ sandboxDirectory: sandbox }));
    expect(plan[3]).toBe(`po-ws-${key}`);
    expect(values(plan, '--label')).toContain(`po.workspace=${id}`);
    expect(values(plan, '-v')).toContain(`po-ws-${key}-home:/po-home`);
    expect(plan[plan.indexOf('--workspace-id') + 1]).toBe(id);
  });

  it('mounts only the seed files it is given', () => {
    const plan = workspacePlan(path, workspace, options({ seedFiles: [] }));
    expect(values(plan, '-v').some((mount) => mount.endsWith('.yaml:ro'))).toBe(false);
  });

  it('carries no credential, hub token, display or engine socket', () => {
    const text = args.join('\n');
    for (const absent of ['DISPLAY', 'TOKEN', 'API_KEY', 'docker.sock', '--network', '--privileged', '--cap-add'])
      expect(text).not.toContain(absent);
  });

  it('refuses a workspace that is, holds, or sits inside the Po home or its agent folder', () => {
    for (const root of [
      '/',
      '/home',
      '/home/ada',
      POHOME,
      `${POHOME}/agent`,
      `${POHOME}/agent/x`,
      `${POHOME}/sandboxes/w2`,
    ])
      expect(() => workspacePlan(path, { ...workspace, root }, options())).toThrow(/Po home/);
  });

  it('refuses a workspace that holds an engine socket', () => {
    expect(() => workspacePlan(path, { ...workspace, root: '/var/run' }, options())).toThrow(/socket/);
    expect(() => workspacePlan(path, { ...workspace, root: '/run' }, options())).toThrow(/socket/);
  });

  it('refuses relative paths and paths that would split a mount', () => {
    expect(() => workspacePlan(path, { ...workspace, root: 'code/app' }, options())).toThrow(/absolute/);
    expect(() => workspacePlan(path, { ...workspace, root: '/code/a:b' }, options())).toThrow(/cannot contain ':'/);
  });

  it('refuses shelf sources that broaden access to Po home or the agent directory', () => {
    for (const hostArtifactsDirectory of ['/', '/home/ada', POHOME, `${POHOME}/agent`])
      expect(() => workspacePlan(path, workspace, options({ hostArtifactsDirectory }))).toThrow();
    expect(() =>
      assertWorkspacePlan(path, [...base, '-e', 'PO_HOST_ARTIFACTS_DIR=/elsewhere', 'image'], policy),
    ).toThrow(/fixed container path/);
  });

  it('refuses an invalid port', () => {
    expect(() => workspacePlan(path, workspace, options({ port: 0 }))).toThrow(/port/);
  });
});

describe('assertWorkspacePlan', () => {
  const plan = (...flags: string[]) => [...base, ...flags, 'po-sandbox:abc'];

  it('accepts the fixed flags alone', () => {
    expect(() => assertWorkspacePlan(path, plan(), policy)).not.toThrow();
  });

  it('refuses every flag on the deny list and any free-form flag', () => {
    for (const flags of [
      ['--network', 'host'],
      ['--network=host'],
      ['--net', 'host'],
      ['--privileged'],
      ['--cap-add', 'SYS_ADMIN'],
      ['--cap-add=ALL'],
      ['--device', '/dev/kvm'],
      ['--pid=host'],
      ['--pid', 'host'],
      ['--ipc=host'],
      ['--userns', 'host'],
      ['--mount', 'type=bind,src=/,dst=/h'],
      ['--env-file', '/etc/env'],
      ['--rm'],
    ])
      expect(() => assertWorkspacePlan(path, plan(...flags), policy), flags.join(' ')).toThrow(/cannot take/);
  });

  it('refuses weakened security options and non-loopback publishing', () => {
    expect(() => assertWorkspacePlan(path, plan('--security-opt', 'seccomp=unconfined'), policy)).toThrow(
      /security-opt/,
    );
    expect(() => assertWorkspacePlan(path, plan('-p', '0.0.0.0:1:1'), policy)).toThrow(/127\.0\.0\.1/);
    expect(() => assertWorkspacePlan(path, plan('-p', '1:1'), policy)).toThrow(/127\.0\.0\.1/);
  });

  it('refuses socket, Po home and agent folder mounts', () => {
    for (const mount of [
      '/var/run/docker.sock:/var/run/docker.sock',
      '/home/ada/.docker/run/docker.sock:/s',
      '/tmp/agent.sock:/s',
      `${POHOME}:/h`,
      `${POHOME}/agent:/a`,
      `${POHOME}/agent/auth.json:/a:ro`,
      '/home/ada:/h',
    ])
      expect(() => assertWorkspacePlan(path, plan('-v', mount), policy), mount).toThrow();
  });

  it('refuses DISPLAY, credentials and any unlisted variable', () => {
    for (const variable of ['DISPLAY=:0', 'ANTHROPIC_API_KEY=x', 'PO_HUB_TOKEN=x', 'SSH_AUTH_SOCK=/s', 'PATH=/x'])
      expect(() => assertWorkspacePlan(path, plan('-e', variable), policy), variable).toThrow(/cannot receive/);
  });

  it('needs every hardening flag and an image', () => {
    expect(() => assertWorkspacePlan(path, ['run', '-d', 'po-sandbox:abc'], policy)).toThrow(/needs --init/);
    expect(() => assertWorkspacePlan(path, [...base.slice(0, -2), 'po-sandbox:abc'], policy)).toThrow(/needs --user/);
    expect(() => assertWorkspacePlan(path, base, policy)).toThrow(/names an image/);
    expect(() => assertWorkspacePlan(path, ['exec', 'x'], policy)).toThrow(/starts with run/);
  });
});

describe('volumePrimePlan', () => {
  it('mounts only the two volumes on the seed folders, as the user, with no network, capabilities or host mounts', () => {
    expect(volumePrimePlan(workspace.key, 'po-sandbox:abc', { uid: 1000, gid: 1001 })).toEqual([
      'run',
      '--rm',
      '--network',
      'none',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '1000:1001',
      '-v',
      'po-ws-w1-runtime:/po-volumes/runtime',
      '-v',
      'po-ws-w1-git:/po-volumes/git',
      '--entrypoint',
      'true',
      'po-sandbox:abc',
    ]);
  });
});
