import { describe, expect, it } from 'vitest';

import { addMcpServer, listMcpServers, parseMcpServerAddition } from '../../../src/services/mcpServerConfig';

const remote = { type: 'http', url: 'https://mcp.linear.app/mcp' };
const local = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'my docs'] };

describe('parseMcpServerAddition', () => {
  it('accepts a remote server and keeps only the fields Po reads', () => {
    expect(parseMcpServerAddition('linear', { ...remote, extra: 1 }, false)).toEqual({
      ok: true,
      value: { name: 'linear', entry: remote },
    });
  });

  it('keeps an argument with spaces whole', () => {
    const parsed = parseMcpServerAddition('filesystem', local, true);
    expect(parsed.ok && parsed.value.entry).toEqual(local);
  });

  it('refuses a local command the person has not confirmed', () => {
    expect(parseMcpServerAddition('filesystem', local, undefined)).toMatchObject({ ok: false, status: 400 });
  });

  it.each([
    ['a bad name', 'has space', remote],
    ['the proxy wrapper name', 'mcp-proxy', remote],
    ['a non-http URL', 'x', { type: 'http', url: 'file:///etc/passwd' }],
    ['a header value with a line break', 'x', { ...remote, headers: { Authorization: 'a\r\nb' } }],
    ['an empty command', 'x', { command: '  ', args: [] }],
    ['a non-string argument', 'x', { command: 'npx', args: [1] }],
    ['a bad environment name', 'x', { command: 'npx', args: [], env: { 'BAD-NAME': '1' } }],
  ])('refuses %s', (_label, name, entry) => {
    expect(parseMcpServerAddition(name, entry, true)).toMatchObject({ ok: false, status: 400 });
  });
});

describe('addMcpServer', () => {
  const addition = { name: 'linear', entry: { type: 'http' as const, url: remote.url } };

  it('creates the document when the file does not exist yet', () => {
    expect(addMcpServer(undefined, addition, '.mcp.json')).toEqual({
      ok: true,
      value: { mcpServers: { linear: addition.entry } },
    });
  });

  it('keeps every other key and server', () => {
    const result = addMcpServer({ other: true, mcpServers: { github: remote } }, addition, '.mcp.json');
    expect(result.ok && result.value).toEqual({ other: true, mcpServers: { github: remote, linear: addition.entry } });
  });

  it('refuses a name that exists instead of replacing it', () => {
    expect(addMcpServer({ mcpServers: { linear: local } }, addition, '.mcp.json')).toMatchObject({
      ok: false,
      status: 409,
    });
  });

  it('leaves a document it does not understand alone', () => {
    expect(addMcpServer([], addition, '.mcp.json')).toMatchObject({ ok: false, status: 409 });
    expect(addMcpServer({ mcpServers: [] }, addition, '.mcp.json')).toMatchObject({ ok: false, status: 409 });
  });
});

describe('listMcpServers', () => {
  it('names each server without its headers or environment', () => {
    expect(
      listMcpServers({
        mcpServers: { work: { ...remote, headers: { Authorization: 'secret' } }, fs: { ...local, env: { KEY: 's' } } },
      }),
    ).toEqual([
      { name: 'fs', kind: 'local', target: 'npx' },
      { name: 'work', kind: 'remote', target: remote.url },
    ]);
  });
});
