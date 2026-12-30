import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createScaffoldLibrary } from '@agimon-ai/po-scaffold';
import { expect, it, onTestFinished, vi } from 'vitest';

import { createSpaceService } from '../../src/services/space';
import { createSpaceApi } from '../../src/services/spaceApi';

const testPath = createNodePlatform().path;

vi.mock('@agimon-ai/po-artifact/artifactFiles', async () => ({
  ...(await vi.importActual<object>('../../../../foundations/po-artifact/src/services/artifactFiles/index.edge.ts')),
  ...(await vi.importActual<object>('../../../../foundations/po-artifact/src/dataTypes/artifactAccessErrors.ts')),
}));

vi.mock('virtual:po-worker-crypto', () => vi.importActual('../../../../cli/po-cloudflare/workerCrypto.ts'));

it.each(['template', 'new file'])(
  'races independent template and %s writers through DoFileSystem over R2',
  async (secondWriter) => {
    const { DoFileSystem } = await vi.importActual<{ DoFileSystem: new (store: object, cwd: string) => FileSystem }>(
      '../../../../cli/po-cloudflare/src/composition/doFileSystem.ts',
    );
    const { R2FileStore } = await vi.importActual<{
      R2FileStore: new (bucket: object, root: string, prefix: string, storage: object) => object;
    }>('../../../../cli/po-cloudflare/src/composition/r2FileStore.ts');
    const { fileFixture } = await vi.importActual<{ fileFixture(): { storage: object } }>(
      '../../../../cli/po-cloudflare/tests/support/fileFixture.ts',
    );
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream {
        constructor() {
          super();
        }
      },
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const objects = new Map<string, Uint8Array>();
    const metadata = new Map<string, { version: string; etag: string; customMetadata?: Record<string, string> }>();
    const head = (key: string) =>
      objects.has(key)
        ? { key, size: objects.get(key)!.byteLength, uploaded: new Date(0), ...metadata.get(key) }
        : null;
    const conditionalPuts: string[] = [];
    const target = 'space/report.md';
    let release: () => void = () => undefined;
    const writersAtPublish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bucket = {
      head: async (key: string) => head(key),
      get: async (key: string) =>
        objects.has(key)
          ? {
              ...head(key),
              body: new Response(objects.get(key)!.slice()).body,
              arrayBuffer: async () => objects.get(key)!.slice().buffer,
            }
          : null,
      list: async ({ prefix }: { prefix: string }) => ({
        objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map(head),
        truncated: false,
      }),
      delete: async (keys: string[]) => {
        for (const key of keys) objects.delete(key);
      },
      put: async (
        key: string,
        data: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
        options?: { customMetadata?: Record<string, string>; onlyIf?: { etagDoesNotMatch?: string } },
      ) => {
        const bytes = data instanceof ReadableStream ? await new Response(data).bytes() : new Uint8Array(data);
        if (key === target) {
          conditionalPuts.push(options?.onlyIf?.etagDoesNotMatch ?? 'unconditional');
          if (conditionalPuts.length === 2) release();
          await writersAtPublish;
        }
        if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
        objects.set(key, bytes);
        const version = crypto.randomUUID();
        metadata.set(key, { version, etag: version, customMetadata: options?.customMetadata });
        return head(key);
      },
    };
    const makeApp = (id: string) => {
      const root = '/space';
      const store = Object.assign(new R2FileStore(bucket, root, 'space/', fileFixture().storage), {
        id,
        inBundle: () => false,
        changed: () => undefined,
      });
      const fs = new DoFileSystem(store, root);
      const space = createSpaceService({ path: testPath, personal: { root }, usersRoot: '/space/users' }, fs);
      const library = createScaffoldLibrary({
        path: testPath,
        fs,
        packaged: () => [
          {
            origin: 'plugin',
            owner: 'test',
            source: {
              id: 'documents',
              label: 'Documents',
              description: '',
              readTemplate: async (file) =>
                file === 'scaffold.yaml'
                  ? JSON.stringify({
                      boilerplate: [
                        {
                          name: 'report',
                          destinations: ['space'],
                          includes: ['seed.md->report.md'],
                        },
                      ],
                    })
                  : file === 'seed.md'
                    ? id
                    : '',
            },
          },
        ],
      });
      return createSpaceApi(space, fs, { path: testPath, templatesFor: () => library });
    };
    const a = makeApp('first');
    const b = makeApp('second');
    const fromTemplate = (app: typeof a) =>
      app.request('/from-template', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          space: 'personal',
          set: 'documents',
          boilerplate: 'report',
          variables: {},
          expectedPath: 'report.md',
        }),
      });
    const results = await Promise.all([
      fromTemplate(a),
      secondWriter === 'template'
        ? fromTemplate(b)
        : b.request('/content?path=report.md', {
            method: 'PUT',
            headers: { 'x-create-only': 'true' },
            body: 'second',
          }),
    ]);
    expect(conditionalPuts).toEqual(['*', '*']);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)?.status).toBe(409);
    expect(new TextDecoder().decode(objects.get(target))).toBe(results[0].ok ? 'first' : 'second');
    expect([...objects.keys()]).toEqual([target]);
  },
);
