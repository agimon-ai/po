import type { StyleSystemFileSystemService, StyleSystemPathService } from '../services/host';

export type ContainmentPath = Pick<StyleSystemPathService, 'relative' | 'sep' | 'isAbsolute'>;
export type AccessFileSystem = Pick<StyleSystemFileSystemService, 'access'>;
export type ReadFileSystem = Pick<StyleSystemFileSystemService, 'readFile'>;

/** True when candidate is root itself or inside it (sibling prefixes like `<root>-evil` are outside). */
export function isContained(root: string, candidate: string, path: ContainmentPath): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function pathExists(filePath: string, fs: AccessFileSystem): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readJson<T = unknown>(filePath: string, fs: ReadFileSystem): Promise<T> {
  const content = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(content) as T;
}
