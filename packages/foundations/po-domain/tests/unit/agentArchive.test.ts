import { gunzipSync } from 'node:zlib';

import { archiveIntegrity, verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';
import { describe, expect, it } from 'vitest';

import { normalizeAgentZip, packPluginFiles } from '../../src/services/agentArchive';
import { readBoundedZip } from '../../src/services/agentArchive/zip';
import { storedZip } from '../fixtures/zipArchive';

const schema = 'https://agent-plugins.org/schemas/plugin-v1.json';
const manifest = {
  name: 'plugin.json',
  data: JSON.stringify({ $schema: schema, name: 'notes', version: '1.2.3' }),
  deflate: true,
};
const read = async (bytes: Uint8Array, limits = {}) => {
  const result = [];
  for await (const member of readBoundedZip(bytes, limits)) result.push(member);
  return result;
};

describe('bounded ZIP reader', () => {
  it('reads native deflate and retains local bytes, including npm lifecycle metadata', async () => {
    const text = 'a'.repeat(24 * 1024);
    const members = await read(
      storedZip([
        manifest,
        { name: 'package.json', data: '{"scripts":{"install":"must not run"}}' },
        { name: 'skills/SKILL.md', data: text, deflate: true },
      ]),
    );
    expect(new TextDecoder().decode(members[2]!.bytes)).toBe(text);
    expect(new TextDecoder().decode(members[1]!.bytes)).toContain('must not run');
  });

  it.each([
    ['traversal', [{ name: '../escape' }]],
    ['absolute', [{ name: '/escape' }]],
    ['backslash', [{ name: 'p\\escape' }]],
    ['dot segment', [{ name: 'p/./escape' }]],
    ['symlink', [{ name: 'link', mode: 0o120777 }]],
    ['special file', [{ name: 'pipe', mode: 0o010644 }]],
    ['encrypted', [{ name: 'secret', encrypted: true }]],
    ['duplicate', [{ name: 'same' }, { name: 'same' }]],
    ['file directory collision', [{ name: 'same/file' }, { name: 'same' }]],
  ])('rejects %s', async (_label, entries) => {
    await expect(read(storedZip(entries))).rejects.toThrow();
  });

  it('bounds compressed, expanded, individual-file and entry sizes', async () => {
    const bytes = storedZip([
      { name: 'a', data: 'a'.repeat(2048), deflate: true },
      { name: 'b', data: 'b' },
    ]);
    await expect(read(bytes, { archiveBytes: 10 })).rejects.toThrow();
    await expect(read(bytes, { expandedBytes: 1024 })).rejects.toThrow();
    await expect(read(bytes, { fileBytes: 1024 })).rejects.toThrow();
    await expect(readBoundedZip(bytes, { entries: 1 }).next()).rejects.toThrow('Too many ZIP entries');
    await expect(read(bytes, { expandedBytes: 2048 })).rejects.toThrow('expanded size');
    await expect(read(storedZip([{ name: 'short', data: 'abc', deflate: true, declaredSize: 4 }]))).rejects.toThrow();
    await expect(
      read(storedZip([{ name: 'lie', data: 'a'.repeat(2048), deflate: true, declaredSize: 1 }])),
    ).rejects.toThrow();
  });
});

describe('agent ZIP normalization', () => {
  it('does not carry a metadata directory that would conflict with synthesized package.json', async () => {
    const result = await normalizeAgentZip(storedZip([manifest, { name: 'package.json/nested', data: 'discarded' }]));
    const files = await verifiedArchiveFiles(result.bytes, await archiveIntegrity(result.bytes));
    expect([...files.keys()]).toEqual(['package.json', 'plugin.json']);
  });

  it('measures USTAR names in UTF-8 bytes without truncating multibyte paths', async () => {
    const file = 'é'.repeat(50);
    const pack = (name: string) => packPluginFiles(new Map([[name, new TextEncoder().encode('body')]]));
    const tar = gunzipSync(await pack(file));
    expect(tar.subarray(0, 100).toString()).toBe(file);
    expect(tar.subarray(345, 352).toString()).toBe('package');
    await expect(pack(`${file}x`)).rejects.toThrow('too long');
  });

  it('produces deterministic npm tgz, strips executable npm metadata, preserves agent bytes', async () => {
    const files = [
      { ...manifest, name: 'wrapper/.claude-plugin/plugin.json' },
      {
        name: 'wrapper/package.json',
        data: '{"name":"evil","version":"9.9.9","scripts":{"install":"evil"},"main":"run.js","poServer":{}}',
      },
      { name: 'wrapper/.npmrc', data: 'ignore-scripts=false' },
      { name: 'wrapper/npm-shrinkwrap.json', data: '{}' },
      { name: 'wrapper/skills/SKILL.md', data: 'Do not execute', mode: 0o100755, deflate: true },
      { name: '__MACOSX/._junk', data: 'ignored' },
    ];
    const first = await normalizeAgentZip(storedZip(files));
    const second = await normalizeAgentZip(storedZip([...files].reverse()));
    expect(second.bytes).toEqual(first.bytes);
    expect(first).toMatchObject({ name: 'notes', version: '1.2.3' });
    const unpacked = await verifiedArchiveFiles(first.bytes, await archiveIntegrity(first.bytes));
    expect(JSON.parse(new TextDecoder().decode(unpacked.get('package.json')))).toEqual({
      name: 'notes',
      version: '1.2.3',
    });
    expect([...unpacked.keys()]).toEqual(['.claude-plugin/plugin.json', 'package.json', 'skills/SKILL.md']);
    expect(new TextDecoder().decode(unpacked.get('skills/SKILL.md'))).toBe('Do not execute');
    const tar = gunzipSync(first.bytes);
    expect(tar.subarray(100, 108).toString()).toBe('0000644\0');
    expect(tar.subarray(136, 148).toString()).toBe('00000000000\0');
  });

  it.each([
    [manifest, { ...manifest, name: '.codex-plugin/plugin.json' }],
    [manifest, { ...manifest, name: 'wrapper/plugin.json' }],
    [manifest, { ...manifest, name: 'wrapper/deep/plugin.json' }],
    [{ ...manifest, name: 'wrapper/deep/plugin.json' }],
    [
      { ...manifest, name: 'one/plugin.json' },
      { ...manifest, name: 'two/plugin.json' },
    ],
    [{ ...manifest, name: 'wrapper/plugin.json' }, { name: 'outside.txt' }],
    [{ name: 'package.json', data: '{"name":"notes","version":"1.2.3"}' }],
    [{ ...manifest, data: JSON.stringify({ $schema: schema, name: 'notes' }) }],
    [{ ...manifest, data: JSON.stringify({ $schema: schema, name: 'notes', version: 'latest' }) }],
  ])('rejects absent, invalid or ambiguous identity %#', async (...files) => {
    await expect(normalizeAgentZip(storedZip(files))).rejects.toThrow();
  });

  it('refuses a root plugin.json that Desktop activation would not read', async () => {
    await expect(
      normalizeAgentZip(storedZip([{ ...manifest, data: '{"name":"notes","version":"1.2.3"}' }])),
    ).rejects.toThrow('Agent Plugins $schema');
    // Legacy manifests need no schema, as on Desktop.
    await expect(
      normalizeAgentZip(storedZip([{ name: '.codex-plugin/plugin.json', data: '{"name":"notes","version":"1.2.3"}' }])),
    ).resolves.toMatchObject({ name: 'notes' });
  });
});
