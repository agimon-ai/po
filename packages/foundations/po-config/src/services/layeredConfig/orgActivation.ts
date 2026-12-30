import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { ConfigPath } from '../../types/configPath';
import type { PoConfigSource } from './core';

/** Host-owned exact-pin memberships, not a discovery catalog or a workspace selection. */
export interface OrgPluginMembership {
  pin: { issuer: string; org: string; name: string; version: string; sha256: string; integrity: string };
  kind: 'agent' | 'runtime';
  directory: string;
  files: Record<string, string>;
}

export const ORG_ACTIVATION_FILE = 'org-plugin-activation.json';
export function orgPluginFileHash(bytes: Uint8Array): string {
  return sha256(bytes);
}

export function parseOrgPluginMemberships(
  text: string | undefined,
  home: string,
  path: ConfigPath,
): OrgPluginMembership[] {
  if (text === undefined) return [];
  const value = JSON.parse(text) as { version?: unknown; plugins?: OrgPluginMembership[] };
  if (value.version !== 1 || !Array.isArray(value.plugins)) throw new Error('Invalid organization activation state.');
  for (const member of value.plugins) {
    if (
      !member.pin ||
      typeof member.pin.issuer !== 'string' ||
      !member.pin.org ||
      !member.pin.name ||
      !member.pin.version ||
      !/^[a-f0-9]{64}$/u.test(member.pin.sha256) ||
      !['agent', 'runtime'].includes(member.kind) ||
      typeof member.directory !== 'string' ||
      !member.directory.startsWith(`${path.join(home, 'runtime')}${path.sep}`) ||
      path.resolve(member.directory) !== member.directory ||
      !member.files ||
      !Object.keys(member.files).length
    )
      throw new Error('Invalid organization activation membership.');
    for (const [relative, digest] of Object.entries(member.files)) {
      if (
        relative.includes('\\') ||
        relative.split('/').some((part) => !part || part === '.' || part === '..') ||
        path.isAbsolute(relative) ||
        !/^[a-f0-9]{64}$/u.test(digest)
      )
        throw new Error('Invalid organization activation file inventory.');
    }
  }
  return value.plugins;
}

/** Append private roots without replacing the user's default package bundle or domain selections. */
export function projectOrgPluginSources<T>(
  path: ConfigPath,
  sources: PoConfigSource<T>[],
  fileName: string,
  file: string,
  members: readonly OrgPluginMembership[],
): PoConfigSource<T>[] {
  const selected = members.filter((member) => member.kind === (fileName === 'domains.yaml' ? 'agent' : 'runtime'));
  if (!selected.length) return sources;
  if (fileName === 'domains.yaml') {
    const entries = Object.fromEntries(
      selected.map((member) => [
        `org-${orgPluginFileHash(new TextEncoder().encode(JSON.stringify(member.pin)))}`,
        { source: { source: 'local', path: member.directory } },
      ]),
    );
    const document = { plugins: { entries, standalone: Object.keys(entries) } };
    return [
      ...sources,
      {
        filePath: file,
        baseDirectory: path.dirname(file),
        text: JSON.stringify(document),
        document: document as T,
      },
    ];
  }
  const last = sources.findLastIndex((source) => Object.hasOwn(source.document as object, 'default'));
  const source = sources[last];
  const document = (source?.document ?? {}) as { default?: { packages?: unknown[] } };
  const projected = {
    ...document,
    default: {
      ...document.default,
      packages: [...(document.default?.packages ?? []), ...selected.map((member) => member.directory)],
    },
  };
  const replacement = {
    ...(source ?? { filePath: file, baseDirectory: path.dirname(file) }),
    text: `${source?.text ?? ''}\n${JSON.stringify(selected)}`,
    document: projected as T,
  };
  return last === -1
    ? [...sources, replacement]
    : sources.map((entry, index) => (index === last ? replacement : entry));
}
