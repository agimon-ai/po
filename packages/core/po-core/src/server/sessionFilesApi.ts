import type { FileSystem } from '@agimon-ai/po-agent/env';
import { listSessionFiles } from '@agimon-ai/po-agent/sessionFiles';

import { SESSION_FILES_API } from '../constants/sessionFiles';
import type { PoApi } from '../exports/packageApi';
import type { PoPlatform } from '../exports/platform';
import { type PoFileAccess, readAccessibleFile } from '../services/fileAccess';
import { requirePath } from '../services/platformFiles/path';

export { listSessionFiles };
export { SESSION_FILES_API } from '../constants/sessionFiles';

/** Bounded, read-only file completion rooted in the owning session, read through the server's platform fs. */
export function createSessionFilesApi({ fs }: { fs: FileSystem }): PoApi {
  return {
    basePath: 'files',
    start(context) {
      if (context.scope !== 'session' || !context.cwd) throw new Error('File completion requires a session.');
      const cwd = context.cwd;
      let closed = false;
      return {
        async fetch(request) {
          if (closed) return new Response(null, { status: 503 });
          const url = new URL(request.url);
          if (request.method !== 'GET' || url.pathname !== '/') return new Response(null, { status: 404 });
          const query = (url.searchParams.get('q') ?? '').toLowerCase();
          if (query.length > 256) return Response.json({ error: 'File query is too long.' }, { status: 400 });
          try {
            return Response.json({ files: await listSessionFiles(fs, cwd, query, request.signal) });
          } catch {
            return Response.json({ error: 'File completion could not be read.' }, { status: 503 });
          }
        },
        close() {
          closed = true;
        },
      };
    },
  };
}

/** Serves the hub's session `/file` route from open folders; a diskless host reads through its platform files. */
export function sessionFilesApi(fileAccess: PoFileAccess, cwd: string, platform: PoPlatform): PoApi {
  return {
    basePath: SESSION_FILES_API,
    start: () => ({
      fetch: (request) => {
        if (request.method !== 'GET') return Response.json({ error: 'Method not allowed.' }, { status: 405 });
        return readAccessibleFile({
          hostPath: requirePath(platform.path),
          roots: fileAccess.roots(),
          cwd,
          filesystem: platform.env(cwd),
          localFiles: platform.localFiles,
          signal: request.signal,
          path: new URL(request.url).searchParams.get('path'),
          ...(request.headers.get('range') === null ? {} : { range: request.headers.get('range')! }),
          ...(request.headers.get('if-match') === null ? {} : { expectedVersion: request.headers.get('if-match')! }),
        });
      },
      close: () => undefined,
    }),
  };
}
