import { win32 } from 'node:path';

import { Path } from 'effect';

import { BoundaryResolver, normalizePath } from '../../src/services/boundaryResolver';
import type { BoundaryConfig } from '../../src/types/vibeLint';
import { testPath } from '../testPath';

function makeBoundary(name: string, pattern: string, id?: string): BoundaryConfig {
  return id ? { id, name, pattern } : { name, pattern };
}

describe('BoundaryResolver', () => {
  const resolver = new BoundaryResolver(testPath);

  it('uses injected Windows drive and UNC semantics for config-relative globs', () => {
    const windows = Path.make({ ...testPath, ...win32 });
    const resolver = new BoundaryResolver(windows);
    const boundaries = [makeBoundary('config', 'src/config/**')];
    for (const root of ['C:\\repo', '\\\\host\\share\\repo']) {
      const file = win32.join(root, 'src', 'config', 'app.ts');
      expect(resolver.resolve(file, boundaries, root)?.boundary).toBe('config');
    }
    expect(normalizePath(windows, 'D:\\repo\\app.ts', 'C:\\repo')).toBe('D:\\repo\\app.ts');
  });

  it('matches file against static boundary pattern without variable', () => {
    const boundaries = [makeBoundary('config', 'src/config/**')];

    const result = resolver.resolve('src/config/app.ts', boundaries);

    expect(result).toEqual({
      boundaryId: 'config',
      boundary: 'config',
      name: 'config',
      pattern: 'src/config/**',
    });
  });

  it('extracts variable from boundary pattern', () => {
    const boundaries = [makeBoundary('system', 'src/systems/{name}/**')];

    const result = resolver.resolve('src/systems/auth/service.ts', boundaries);

    expect(result).not.toBeNull();
    expect(result!.name).toBe('auth');
    expect(result!.boundaryId).toBe('system:auth');
  });

  it('returns concrete pattern with extracted variable', () => {
    const boundaries = [makeBoundary('system', 'src/systems/{name}/**')];

    const result = resolver.resolve('src/systems/billing/handler.ts', boundaries);

    expect(result).toEqual({
      boundaryId: 'system:billing',
      boundary: 'system',
      name: 'billing',
      pattern: 'src/systems/billing/**',
    });
  });

  it('returns null when no boundary matches', () => {
    const boundaries = [makeBoundary('system', 'src/systems/{name}/**'), makeBoundary('config', 'src/config/**')];

    const result = resolver.resolve('lib/utils/helpers.ts', boundaries);

    expect(result).toBeNull();
  });

  it('first matching boundary wins', () => {
    const boundaries = [makeBoundary('first', 'src/**'), makeBoundary('second', 'src/systems/**')];

    const result = resolver.resolve('src/systems/auth/index.ts', boundaries);

    expect(result).not.toBeNull();
    expect(result!.boundary).toBe('first');
  });

  it('returns allowed import patterns from the matching boundary', () => {
    const boundaries: BoundaryConfig[] = [
      { name: 'api', pattern: 'src/api/**', allowedImports: ['src/api/**', 'src/shared/**'] },
    ];

    const result = resolver.resolve('src/api/handler.ts', boundaries);

    expect(result?.allowedImports).toEqual(['src/api/**', 'src/shared/**']);
  });

  it('resolves variables inside allowed import patterns', () => {
    const boundaries: BoundaryConfig[] = [
      {
        name: 'system',
        pattern: 'src/systems/{name}/**',
        allowedImports: ['src/systems/{name}/**', 'src/shared/**'],
      },
    ];

    const result = resolver.resolve('src/systems/auth/handler.ts', boundaries);

    expect(result?.allowedImports).toEqual(['src/systems/auth/**', 'src/shared/**']);
  });

  it('handles boundary pattern with variable matching nested path', () => {
    const boundaries = [makeBoundary('system', 'src/systems/{name}/**')];

    const result = resolver.resolve('src/systems/auth/service.ts', boundaries);

    expect(result).toEqual({
      boundaryId: 'system:auth',
      boundary: 'system',
      name: 'auth',
      pattern: 'src/systems/auth/**',
    });
  });

  it('returns null for file path shorter than prefix', () => {
    const boundaries = [makeBoundary('system', 'src/systems/{name}/**')];

    const result = resolver.resolve('src/systems', boundaries);

    expect(result).toBeNull();
  });

  it('uses explicit id from config when provided', () => {
    const boundaries = [makeBoundary('config', 'src/config/**', 'custom-id')];

    const result = resolver.resolve('src/config/app.ts', boundaries);

    expect(result).not.toBeNull();
    expect(result!.boundaryId).toBe('custom-id');
    expect(result!.boundary).toBe('config');
  });

  describe('absolute path normalization', () => {
    it('normalizes absolute file path relative to configRoot', () => {
      const boundaries = [makeBoundary('config', 'src/config/**')];

      const result = resolver.resolve('/project/root/src/config/app.ts', boundaries, '/project/root');

      expect(result).not.toBeNull();
      expect(result!.boundaryId).toBe('config');
    });

    it('returns null when absolute path is outside configRoot', () => {
      const boundaries = [makeBoundary('config', 'src/config/**')];

      const result = resolver.resolve('/other/project/src/config/app.ts', boundaries, '/project/root');

      expect(result).toBeNull();
    });

    it('works with relative paths even when configRoot is provided', () => {
      const boundaries = [makeBoundary('config', 'src/config/**')];

      const result = resolver.resolve('src/config/app.ts', boundaries, '/project/root');

      expect(result).not.toBeNull();
    });
  });

  describe('normalizePath utility', () => {
    it('returns as-is when no configRoot', () => {
      expect(normalizePath(testPath, '/abs/path/file.ts')).toBe('/abs/path/file.ts');
    });

    it('returns as-is for relative paths', () => {
      expect(normalizePath(testPath, 'src/file.ts', '/project')).toBe('src/file.ts');
    });

    it('strips configRoot prefix from absolute paths', () => {
      expect(normalizePath(testPath, '/project/src/file.ts', '/project')).toBe('src/file.ts');
    });
  });
});
