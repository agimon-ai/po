import { CANVAS_FILE_SUFFIX, CANVAS_TEMPORARY_PREFIX } from '../../../../../constants/infiniteCanvas';

/** A board file in the repository, as the Artifacts section lists it. */
export interface WorkspaceBoard {
  path: string;
  /** The file name without `.canvas.json`. */
  name: string;
  /** The folder holding it, `''` at the repository root. */
  folder: string;
}

/** `checkout/page-map.canvas.json` and `temporary:page-map.canvas.json` read as `page-map`. */
export function boardName(path: string): string {
  const relative = path.startsWith(CANVAS_TEMPORARY_PREFIX) ? path.slice(CANVAS_TEMPORARY_PREFIX.length) : path;
  const name = relative.split('/').at(-1) ?? relative;
  return name.endsWith(CANVAS_FILE_SUFFIX) ? name.slice(0, -CANVAS_FILE_SUFFIX.length) : name;
}

/** Repository boards matching the person's search (any part of the path, any case), sorted by path. */
export function workspaceBoards(paths: readonly string[], query: string): WorkspaceBoard[] {
  const needle = query.trim().toLowerCase();
  return paths
    .filter((path) => path.endsWith(CANVAS_FILE_SUFFIX) && path.toLowerCase().includes(needle))
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({ path, name: boardName(path), folder: path.split('/').slice(0, -1).join('/') }));
}
