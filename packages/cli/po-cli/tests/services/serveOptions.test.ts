import { describe, expect, it } from 'vitest';

import {
  launchSessionRequest,
  resolveSessionIdentity,
  sessionSelectionArgs,
} from '../../src/builders/server/sessionArguments';
import { parseServeOptions } from '../../src/cli/server/options';

describe('parseServeOptions', () => {
  it('reads the token file, protocol port, and direct harness arguments', () => {
    expect(
      parseServeOptions(['--auth-token-file', '/run/po/token', '--web', '9000', '--', '--preset', 'copilot']),
    ).toEqual({
      tokenFile: '/run/po/token',
      launchArgs: ['--preset', 'copilot'],
      webPort: 9000,
      sessionName: 'untitled',
      sessionId: undefined,
    });
  });

  it('reads session identity and defaults the external protocol port', () => {
    const options = parseServeOptions(['--auth-token-file', '/t', '--name', 'po-web', '--session-id', 'a1b2']);
    expect(options.sessionName).toBe('po-web');
    expect(options.sessionId).toBe('a1b2');
    expect(options.webPort).toBe(7533);
  });

  it('rejects a session id containing a path separator', () => {
    expect(() => parseServeOptions(['--auth-token-file', '/t', '--session-id', '../etc/x'])).toThrowError(
      /must not contain/,
    );
  });

  it('requires an external protocol token file', () => {
    expect(() => parseServeOptions([])).toThrowError(/--auth-token-file is required/);
  });

  it('rejects a flag with a missing value or an unknown option', () => {
    expect(() => parseServeOptions(['--auth-token-file'])).toThrowError(/requires a value/);
    expect(() => parseServeOptions(['--verbose'])).toThrowError(/Unknown option --verbose/);
  });

  it('accepts an explicit port or a bare default-port flag', () => {
    const base = ['--auth-token-file', '/t'];
    expect(parseServeOptions([...base, '--web', '9000']).webPort).toBe(9000);
    expect(parseServeOptions([...base, '--web']).webPort).toBe(7533);
    expect(parseServeOptions(['--web', ...base]).webPort).toBe(7533);
  });

  it('keeps server options out of direct harness arguments', () => {
    const options = parseServeOptions(['--auth-token-file', '/t', '--', '--web', '--name', 'x']);
    expect(options.webPort).toBe(7533);
    expect(options.launchArgs).toEqual(['--web', '--name', 'x']);
  });

  it('reads the contained mode, its workspace id and the listen address', () => {
    const base = ['--auth-token-file', '/t'];
    expect(parseServeOptions([...base, '--contained', '--workspace-id', 'w1', '--host', '0.0.0.0'])).toMatchObject({
      contained: true,
      workspaceId: 'w1',
      host: '0.0.0.0',
    });
    expect(parseServeOptions([...base, '--host', '::1'])).toMatchObject({ host: '::1' });
    const plain = parseServeOptions(base);
    expect(plain).not.toHaveProperty('contained');
    expect(plain).not.toHaveProperty('workspaceId');
    expect(plain).not.toHaveProperty('host');
  });

  it('reads Safe Mode only from the server options, and leaves it off by default', () => {
    const base = ['--auth-token-file', '/t'];
    expect(parseServeOptions([...base, '--no-session', '--safe-mode', '--name', 'Po Desktop'])).toMatchObject({
      safeMode: true,
      noSession: true,
      sessionName: 'Po Desktop',
    });
    expect(parseServeOptions(base)).not.toHaveProperty('safeMode');
    const forwarded = parseServeOptions([...base, '--', '--safe-mode']);
    expect(forwarded).not.toHaveProperty('safeMode');
    expect(forwarded.launchArgs).toEqual(['--safe-mode']);
  });

  it('accepts a workspace id only with --contained, and requires values', () => {
    const base = ['--auth-token-file', '/t'];
    expect(() => parseServeOptions([...base, '--workspace-id', 'w1'])).toThrowError(
      /--workspace-id is only valid with --contained/,
    );
    expect(() => parseServeOptions([...base, '--contained', '--workspace-id'])).toThrowError(/requires a value/);
    expect(() => parseServeOptions([...base, '--host'])).toThrowError(/requires a value/);
  });

  it('rejects an external protocol port outside the valid range', () => {
    const base = ['--auth-token-file', '/t'];
    expect(() => parseServeOptions([...base, '--web', '0'])).toThrowError(/expects a port number/);
    expect(() => parseServeOptions([...base, '--web', '70000'])).toThrowError(/expects a port number/);
  });
});

