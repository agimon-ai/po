export const CURRENT_DIRECTORY_PREFIX = './';

/**
 * Splits `@scope/name/sub/path` into the package name and its export subpath.
 *
 * A scoped name owns two segments, an unscoped name one. Everything after that
 * is the subpath the package's own `exports` map has to answer for.
 */
export function splitPackageSpecifier(specifier: string): { name: string; subpath: string } {
  const segments = specifier.split('/');
  const nameSegments = specifier.startsWith('@') ? 2 : 1;
  const name = segments.slice(0, nameSegments).join('/');
  const rest = segments.slice(nameSegments).join('/');
  return { name, subpath: rest ? `${CURRENT_DIRECTORY_PREFIX}${rest}` : '.' };
}
