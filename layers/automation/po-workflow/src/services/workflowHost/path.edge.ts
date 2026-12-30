import { path } from 'virtual:po-worker-path';

export { path, path as posix };
export const { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } = path;
