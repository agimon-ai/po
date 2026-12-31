/**
 * SpecDiscoveryService Tests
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

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { nodeSpecDiscoveryFs } from '../../src/container/index';
import { SpecDiscoveryService } from '../../src/services/SpecDiscoveryService';

describe('SpecDiscoveryService', () => {
  const service = new SpecDiscoveryService(path, nodeSpecDiscoveryFs());
  const testDir = join(tmpdir(), `spec-discovery-test-${Date.now()}`);

  beforeAll(() => {
    // Create test directory structure
    mkdirSync(testDir, { recursive: true });

    // Create a mock e2e project
    const projectDir = join(testDir, 'test-e2e');
    mkdirSync(projectDir, { recursive: true });

    // Create playwright.config.ts
    writeFileSync(
      join(projectDir, 'playwright.config.ts'),
      `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './specs',
});`,
    );

    // Create specs directory with test files
    const specsDir = join(projectDir, 'specs');
    mkdirSync(specsDir, { recursive: true });

    // Create a spec without argsSchema
    writeFileSync(
      join(specsDir, 'basic.spec.ts'),
      `import { test, expect } from '@playwright/test';
test('basic test', async ({ page }) => {
  await page.goto('/');
});`,
    );

    // Create a spec with argsSchema
    writeFileSync(
      join(specsDir, 'parameterized.spec.ts'),
      `import { test, expect } from '@playwright/test';
import * as Schema from 'effect/Schema';

export const argsSchema = Schema.Struct({
  username: Schema.String,
  password: Schema.String,
});

test('parameterized test', async ({ page }) => {
  await page.goto('/login');
});`,
    );

    // Create a nested spec
    const nestedDir = join(specsDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(
      join(nestedDir, 'nested.spec.ts'),
      `import { test } from '@playwright/test';
test('nested test', async () => {});`,
    );
  });

  afterAll(() => {
    // Cleanup test directory
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('discoverProjects', () => {
    it('should discover e2e projects with playwright.config.ts', async () => {
      const projects = await service.discoverProjects(testDir);

      expect(projects).toHaveLength(1);
      expect(projects[0].name).toBe('test-e2e');
      expect(projects[0].configPath).toContain('playwright.config.ts');
    });

    it('should parse testDir from config', async () => {
      const projects = await service.discoverProjects(testDir);

      expect(projects[0].testDir).toBe('specs');
    });

    it('should include specs in discovered projects', async () => {
      const projects = await service.discoverProjects(testDir);

      expect(projects[0].specs).toHaveLength(3);
    });

    it('should return empty array for directory without e2e projects', async () => {
      const emptyDir = join(testDir, 'empty');
      mkdirSync(emptyDir, { recursive: true });

      const projects = await service.discoverProjects(emptyDir);

      expect(projects).toHaveLength(0);
    });
  });

  describe('getProjectSpecs', () => {
    it('should return all spec files in project', async () => {
      const projectPath = join(testDir, 'test-e2e');
      const specs = await service.getProjectSpecs(projectPath);

      expect(specs).toHaveLength(3);
      expect(specs.map((s) => s.name)).toContain('basic.spec.ts');
      expect(specs.map((s) => s.name)).toContain('parameterized.spec.ts');
      expect(specs.map((s) => s.name)).toContain('nested.spec.ts');
    });

    it('should throw error if no playwright.config.ts found', async () => {
      const invalidPath = join(testDir, 'nonexistent');

      await expect(service.getProjectSpecs(invalidPath)).rejects.toThrow('No playwright.config.ts found');
    });

    it('should return empty array if testDir does not exist', async () => {
      // Create project with config but no specs directory
      const emptyProject = join(testDir, 'empty-project');
      mkdirSync(emptyProject, { recursive: true });
      writeFileSync(join(emptyProject, 'playwright.config.ts'), `export default { testDir: './nonexistent' };`);

      const specs = await service.getProjectSpecs(emptyProject);

      expect(specs).toHaveLength(0);
    });
  });

  describe('getSpecInfo', () => {
    it('should return spec info for valid spec file', async () => {
      const specPath = join(testDir, 'test-e2e', 'specs', 'basic.spec.ts');
      const projectPath = join(testDir, 'test-e2e');

      const info = await service.getSpecInfo(specPath, projectPath);

      expect(info.name).toBe('basic.spec.ts');
      expect(info.relativePath).toBe('specs/basic.spec.ts');
      expect(info.hasArgsSchema).toBe(false);
    });

    it('should detect hasArgsSchema when spec exports argsSchema', async () => {
      const specPath = join(testDir, 'test-e2e', 'specs', 'parameterized.spec.ts');

      const info = await service.getSpecInfo(specPath);

      expect(info.hasArgsSchema).toBe(true);
    });

    it('should throw error for nonexistent spec file', async () => {
      await expect(service.getSpecInfo('/nonexistent/path.spec.ts')).rejects.toThrow('Spec file not found');
    });
  });

  describe('filterSpecs', () => {
    it('should filter by project name', async () => {
      const specs = await service.filterSpecs(testDir, { projectName: 'test-e2e' });

      expect(specs).toHaveLength(3);
    });

    it('should filter by spec pattern', async () => {
      const specs = await service.filterSpecs(testDir, { specPattern: 'basic*' });

      expect(specs).toHaveLength(1);
      expect(specs[0].name).toBe('basic.spec.ts');
    });

    it('should filter by both project and pattern', async () => {
      const specs = await service.filterSpecs(testDir, {
        projectName: 'test-e2e',
        specPattern: '*nested*',
      });

      expect(specs).toHaveLength(1);
      expect(specs[0].name).toBe('nested.spec.ts');
    });

    it('should return empty array when no matches', async () => {
      const specs = await service.filterSpecs(testDir, { projectName: 'nonexistent' });

      expect(specs).toHaveLength(0);
    });
  });
});
