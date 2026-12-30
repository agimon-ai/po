import type { Path } from 'effect';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

export function contentTypeFor(filePath: string, path: Pick<Path.Path, 'extname'>): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Maps a request path to a file inside the asset root.
 *
 * Returns undefined when the result would escape the root, so an encoded
 * traversal cannot read files the bundle was never meant to publish.
 */
export function resolveAssetPath(
  assetsDir: string,
  requestPath: string,
  path: Pick<Path.Path, 'resolve' | 'sep'>,
  urlPath: Pick<Path.Path, 'normalize'>,
): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0')) return undefined;
  const root = path.resolve(assetsDir);
  // URL segments use forward slashes even when the host resolves Windows paths.
  const candidate = path.resolve(root, `.${urlPath.normalize(decoded)}`);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) return undefined;
  return candidate;
}
