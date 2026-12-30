import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  createMcpApprovalState,
  describeMcpToolCall,
  isDestructiveMcpTool,
  mcpToolApproval,
} from '../../../src/services/mcpApproval';
import type { CatalogTool } from '../../../src/services/mcpCatalog';
import { formatMcpSessionApprovalStatus, parseMcpSessionApprovalStatus } from '../../../src/types/webMcp';

const tool: CatalogTool = {
  piName: 'tracker_delete_issue',
  toolName: 'delete_issue',
  serverName: 'tracker',
  inputSchema: { type: 'object' },
};

describe('isDestructiveMcpTool', () => {
  it.each([
    [undefined, true],
    [{}, true],
    [{ readOnlyHint: true }, false],
    [{ destructiveHint: false }, false],
    [{ readOnlyHint: false, destructiveHint: true }, true],
    [{ readOnlyHint: true, destructiveHint: true }, false],
  ])('applies the MCP spec defaults to %j', (annotations, destructive) => {
    expect(isDestructiveMcpTool(annotations)).toBe(destructive);
  });
});

describe('createMcpApprovalState', () => {
  it('auto-approves when either the host setting or the session toggle is on', () => {
    let host = false;
    const state = createMcpApprovalState({ hostAutoApprove: () => host });
    expect(state.autoApproved()).toBe(false);
    state.setSessionAutoApprove(true);
    expect(state.autoApproved()).toBe(true);
    state.setSessionAutoApprove(false);
    host = true;
    expect(state.autoApproved()).toBe(true);
    expect(state.sessionAutoApprove()).toBe(false);
  });

  it('notifies only on a real session change', () => {
    const state = createMcpApprovalState({ hostAutoApprove: () => false });
    const seen: boolean[] = [];
    const stop = state.onChange(() => seen.push(state.sessionAutoApprove()));
    state.setSessionAutoApprove(false);
    state.setSessionAutoApprove(true);
    state.setSessionAutoApprove(true);
    stop();
    state.setSessionAutoApprove(false);
    expect(seen).toEqual([true]);
  });

  it('uses a grant once and for the exact call only', () => {
    const state = createMcpApprovalState({ hostAutoApprove: () => false });
    const release = state.grant('a', { id: 1 });
    expect(state.consume('a', { id: 2 })).toBe(false);
    expect(state.consume('b', { id: 1 })).toBe(false);
    expect(state.consume('a', { id: 1 })).toBe(true);
    expect(state.consume('a', { id: 1 })).toBe(false);
    release();
    const unused = state.grant('a', { id: 1 });
    unused();
    unused();
    expect(state.consume('a', { id: 1 })).toBe(false);
  });
});

describe('mcpToolApproval', () => {
  it('asks unless auto-approved or already granted, and describes the call', async () => {
    const state = createMcpApprovalState({ hostAutoApprove: () => false });
    const policy = mcpToolApproval(tool, state);
    expect(policy.requirement).toBe('ask');
    expect(await policy.applies?.({ id: 7 })).toBe(true);
    state.grant(tool.piName, { id: 7 });
    expect(await policy.applies?.({ id: 7 })).toBe(false);
    expect(await policy.applies?.({ id: 7 })).toBe(true);
    state.setSessionAutoApprove(true);
    expect(await policy.applies?.({ id: 7 })).toBe(false);
    expect(await policy.describe({ id: 7 })).toEqual(describeMcpToolCall(tool, { id: 7 }));
  });

  it('shows the complete pretty-printed arguments with the target and source', () => {
    const parameters = { id: 7, body: 'x'.repeat(5000) };
    expect(describeMcpToolCall(tool, parameters)).toEqual({
      source: 'MCP',
      title: 'tracker: delete_issue',
      summary: 'Runs delete_issue on the tracker MCP server.',
      details: [
        { label: 'Server', value: 'tracker' },
        { label: 'Tool', value: 'delete_issue' },
      ],
      content: JSON.stringify(parameters, null, 2),
    });
  });

  it('puts the tool description after the action sentence', () => {
    const description = describeMcpToolCall({ ...tool, description: 'Deletes an issue' }, {});
    expect(description.summary).toBe('Runs delete_issue on the tracker MCP server. Deletes an issue');
  });

  it('shows every argument the server receives, including credential-like keys', () => {
    const parameters = { token: 'abc', author: 'Ann', nested: [{ apiKey: 'k', keywords: ['a'] }] };
    expect(JSON.parse(describeMcpToolCall(tool, parameters).content)).toEqual(parameters);
  });

  it('shows the same empty arguments used when the input is omitted', () => {
    expect(describeMcpToolCall(tool, undefined).content).toBe('{}');
  });

  it('accepts exactly the content limit and refuses larger UTF-16 content', () => {
    const overhead = JSON.stringify({ body: '' }, null, 2).length;
    expect(describeMcpToolCall(tool, { body: 'x'.repeat(65_536 - overhead) }).content.length).toBe(65_536);
    expect(() => describeMcpToolCall(tool, { body: 'x'.repeat(65_537 - overhead) })).toThrow('approval content limit');
    expect(() => describeMcpToolCall(tool, { body: '😀'.repeat(32_768) })).toThrow('approval content limit');
  });

  it('refuses arguments that cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => describeMcpToolCall(tool, circular)).toThrow();
  });
});

