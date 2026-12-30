/**
 * SetupRunner Tests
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

import type { Browser, BrowserContext, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SetupContext, SetupRunner } from '../../src/services/SetupRunner';
import type { ISpecBundlerService } from '../../src/services/SpecBundlerService';

// Mock the SpecBundlerService
const mockBundler: ISpecBundlerService = {
  bundle: vi.fn(),
  bundleWithHooks: vi.fn(),
};

// Mock browser context
const mockContext: SetupContext = {
  browser: {} as Browser,
  context: {} as BrowserContext,
  page: {} as Page,
};

describe('SetupRunner', () => {
  let service: SetupRunner;

  beforeEach(() => {
    vi.clearAllMocks();
    // Create service with mocked bundler using reflection to bypass DI
    service = new (SetupRunner as new (bundler: ISpecBundlerService) => SetupRunner)(mockBundler);
  });

  describe('runSetup', () => {
    it('should return success false when bundle throws error', async () => {
      vi.mocked(mockBundler.bundle).mockRejectedValueOnce(new Error('Bundle failed'));

      const result = await service.runSetup('/path/to/setup.ts', 'default', mockContext);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Setup failed');
      expect(result.state).toEqual({});
    });

    it('should call bundler.bundle with setup path', async () => {
      const mockCleanup = vi.fn();
      vi.mocked(mockBundler.bundle).mockResolvedValueOnce({
        outputPath: '/tmp/bundled.js',
        cleanup: mockCleanup,
      });

      // The import will fail since the file doesn't exist, but we're testing the bundler call
      await service.runSetup('/path/to/setup.ts', 'default', mockContext);

      expect(mockBundler.bundle).toHaveBeenCalledWith('/path/to/setup.ts');
      expect(mockCleanup).toHaveBeenCalled();
    });

    it('should call cleanup even when import fails', async () => {
      const mockCleanup = vi.fn();
      vi.mocked(mockBundler.bundle).mockResolvedValueOnce({
        outputPath: '/nonexistent/path.js',
        cleanup: mockCleanup,
      });

      const result = await service.runSetup('/path/to/setup.ts', 'default', mockContext);

      expect(result.success).toBe(false);
      expect(mockCleanup).toHaveBeenCalled();
    });
  });
});
