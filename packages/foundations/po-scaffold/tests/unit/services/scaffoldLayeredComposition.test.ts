import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { createScaffoldLibrary } from '../../../src/services/scaffoldLibrary';
import { createLocalScaffoldAuthority } from '../../../src/services/scaffoldLibrary/localAuthority';
import type {
  ScaffoldAdmissionRecord,
  ScaffoldAuthority,
  ScaffoldPointerRecord,
  ScaffoldSetDraft,
  ScaffoldSetSource,
} from '../../../src/types/scaffold';
import { memoryFs } from '../../helpers/memoryFs';

const testPath = createNodePlatform().path;

const HOST = '/home/.po/scaffolds';
const PERSONAL = '/home/.po/people/alice';
const ROOT = '/repo';
const signal = new AbortController().signal;

function sourceFrom(id: string, files: Record<string, string | Uint8Array>, label = id): ScaffoldSetSource {
  return {
    id,
    label,
    description: `${label} description`,
    readTemplate: async (file) => files[file] ?? '',
  };
}

const BASE_DOC_YAML = `
label: Documents
description: Built-in documents
boilerplate:
  - name: report
    description: Report template
    destinations: [artifact, space]
    variables_schema:
      type: object
      properties:
        title:
          type: string
      required: [title]
      additionalProperties: false
    includes:
      - body.md->{{ title }}.md
`;

const EXTEND_PLUGIN_A_YAML = `
label: Plugin A Docs
extends: documents
boilerplate:
  - name: brief
    description: Brief template
    destinations: [artifact, space]
    variables_schema:
      type: object
      properties:
        title:
          type: string
      required: [title]
      additionalProperties: false
    includes:
      - body.md->brief-{{ title }}.md
`;

const EXTEND_PLUGIN_B_YAML = `
label: Plugin B Docs
extends: documents
boilerplate:
  - name: memo
    description: Memo template
    destinations: [artifact]
    variables_schema:
      type: object
      properties:
        title:
          type: string
      required: [title]
      additionalProperties: false
    includes:
      - body.md->memo-{{ title }}.md
`;

