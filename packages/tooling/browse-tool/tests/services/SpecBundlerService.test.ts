/**
 * SpecBundlerService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SpecBundlerBuildError,
  SpecBundlerIoError,
  SpecBundlerNoOutputError,
} from '../../src/dataTypes/specBundlerErrors';
import { SpecBundlerService } from '../../src/services/SpecBundlerService';

const MOCK_SPEC_PATH = '/path/to/spec.ts';
const MOCK_SPEC_BASENAME = 'spec.ts';
const MOCK_SYNTAX_ERROR = 'Syntax error in spec file';
const MOCK_ROOT_CAUSE = 'root cause';
const MOCK_CLEANUP_FAILURE = 'cleanup failed';
const MOCK_STDERR_DETAIL = 'some stderr detail';

const ERROR_NAME_BUILD = 'SpecBundlerBuildError';
const ERROR_NAME_NO_OUTPUT = 'SpecBundlerNoOutputError';
const ERROR_CODE_BUILD_FAILED = 'SPEC_BUNDLER_BUILD_FAILED';
const ERROR_CODE_NO_OUTPUT = 'SPEC_BUNDLER_NO_OUTPUT';

const mockEsbuildBuild = vi.hoisted(() => vi.fn());
const mockEsbuildLoad = vi.hoisted(() => vi.fn());

const createMockFs = () => ({
  access: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  symlink: vi.fn().mockResolvedValue(undefined),
  realpath: vi.fn(),
  tmpdir: () => tmpdir(),
  fileURLToPath: (url: string | URL) => fileURLToPath(url),
});

vi.mock('esbuild', () => {
  mockEsbuildLoad();
  return { build: mockEsbuildBuild };
});

describe('SpecBundlerService', () => {
  it('loads esbuild only on demand and shares its module across bundles', async () => {
    const service = new SpecBundlerService(path, createMockFs());
    expect(mockEsbuildLoad).not.toHaveBeenCalled();
    mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
    await Promise.all([service.bundle(MOCK_SPEC_PATH), service.bundle('/path/to/other.ts')]);
    expect(mockEsbuildLoad).toHaveBeenCalledTimes(1);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts an existing link only for the same dependency tree', async () => {
    const mockFs = createMockFs();
    const service = new SpecBundlerService(path, mockFs);
    const exists = Object.assign(new Error('exists'), { code: 'EEXIST' });
    mockFs.symlink.mockRejectedValueOnce(exists).mockRejectedValueOnce(exists);
    mockFs.realpath.mockResolvedValueOnce('/deps').mockResolvedValueOnce('/deps');
    await service.bundle(MOCK_SPEC_PATH);
    mockFs.realpath.mockResolvedValueOnce('/other').mockResolvedValueOnce('/deps');
    await expect(service.bundle(MOCK_SPEC_PATH)).rejects.toThrow(SpecBundlerIoError);
  });

  it('surfaces link creation failures before bundling', async () => {
    const mockFs = createMockFs();
    const cause = Object.assign(new Error('denied'), { code: 'EACCES' });
    mockFs.symlink.mockRejectedValueOnce(cause);
    await expect(new SpecBundlerService(path, mockFs).bundle(MOCK_SPEC_PATH)).rejects.toMatchObject({ cause });
  });

  describe('bundle via esbuild', () => {
    it('should return UUID-unique bundled output path when build succeeds', async () => {
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const service = new SpecBundlerService(path, createMockFs());

      const result = await service.bundle(MOCK_SPEC_PATH);

      expect(result.outputPath).toMatch(/spec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/);
      expect(mockEsbuildBuild).toHaveBeenCalledWith(expect.objectContaining({ outfile: result.outputPath }));
      expect(result.cleanup).toBeInstanceOf(Function);
    });

    it('should generate 1000 unique output paths for concurrent same-basename specs', async () => {
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const service = new SpecBundlerService(path, createMockFs());

      const results = await Promise.all(
        Array.from({ length: 1000 }, (_, i) => service.bundle(`/dir-${i}/shared.spec.ts`)),
      );
      const uniquePaths = new Set(results.map((r) => r.outputPath));

      expect(uniquePaths.size).toBe(1000);
      for (const outputPath of uniquePaths) {
        expect(outputPath).toMatch(/shared\.spec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/);
      }
    });

    it('should restore __HOOKS_SOURCE_DIR__ in finally when bundling with hooks', async () => {
      mockEsbuildBuild.mockClear();
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const service = new SpecBundlerService(path, createMockFs());

      const result = await service.bundleWithHooks({
        specPath: MOCK_SPEC_PATH,
        hooksPath: '/path/to/hooks.ts',
      });

      const call = mockEsbuildBuild.mock.calls[0]?.[0] as { stdin?: { contents?: string } };
      expect(result.outputPath).toMatch(
        /spec-with-hooks-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/,
      );
      expect(call.stdin?.contents).toContain('try {');
      expect(call.stdin?.contents).toContain('} finally {');
      expect(call.stdin?.contents).toContain('delete process.env.__HOOKS_SOURCE_DIR__;');
      expect(call.stdin?.contents).toContain('process.env.__HOOKS_SOURCE_DIR__ = __savedHooksSourceDir;');
    });

    it('should throw SpecBundlerBuildError when esbuild reports errors', async () => {
      mockEsbuildBuild.mockResolvedValue({
        errors: [{ text: MOCK_SYNTAX_ERROR }],
        warnings: [],
      });
      const service = new SpecBundlerService(path, createMockFs());

      await expect(service.bundle(MOCK_SPEC_PATH)).rejects.toThrow(SpecBundlerBuildError);
    });

    it('should throw SpecBundlerBuildError when esbuild build throws', async () => {
      mockEsbuildBuild.mockRejectedValue(new Error(MOCK_SYNTAX_ERROR));
      const service = new SpecBundlerService(path, createMockFs());

      await expect(service.bundle(MOCK_SPEC_PATH)).rejects.toThrow(SpecBundlerBuildError);
    });

    it('should include error message from esbuild in SpecBundlerBuildError', async () => {
      mockEsbuildBuild.mockRejectedValue(new Error(MOCK_SYNTAX_ERROR));
      const service = new SpecBundlerService(path, createMockFs());

      await expect(service.bundle(MOCK_SPEC_PATH)).rejects.toThrow(MOCK_SYNTAX_ERROR);
    });

    it('should call esbuild with bundle true and platform node', async () => {
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const service = new SpecBundlerService(path, createMockFs());

      await service.bundle(MOCK_SPEC_PATH);

      expect(mockEsbuildBuild).toHaveBeenCalledWith(
        expect.objectContaining({ bundle: true, platform: 'node', format: 'esm' }),
      );
    });
  });

  describe('cleanup behavior', () => {
    it('should resolve without error when cleanup succeeds', async () => {
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const service = new SpecBundlerService(path, createMockFs());

      const result = await service.bundle(MOCK_SPEC_PATH);

      await expect(result.cleanup()).resolves.toBeUndefined();
    });

    it('should log and resolve without error when cleanup file deletion fails', async () => {
      mockEsbuildBuild.mockResolvedValue({ errors: [], warnings: [] });
      const mockFs = createMockFs();
      const cleanupError = new Error(MOCK_CLEANUP_FAILURE);
      mockFs.unlink.mockRejectedValue(cleanupError);
      const service = new SpecBundlerService(path, mockFs);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const result = await service.bundle(MOCK_SPEC_PATH);
        await expect(result.cleanup()).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to clean up temporary file'), cleanupError);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('error classes', () => {
    it('should create SpecBundlerBuildError with correct properties', () => {
      const cause = new Error(MOCK_ROOT_CAUSE);

      const error = new SpecBundlerBuildError({ specPath: MOCK_SPEC_PATH, buildErrors: MOCK_SYNTAX_ERROR, cause });

      expect(error.name).toBe(ERROR_NAME_BUILD);
      expect(error.code).toBe(ERROR_CODE_BUILD_FAILED);
      expect(error.specPath).toBe(MOCK_SPEC_PATH);
      expect(error.buildErrors).toBe(MOCK_SYNTAX_ERROR);
      expect(error.message).toContain(MOCK_SPEC_BASENAME);
      expect(error.message).toContain(MOCK_SYNTAX_ERROR);
      expect(error.cause).toBe(cause);
      expect(error.recovery).toBeDefined();
    });

    it('should create SpecBundlerNoOutputError with stderr detail', () => {
      const error = new SpecBundlerNoOutputError({ specPath: MOCK_SPEC_PATH, stderr: MOCK_STDERR_DETAIL });

      expect(error.name).toBe(ERROR_NAME_NO_OUTPUT);
      expect(error.code).toBe(ERROR_CODE_NO_OUTPUT);
      expect(error.specPath).toBe(MOCK_SPEC_PATH);
      expect(error.stderr).toBe(MOCK_STDERR_DETAIL);
      expect(error.message).toContain(MOCK_SPEC_BASENAME);
      expect(error.message).toContain(MOCK_STDERR_DETAIL);
      expect(error.recovery).toBeDefined();
    });

    it('should create SpecBundlerNoOutputError without stderr', () => {
      const error = new SpecBundlerNoOutputError({ specPath: MOCK_SPEC_PATH });

      expect(error.message).toContain(MOCK_SPEC_BASENAME);
      expect(error.stderr).toBeUndefined();
    });

    it('should create SpecBundlerIoError with correct properties', () => {
      const error = new SpecBundlerIoError({ operation: 'Failed to create directory', targetPath: '/tmp/test' });

      expect(error.name).toBe('SpecBundlerIoError');
      expect(error.code).toBe('SPEC_BUNDLER_IO_FAILED');
      expect(error.operation).toBe('Failed to create directory');
      expect(error.targetPath).toBe('/tmp/test');
      expect(error.recovery).toBeDefined();
    });
  });
});
