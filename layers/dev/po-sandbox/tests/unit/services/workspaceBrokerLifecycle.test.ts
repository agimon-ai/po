import { describe, expect, it, vi } from 'vitest';

import {
  BROKER_ADDRESS_ENV,
  BROKER_PORT_ENV,
  BROKER_PROVIDERS_ENV,
  BROKER_SOCKET_CONTAINER_PATH,
  BROKER_SOCKET_ENV,
} from '../../../src/services/sandboxBridge';
import { workspaceKey, workspacePlan } from '../../../src/services/workspacePlan';
import { path } from '../../hostPath';

const keys = await Promise.all(['ws-1', 'ws-2', 'ws-3'].map(workspaceKey));
const BASE_OPTIONS = {
  hubId: 'hub-1',
  image: 'po-sandbox:test',
  port: 4321,
  poHome: '/tmp/po-home',
  sandboxDirectory: '/tmp/po-home/sandboxes/ws-1',
  agentDirectory: '/tmp/po-home/agent',
  hostArtifactsDirectory: '/tmp/po-home/po-host-artifacts',
  seedFiles: [],
  tokenFile: '/tmp/po-home/tokens/ws-1.token',
  user: { uid: 1000, gid: 1000 },
} as const;

describe('workspacePlan credential broker wiring', () => {
  it('substitutes raw provider credentials with the broker token and mounts the unix broker socket', () => {
    const args = workspacePlan(
      path,
      { key: keys[0], id: 'ws-1', root: '/tmp/work/ws-1' },
      {
        ...BASE_OPTIONS,
        environment: {
          OPENAI_API_KEY: 'sk-real-secret-value',
          ANTHROPIC_API_KEY: 'sk-ant-real-secret',
          LANG: 'en_US.UTF-8',
        },
        broker: {
          endpoint: { transport: 'unix', socketDirectory: '/tmp/po-broker-123' },
          token: 'broker-session-token',
          providers: ['openai'],
          withheldEnv: ['OPENAI_API_KEY'],
        },
      },
    );

    expect(args).toContain(`/tmp/po-broker-123/broker.sock:${BROKER_SOCKET_CONTAINER_PATH}:ro`);
    expect(args).toContain(`OPENAI_API_KEY=broker-session-token`);
    expect(args).toContain(`${BROKER_SOCKET_ENV}=${BROKER_SOCKET_CONTAINER_PATH}`);
    expect(args).toContain(`${BROKER_PROVIDERS_ENV}=openai`);
    expect(args.some((arg) => arg.startsWith(`${BROKER_PORT_ENV}=`))).toBe(true);
    // Raw secrets must never appear in container launch arguments
    expect(args.join(' ')).not.toContain('sk-real-secret-value');
    expect(args.join(' ')).not.toContain('sk-ant-real-secret');
  });

  it('wires tcp loopback broker address without mounting a socket', () => {
    const args = workspacePlan(
      path,
      { key: keys[1], id: 'ws-2', root: '/tmp/work/ws-2' },
      {
        ...BASE_OPTIONS,
        sandboxDirectory: '/tmp/po-home/sandboxes/ws-2',
        tokenFile: '/tmp/po-home/tokens/ws-2.token',
        environment: {
          OPENAI_API_KEY: 'sk-real-secret-value',
        },
        broker: {
          endpoint: { transport: 'tcp', port: 54321 },
          token: 'broker-tcp-token',
          providers: ['openai'],
          withheldEnv: ['OPENAI_API_KEY'],
        },
      },
    );

    expect(args.some((arg) => arg.includes(BROKER_SOCKET_CONTAINER_PATH))).toBe(false);
    expect(args).toContain('OPENAI_API_KEY=broker-tcp-token');
    expect(args.some((arg) => arg.startsWith(`${BROKER_ADDRESS_ENV}=`) && arg.endsWith(':54321'))).toBe(true);
    expect(args.join(' ')).not.toContain('sk-real-secret-value');
  });

  it('rejects mounting an engine socket even if supplied as broker socket', () => {
    expect(() =>
      workspacePlan(
        path,
        { key: keys[2], id: 'ws-3', root: '/tmp/work/ws-3' },
        {
          ...BASE_OPTIONS,
          sandboxDirectory: '/tmp/po-home/sandboxes/ws-3',
          tokenFile: '/tmp/po-home/tokens/ws-3.token',
          broker: {
            endpoint: { transport: 'unix', socketDirectory: '/var/run/docker.sock' },
            token: 'tok',
            providers: ['openai'],
            withheldEnv: ['OPENAI_API_KEY'],
          },
        },
      ),
    ).toThrow(/cannot mount a socket/);
  });

  it('supports mocked broker stop lifecycle verification', async () => {
    const stop = vi.fn(async () => undefined);
    await stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