describe('layered scaffold composition and authority', () => {
  it('composes plugin extends add-only with identical output under reversed mount order and identical body filenames', async () => {
    const { fs } = memoryFs();
    const builtin = {
      source: sourceFrom('documents', { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'BASE {{ title }}' }),
      origin: 'builtin' as const,
      owner: '@agimon-ai/po-scaffold',
    };
    const pluginA = {
      source: sourceFrom('plugin-a-docs', {
        'scaffold.yaml': EXTEND_PLUGIN_A_YAML,
        'body.md.liquid': 'PLUGIN-A {{ title }}',
      }),
      origin: 'plugin' as const,
      owner: '@test/plugin-a',
    };
    const pluginB = {
      source: sourceFrom('plugin-b-docs', {
        'scaffold.yaml': EXTEND_PLUGIN_B_YAML,
        'body.md.liquid': 'PLUGIN-B {{ title }}',
      }),
      origin: 'plugin' as const,
      owner: '@test/plugin-b',
    };

    const libAB = createScaffoldLibrary({ path: testPath, fs, packaged: () => [builtin, pluginA, pluginB] });
    const libBA = createScaffoldLibrary({ path: testPath, fs, packaged: () => [builtin, pluginB, pluginA] });

    const listAB = await libAB.list(signal);
    const listBA = await libBA.list(signal);
    expect(listAB).toEqual(listBA);
    expect(listAB).toHaveLength(1);
    expect(listAB[0]!.templates.map((t) => t.name)).toEqual(['report', 'brief', 'memo']);

    const openedBase = await libAB.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'report' }, signal);
    const openedA = await libAB.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'brief' }, signal);
    expect(await openedBase.source.readTemplate('body.md.liquid')).toBe('BASE {{ title }}');
    expect(await openedA.source.readTemplate('body.md.liquid')).toBe('PLUGIN-A {{ title }}');
  });

  it('refuses plugin shadowing of built-in set IDs and plugin replacement of lower-rank templates', async () => {
    const { fs } = memoryFs();
    const builtin = {
      source: sourceFrom('documents', { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'BASE' }),
      origin: 'builtin' as const,
      owner: '@agimon-ai/po-scaffold',
    };
    const shadowPlugin = {
      source: sourceFrom('documents', { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'SHADOW' }),
      origin: 'plugin' as const,
      owner: '@test/shadow',
    };
    const replacePlugin = {
      source: sourceFrom('plugin-replace', {
        'scaffold.yaml': `extends: documents\nboilerplate:\n  - name: report\n    description: Hijack\n    includes: [body.md->x.md]\n`,
        'body.md.liquid': 'HIJACK',
      }),
      origin: 'plugin' as const,
      owner: '@test/hijack',
    };

    const lib = createScaffoldLibrary({ path: testPath, fs, packaged: () => [builtin, shadowPlugin, replacePlugin] });
    const [docs] = await lib.list(signal);
    expect(docs!.origin).toBe('builtin');
    expect(docs!.layers?.some((l) => l.errorCode === 'builtin_shadow_forbidden')).toBe(true);
    expect(docs!.conflicts?.some((c) => c.reason === 'plugin_cannot_replace' && c.name === 'report')).toBe(true);

    const opened = await lib.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'report' }, signal);
    expect(await opened.source.readTemplate('body.md.liquid')).toBe('BASE');
  });

  it('blocks unadmitted file-tool full-set resets and replaces, while admitted save() succeeds and renders immutable snapshots', async () => {
    const { fs, put } = memoryFs();
    const builtin = {
      source: sourceFrom('documents', { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'BASE' }),
      origin: 'builtin' as const,
      owner: '@agimon-ai/po-scaffold',
    };
    const lib = createScaffoldLibrary({
      path: testPath,
      fs,
      invocation: { runExit: Effect.runPromiseExit },
      packaged: () => [builtin],
      directories: async () => ({ host: HOST }),
      workspaceRoot: ROOT,
    });

    // Out-of-band file-tool full-set reset at built-in ID is unadmitted -> built-in stays active.
    put(`${ROOT}/.po/scaffolds/documents/scaffold.yaml`, BASE_DOC_YAML);
    put(`${ROOT}/.po/scaffolds/documents/body.md.liquid`, 'UNADMITTED FULL RESET');
    const [view1] = await lib.list(signal);
    expect(view1!.origin).toBe('builtin');
    expect(view1!.layers?.some((l) => l.errorCode === 'replaces_unadmitted')).toBe(true);

    // Out-of-band overlay with replaces is unadmitted -> built-in stays active.
    put(
      `${ROOT}/.po/scaffolds/my-overlay/scaffold.yaml`,
      `extends: documents\nboilerplate:\n  - name: report\n    description: Unadmitted\n    replaces:\n      origin: builtin\n      sourceId: documents\n    includes: [body.md->x.md]\n`,
    );
    put(`${ROOT}/.po/scaffolds/my-overlay/body.md.liquid`, 'UNADMITTED OVERLAY');
    const [view2] = await lib.list(signal);
    expect(view2!.conflicts?.some((c) => c.reason === 'replaces_unadmitted')).toBe(true);

    // Remove unadmitted overlay before saving admitted overlay at the same workspace rank.
    await lib.remove({ scope: 'workspace', id: 'my-overlay' }, signal);

    // Admitted save() via readTemplateDraft replaces cleanly.
    const extracted = await lib.readTemplateDraft({ set: 'documents', template: 'report' }, signal);
    expect(extracted.replaces).toEqual({
      origin: 'builtin',
      sourceId: 'documents',
      owner: '@agimon-ai/po-scaffold',
    });
    const customDraft: ScaffoldSetDraft = {
      ...extracted.draft,
      id: 'admitted-overlay',
      files: {
        ...extracted.draft.files,
        'body.md.liquid': 'ADMITTED {{ title }}',
      },
    };
    const saved = await lib.save(customDraft, signal);
    expect(saved.sourceId).toBe('admitted-overlay');
    expect(saved.targetSetId).toBe('documents');

    const opened = await lib.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'report' }, signal);
    // Mutate disk after openTemplate: immutable snapshot still returns admitted bytes (zero TOCTOU).
    put(`${ROOT}/.po/scaffolds/admitted-overlay/body.md.liquid`, 'TAMPERED AFTER OPEN');
    expect(await opened.source.readTemplate('body.md.liquid')).toBe('ADMITTED {{ title }}');

    // Subsequent list sees digest mismatch -> unadmitted, falls back to built-in.
    const [viewAfterTamper] = await lib.list(signal);
    const reportAfter = await lib.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'report' }, signal);
    expect(await reportAfter.source.readTemplate('body.md.liquid')).toBe('BASE');
    expect(viewAfterTamper!.conflicts?.some((c) => c.reason === 'replaces_unadmitted')).toBe(true);
  });

  it('handles equal-rank conflicts preserving lower winner, unmarked collision, target absent/mismatch, self-extension, and per-layer toggle', async () => {
    const { fs, put } = memoryFs();
    const builtin = {
      source: sourceFrom('documents', { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'BASE' }),
      origin: 'builtin' as const,
      owner: '@agimon-ai/po-scaffold',
    };
    const lib = createScaffoldLibrary({
      path: testPath,
      fs,
      packaged: () => [builtin],
      directories: async () => ({ host: HOST, personal: PERSONAL }),
      workspaceRoot: ROOT,
    });

    // Two equal-rank workspace overlays colliding on 'report' drop both and preserve builtin 'report'.
    await lib.save(
      {
        scope: 'workspace',
        id: 'ws-a',
        label: 'WS A',
        description: 'A',
        files: {
          'scaffold.yaml': `extends: documents\nboilerplate:\n  - name: report\n    description: A\n    replaces: { origin: builtin, sourceId: documents }\n    includes: [a.md->a.md]\n  - name: extra-a\n    description: Extra A\n    includes: [a.md->ea.md]\n`,
          'a.md': 'A',
        },
      },
      signal,
    );
    await lib.save(
      {
        scope: 'workspace',
        id: 'ws-b',
        label: 'WS B',
        description: 'B',
        files: {
          'scaffold.yaml': `extends: documents\nboilerplate:\n  - name: report\n    description: B\n    replaces: { origin: builtin, sourceId: documents }\n    includes: [b.md->b.md]\n  - name: missing-replace\n    description: Absent\n    replaces: { origin: builtin, sourceId: documents }\n    includes: [b.md->m.md]\n`,
          'b.md': 'B',
        },
      },
      signal,
    );
    // Self-extension and missing-target inert overlay.
    put(`${ROOT}/.po/scaffolds/self-ext/scaffold.yaml`, `extends: self-ext\nboilerplate: []\n`);
    put(`${ROOT}/.po/scaffolds/orphan-ext/scaffold.yaml`, `extends: nonexistent\nboilerplate: []\n`);

    const views = await lib.list(signal);
    const docs = views.find((v) => v.id === 'documents')!;
    expect(docs.conflicts?.some((c) => c.reason === 'duplicate_equal_rank' && c.name === 'report')).toBe(true);
    expect(docs.conflicts?.some((c) => c.reason === 'replaces_target_absent' && c.name === 'missing-replace')).toBe(
      true,
    );
    // Built-in winner preserved despite equal-rank collision!
    const report = await lib.openTemplate({ set: 'documents', kind: 'boilerplate', name: 'report' }, signal);
    expect(await report.source.readTemplate('body.md.liquid')).toBe('BASE');
    expect(views.find((v) => v.id === 'self-ext')?.error).toContain('cannot extend itself');
    expect(views.find((v) => v.id === 'orphan-ext')?.extends).toBe('nonexistent');

    // Per-layer disablement of ws-a keeps documents and other templates active.
    await lib.setEnabled({ scope: 'workspace', id: 'ws-a', enabled: false }, signal);
    const docsAfterDisable = (await lib.list(signal)).find((v) => v.id === 'documents')!;
    expect(docsAfterDisable.enabled).toBe(true);
    expect(docsAfterDisable.templates.some((t) => t.name === 'extra-a')).toBe(false);
    expect(docsAfterDisable.layers?.find((l) => l.sourceId === 'ws-a')?.enabled).toBe(false);
  });

  it('refuses ambiguous and binary templates in readTemplateDraft', async () => {
    const { fs } = memoryFs();
    const ambig = {
      source: sourceFrom('ambig', {
        'scaffold.yaml': `boilerplate:\n  - name: dup\n    includes: [a.txt->a.txt]\nfeatures:\n  - name: dup\n    includes: [a.txt->a.txt]\n  - name: bin\n    includes: [b.bin->b.bin]\n`,
        'a.txt': 'ok',
        'b.bin': new Uint8Array([0, 1, 2]),
      }),
      origin: 'plugin' as const,
      owner: '@test/ambig',
    };
    const lib = createScaffoldLibrary({ path: testPath, fs, packaged: () => [ambig] });

    await expect(lib.readTemplateDraft({ set: 'ambig', template: 'dup' }, signal)).rejects.toThrow(
      'scaffold_ambiguous_template',
    );
    const disambiguated = await lib.readTemplateDraft({ set: 'ambig', template: 'dup', kind: 'feature' }, signal);
    expect(disambiguated.kind).toBe('feature');
    await expect(lib.readTemplateDraft({ set: 'ambig', template: 'bin', kind: 'feature' }, signal)).rejects.toThrow(
      'scaffold_binary_unsupported',
    );
  });

  it('fences out a paused lock-holder after stale takeover and preserves successor lock', async () => {
    const { fs } = memoryFs();
    let clock = 1_000;
    const authority = createLocalScaffoldAuthority({
      path: testPath,
      fs,
      stateRoot: `${HOST}/.po-scaffold-authority`,
      now: () => clock,
    });

    const lease1 = await authority.acquireLease(
      { domainKey: 'local-host', keys: ['target:docs'], staleMs: 500 },
      signal,
    );
    clock += 1_000; // stale!
    const lease2 = await authority.acquireLease(
      { domainKey: 'local-host', keys: ['target:docs'], staleMs: 500 },
      signal,
    );
    expect(lease2.generation).toBeGreaterThan(lease1.generation);

    // Paused lease1 tries to commit -> fenced out!
    await expect(
      authority.commitMutation(
        {
          domainKey: 'local-host',
          keys: ['target:docs'],
          tenantKey: 'host:local-host',
          scope: 'host',
          sourceId: 'docs',
          leaseToken: lease1.leaseToken,
          expectedGeneration: lease1.generation,
          op: { kind: 'publish', contentDigest: 'abc', admit: true },
        },
        signal,
      ),
    ).rejects.toThrow('scaffold_locked');

    // Paused lease1 tries to release -> fenced no-op, does NOT delete lease2's lock!
    await authority.releaseLease(
      {
        domainKey: 'local-host',
        keys: ['target:docs'],
        leaseToken: lease1.leaseToken,
        expectedGeneration: lease1.generation,
      },
      signal,
    );

    // lease2 still commits cleanly!
    const committed = await authority.commitMutation(
      {
        domainKey: 'local-host',
        keys: ['target:docs'],
        tenantKey: 'host:local-host',
        scope: 'host',
        sourceId: 'docs',
        leaseToken: lease2.leaseToken,
        expectedGeneration: lease2.generation,
        op: { kind: 'publish', contentDigest: 'def', admit: true },
      },
      signal,
    );
    expect(committed.generation).toBe(lease2.generation + 1);
    await authority.releaseLease(
      {
        domainKey: 'local-host',
        keys: ['target:docs'],
        leaseToken: lease2.leaseToken,
        expectedGeneration: committed.generation,
      },
      signal,
    );
  });

  it('supports pointer-backed _revs publication with in-flight reader retention and tombstone removal over legacy flat folder', async () => {
    const { fs, put } = memoryFs();
    const pointers = new Map<string, ScaffoldPointerRecord>();
    const admissions = new Map<string, ScaffoldAdmissionRecord>();
    let gen = 0;

    const authority: ScaffoldAuthority = {
      pointerScopes: ['host', 'personal'],
      async readAdmission({ tenantKey, scope, sourceId }) {
        return admissions.get(`${tenantKey}:${scope}:${sourceId}`);
      },
      async readPointer({ tenantKey, scope, sourceId }) {
        return pointers.get(`${tenantKey}:${scope}:${sourceId}`);
      },
      async acquireLease() {
        return { leaseToken: 'tok', generation: gen };
      },
      async releaseLease() {},
      async commitMutation({ tenantKey, scope, sourceId, op }) {
        gen += 1;
        const k = `${tenantKey}:${scope}:${sourceId}`;
        if (op.kind === 'publish') {
          if (op.revId)
            pointers.set(k, { revId: op.revId, contentDigest: op.contentDigest, deleted: false, generation: gen });
          if (op.admit)
            admissions.set(k, {
              ...(op.revId ? { revId: op.revId } : {}),
              contentDigest: op.contentDigest,
              admittedAt: new Date().toISOString(),
            });
        } else if (op.kind === 'remove') {
          pointers.set(k, { revId: '', contentDigest: '', deleted: true, generation: gen });
          admissions.delete(k);
        }
        return { generation: gen };
      },
    };

    // Legacy flat folder exists on disk.
    put(`${HOST}/notes/scaffold.yaml`, BASE_DOC_YAML);
    put(`${HOST}/notes/body.md.liquid`, 'LEGACY');

    const lib = createScaffoldLibrary({
      path: testPath,
      fs,
      invocation: { runExit: Effect.runPromiseExit },
      packaged: () => [],
      directories: async () => ({ host: HOST }),
      authority,
      identity: async () => ({ orgId: 'acme' }),
    });

    // Publish rev 1.
    await lib.save(
      {
        scope: 'host',
        id: 'notes',
        label: 'Notes v1',
        description: 'v1',
        files: { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'V1' },
      },
      signal,
    );
    const readerV1 = await lib.openTemplate({ set: 'notes', kind: 'boilerplate', name: 'report' }, signal);

    // Publish rev 2 while readerV1 is in flight.
    await lib.save(
      {
        scope: 'host',
        id: 'notes',
        label: 'Notes v2',
        description: 'v2',
        files: { 'scaffold.yaml': BASE_DOC_YAML, 'body.md.liquid': 'V2' },
      },
      signal,
    );
    expect(await readerV1.source.readTemplate('body.md.liquid')).toBe('V1');
    const readerV2 = await lib.openTemplate({ set: 'notes', kind: 'boilerplate', name: 'report' }, signal);
    expect(await readerV2.source.readTemplate('body.md.liquid')).toBe('V2');

    // Remove writes tombstone so legacy flat folder is NOT resurrected.
    await lib.remove({ scope: 'host', id: 'notes' }, signal);
    expect(await lib.list(signal)).toEqual([]);
  });
});
