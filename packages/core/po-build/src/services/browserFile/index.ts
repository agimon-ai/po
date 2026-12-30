import {
  BACKEND_GROUP,
  DEFAULT_ROUTING_ROOT,
  FRONTEND_GROUP,
  NATIVE_PLATFORM,
  ROUTING_ROOT_ALIAS,
} from '../../constants/layout';
import { classifySegment } from '../segments';

/** The segments below the routing root, or undefined when the path is not routed. */
function routedSegments(relativePath: string): readonly string[] | undefined {
  for (const root of [DEFAULT_ROUTING_ROOT, ROUTING_ROOT_ALIAS]) {
    if (relativePath.startsWith(`${root}/`)) return relativePath.slice(root.length + 1).split('/');
  }
  return undefined;
}

/** Whether a routed path sits on the `(frontend)` side, the way the scan reads it. */
function isFrontendPath(relativePath: string): boolean {
  const segments = routedSegments(relativePath);
  if (segments === undefined || segments.length < 2) return false;

  // The first side group decides the side, the way the scan reads it.
  for (const folder of segments.slice(0, -1)) {
    const segment = classifySegment(folder);
    if (segment.kind !== 'group') continue;
    if (segment.name === BACKEND_GROUP || segment.name === FRONTEND_GROUP) return segment.name === FRONTEND_GROUP;
  }
  return false;
}

/** Whether a filename names the native platform anywhere between its name and extension. */
function namesNative(relativePath: string): boolean {
  const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  // `.native.stories.tsx` and `.native.test.ts` are native code too, so this
  // reads every middle part rather than only the platform slot.
  return fileName.split('.').slice(1, -1).includes(NATIVE_PLATFORM);
}

/**
 * Whether a package-relative path holds code the native app bundles.
 *
 * A `(frontend)` file that names `.native`, including the private helpers and
 * stories colocated beside a surface. It imports React Native, never the DOM.
 *
 * Path in, answer out: nothing here reads the file or the filesystem.
 */
export function isNativeFile(relativePath: string): boolean {
  return isFrontendPath(relativePath) && namesNative(relativePath);
}

/**
 * Whether a package-relative path holds code the cockpit bundles.
 *
 * Po has no terminal host, so the `(frontend)` side is browser-bound,
 * including the private folders colocated beside a surface. The one
 * exception is a `.native` file, which only the native app reads.
 *
 * Path in, answer out: nothing here reads the file or the filesystem.
 */
export function isBrowserFile(relativePath: string): boolean {
  return isFrontendPath(relativePath) && !namesNative(relativePath);
}