describe('resolveSessionIdentity', () => {
  const fallback = { sessionId: 'minted-id', sessionName: 'untitled' };

  it('uses the fallback identity when the launch arguments carry none', () => {
    const resolved = resolveSessionIdentity(['--preset', 'copilot'], fallback);

    expect(resolved.identity).toEqual(fallback);
    expect(resolved.args).toEqual(['--preset', 'copilot']);
  });

  it('takes an identity the caller put in the launch arguments out of the harness arguments', () => {
    const resolved = resolveSessionIdentity(['--session-id', 'given-id', '--name', 'given-name'], fallback);

    expect(resolved.identity).toEqual({ sessionId: 'given-id', sessionName: 'given-name' });
    expect(resolved.args).toEqual([]);
  });

  it('mixes a given id with the fallback name', () => {
    const resolved = resolveSessionIdentity(['--session-id', 'given-id', '--model', 'x'], fallback);

    expect(resolved.identity).toEqual({ sessionId: 'given-id', sessionName: 'untitled' });
    expect(resolved.args).toEqual(['--model', 'x']);
  });

  it.each(['../legacy', 'nested/session', 'nested\\session', '', '.'])('rejects unsafe identities: %j', (sessionId) => {
    expect(() => resolveSessionIdentity([], { ...fallback, sessionId })).toThrow('Invalid session id.');
    expect(() => resolveSessionIdentity(['--session-id', sessionId], fallback)).toThrow('Invalid session id.');
  });
});
describe('sessionSelectionArgs', () => {
  it('turns a package session request into harness flags and pins each given axis', () => {
    expect(
      sessionSelectionArgs({
        selection: { preset: 'dev', profile: 'work', domains: ['engineering', 'review'], modes: ['plan'] },
        model: 'openai-codex/gpt-6-sol',
        thinking: 'medium',
      }),
    ).toEqual({
      args: [
        '--preset',
        'dev',
        '--profile',
        'work',
        '--domains',
        'engineering,review',
        '--mode',
        'plan',
        '--model',
        'openai-codex/gpt-6-sol',
        '--thinking',
        'medium',
      ],
      pinned: ['preset', 'profile', 'domains'],
    });
  });

  it('pins an empty domain list as no domains and leaves unset axes to the workspace', () => {
    expect(sessionSelectionArgs({ selection: { domains: [] } })).toEqual({
      args: ['--no-domains'],
      pinned: ['domains'],
    });
    expect(sessionSelectionArgs({})).toEqual({ args: [], pinned: [] });
  });

  it('pins an explicit None without inventing a CLI flag', () => {
    expect(sessionSelectionArgs({ selection: { profile: null } })).toEqual({ args: [], pinned: ['profile'] });
  });
  it('passes an appended system prompt on to the launch without pinning anything', () => {
    expect(sessionSelectionArgs({ appendSystemPrompt: 'Stay on the job.\nReport in handoff.md.' })).toEqual({
      args: ['--append-system-prompt', 'Stay on the job.\nReport in handoff.md.'],
      pinned: [],
    });
  });
});

describe('launchSessionRequest', () => {
  const settled = { preset: 'coding', profile: 'ada', domains: ['web', 'data'], launch: {} };

  it('carries the model, thinking level, appended prompts and named selection axes of a launch', () => {
    expect(
      launchSessionRequest(['--preset', 'coding', '--domains=web,data', '--model', 'fake/echo'], {
        ...settled,
        launch: { model: 'fake/echo', thinking: 'high', appendSystemPrompt: ['Be brief.', 'Cite files.'] },
      }),
    ).toEqual({
      selection: { preset: 'coding', domains: ['web', 'data'] },
      model: 'fake/echo',
      thinking: 'high',
      appendSystemPrompt: 'Be brief.\n\nCite files.',
    });
  });

  it('pins no axis the arguments leave to the workspace defaults, and keeps an empty domain list', () => {
    expect(launchSessionRequest([], settled)).toEqual({});
    expect(launchSessionRequest(['--no-domains', '--profile', 'ada'], { ...settled, domains: [] })).toEqual({
      selection: { profile: 'ada', domains: [] },
    });
  });

  it('carries the modes a launch names with --mode', () => {
    expect(launchSessionRequest(['--mode', 'plan'], { ...settled, modes: ['plan'] })).toEqual({
      selection: { modes: ['plan'] },
    });
  });

  it('names the provider of a bare model id', () => {
    expect(launchSessionRequest([], { ...settled, launch: { provider: 'fake', model: 'echo' } })).toEqual({
      model: 'fake/echo',
    });
  });
});

describe('parseServeOptions --log-level', () => {
  it('accepts --log-level with space or equals and rejects invalid values', async () => {
    const { parseServeOptions } = await import('../../src/cli/server/options');
    expect(parseServeOptions(['--auth-token-file', '/tmp/t', '--log-level', 'debug']).logLevel).toBe('debug');
    expect(parseServeOptions(['--auth-token-file', '/tmp/t', '--log-level=WARNING']).logLevel).toBe('warn');
    expect(() => parseServeOptions(['--auth-token-file', '/tmp/t', '--log-level', 'verbose'])).toThrow(
      'Invalid --log-level value',
    );
  });
});
it('preserves informational flags and nested separators after --', () => {
  const tail = ['--help', '--version', '--', '', 'a b'];
  expect(parseServeOptions(['--auth-token-file', '/t', '--', ...tail]).launchArgs).toEqual(tail);
});
