import { describe, expect, it } from 'vitest';

import { containerEnvironment } from '../../../src/services/containerEnvironment';

const broker = {
  endpoint: { transport: 'unix' as const, socketDirectory: '/tmp/po-broker-xyz' },
  token: 'session-token',
  providers: ['anthropic', 'groq'],
  withheldEnv: ['ANTHROPIC_API_KEY', 'GROQ_API_KEY'],
};
const tcpBroker = { ...broker, endpoint: { transport: 'tcp' as const, port: 54321 } };

describe('containerEnvironment', () => {
  it('forwards only allowlisted environment values and sets no sandbox marker', () => {
    const environment = containerEnvironment({ TERM: 'xterm-256color', SECRET_THING: 'no', ANTHROPIC_API_KEY: 'key' });

    expect(environment).toEqual({ TERM: 'xterm-256color', ANTHROPIC_API_KEY: 'key' });
    expect(environment).not.toHaveProperty('SECRET_THING');
    expect(environment).not.toHaveProperty('PO_SANDBOX');
  });

  it('points a socket broker at the bridge port', () => {
    const environment = containerEnvironment({}, broker);

    expect(environment).toMatchObject({
      PO_BROKER_SOCKET: '/run/po/broker.sock',
      PO_BROKER_PORT: '8317',
      PO_BROKER_PROVIDERS: 'anthropic,groq',
    });
    expect(environment).not.toHaveProperty('PO_BROKER_ADDRESS');
  });

  it('reaches a loopback broker through the engine host gateway', () => {
    const environment = containerEnvironment({}, tcpBroker);

    expect(environment.PO_BROKER_ADDRESS).toBe('host.docker.internal:54321');
    expect(environment).not.toHaveProperty('PO_BROKER_SOCKET');
  });

  it('replaces every provider key with the session token and withholds the rest', () => {
    const environment = containerEnvironment(
      {
        ANTHROPIC_API_KEY: 'real-anthropic',
        GROQ_API_KEY: 'real-groq',
        COPILOT_GITHUB_TOKEN: 'gh',
        ANTHROPIC_BASE_URL: 'https://gw',
        TERM: 'xterm-256color',
      },
      broker,
    );

    expect(environment).toMatchObject({
      ANTHROPIC_API_KEY: 'session-token',
      GROQ_API_KEY: 'session-token',
      TERM: 'xterm-256color',
    });
    expect(Object.values(environment)).not.toContain('real-anthropic');
    expect(environment).not.toHaveProperty('COPILOT_GITHUB_TOKEN');
    expect(environment).not.toHaveProperty('ANTHROPIC_BASE_URL');
  });
});