describe('session approval status', () => {
  it('round-trips exactly two booleans and rejects anything else', () => {
    const raw = formatMcpSessionApprovalStatus({ host: true, session: false });
    expect(parseMcpSessionApprovalStatus(raw)).toEqual({ host: true, session: false });
    for (const bad of [
      undefined,
      '',
      'not json',
      'null',
      '[]',
      '{"host":true}',
      '{"host":true,"session":"no"}',
      '{"host":true,"session":false,"extra":1}',
    ]) {
      expect(parseMcpSessionApprovalStatus(bad)).toBeUndefined();
    }
  });
});

describe('host auto-approve', () => {
  it('reads the host flag per call and forwards its changes to listeners until they stop', () => {
    let host = false;
    const globalListeners = new Set<() => void>();
    const state = createMcpApprovalState({
      hostAutoApprove: () => host,
      onHostChange: (listener) => {
        globalListeners.add(listener);
        return () => globalListeners.delete(listener);
      },
    });
    const heard: string[] = [];
    const stop = state.onChange(() => heard.push('change'));
    expect(state.autoApproved()).toBe(false);
    host = true;
    for (const listener of globalListeners) listener();
    expect(state.autoApproved()).toBe(true);
    expect(state.sessionAutoApprove()).toBe(false);
    expect(heard).toEqual(['change']);
    stop();
    expect(globalListeners.size).toBe(0);
  });
});

it('creates approval chrome in the admitted session language and preserves external content', async () => {
  const host = await PoServerScope.open('host');
  const context = await PoServerScope.open('session', host);
  let locale: string | undefined;
  await context.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => locale });
  const messages: Record<string, string> = {
    'mcp.approval.summary': '在 {server} MCP 服务器上运行 {tool}。',
    'mcp.approval.server': '服务器',
    'mcp.approval.tool': '工具',
  };
  await host.bind(PO_LANG_CONTRACT, {
    locales: () => ['zh-CN'],
    register: () => () => undefined,
    t: (language, key, fallback, vars) =>
      formatMessage(language === 'zh-CN' ? (messages[key] ?? fallback) : fallback, vars),
  });
  const parameters = { path: '/repo/English.txt', text: 'Delete this exact text' };
  const external = { ...tool, description: 'Provider description stays English' };
  const english = describeMcpToolCall(external, parameters, context);
  locale = 'zh-CN';
  const chinese = describeMcpToolCall(external, parameters, context);
  expect(chinese.summary).toBe('在 tracker MCP 服务器上运行 delete_issue。 Provider description stays English');
  expect(chinese.details.map((detail) => detail.label)).toEqual(['服务器', '工具']);
  expect(chinese.content).toBe(english.content);
  expect(chinese.title).toBe(english.title);
  locale = 'en';
  expect(describeMcpToolCall(external, parameters, context)).toEqual(english);
  expect(chinese.details[0].label).toBe('服务器');
  await context.dispose();
  await host.dispose();
});

it('distinguishes provider evidence from the vault holder and keeps approval arguments exact', () => {
  const grant = { environmentId: 'Default', holder: 'device' as const, holderId: 'Studio', revision: 9, generation: 2 };
  const target = { environmentId: 'Work', grant };
  const card = describeMcpToolCall(tool, { id: 7 }, undefined, target);
  expect(card.details.slice(0, 4)).toEqual([
    { label: 'Environment', value: 'Work' },
    { label: 'Provider account', value: 'Account not verified' },
    { label: 'Saved in', value: 'Default' },
    { label: 'Vault device', value: 'Studio' },
  ]);
  expect(JSON.parse(card.content)).toEqual({ id: 7 });
  const verifiedIdentity = { issuer: 'https://provider.test', subject: 'personal' };
  expect(
    describeMcpToolCall(tool, {}, undefined, { ...target, grant: { ...grant, verifiedIdentity } }).details[1]?.value,
  ).toBe('personal (https://provider.test)');
});
