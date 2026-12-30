/**
 * SkillService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with temporary directories for file system operations
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Use temporary directories for file system tests
 * - Test behavior, not implementation
 */

import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createNodeProxyHost } from '../../src/bin/nodeHost';
import { SkillService } from '../../src/services/SkillService';

describe('SkillService', () => {
  let tempDir: string;
  let skillsDir: string;

  beforeEach(async () => {
    // Create a unique temp directory for each test
    tempDir = join(tmpdir(), `skill-service-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    skillsDir = join(tempDir, 'skills');
    await mkdir(skillsDir, { recursive: true });
  });

  afterEach(async () => {
    // Clean up temp directory
    await rm(tempDir, { recursive: true, force: true });
  });

  it('does not open a watch after stop during directory discovery', async () => {
    const watch = vi.fn();
    const host = createNodeProxyHost({ watch });
    let finish!: () => void;
    vi.spyOn(host.fs, 'access').mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const service = new SkillService(tempDir, ['skills'], { host });
    const starting = service.startWatching();
    service.stopWatching();
    finish();
    await starting;
    expect(watch).not.toHaveBeenCalled();
  });

  it('invalidates on unnamed events and drains the watch loop on disposal', async () => {
    const invalidated = vi.fn();
    const released = vi.fn();
    const host = createNodeProxyHost({
      async *watch(_directory, options) {
        const aborted = new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve()));
        yield { eventType: 'rename', filename: null };
        await aborted;
        released();
      },
    });
    const service = new SkillService(tempDir, ['skills'], { host, onCacheInvalidated: invalidated });
    await service.startWatching();
    await vi.waitFor(() => expect(invalidated).toHaveBeenCalledOnce());
    await service.dispose();
    expect(released).toHaveBeenCalledOnce();
  });

  it('does not install polling after stop during the initial snapshot', async () => {
    const host = createNodeProxyHost({
      watch() {
        throw Object.assign(new Error('limit'), { code: 'EMFILE' });
      },
    });
    let finish!: () => void;
    const listing = vi.spyOn(host.fs, 'readdir').mockReturnValue(
      new Promise<[]>((resolve) => {
        finish = () => resolve([]);
      }),
    );
    const service = new SkillService(tempDir, ['skills'], { host });
    await service.startWatching();
    await vi.waitFor(() => expect(listing).toHaveBeenCalledOnce());
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      const disposing = service.dispose();
      finish();
      await disposing;
      expect(interval).not.toHaveBeenCalled();
    } finally {
      interval.mockRestore();
    }
  });

  describe('cache behavior', () => {
    it('should cache skills after first load', async () => {
      // Arrange: Create a skill file
      const skillDir = join(skillsDir, 'test-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Test content`,
      );

      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act: Load skills twice
      const firstLoad = await service.getSkills();
      const secondLoad = await service.getSkills();

      // Assert: Both should return same cached result
      expect(firstLoad).toHaveLength(1);
      expect(secondLoad).toBe(firstLoad); // Same reference (cached)
    });

    it('should clear cache when clearCache is called', async () => {
      // Arrange: Create a skill file
      const skillDir = join(skillsDir, 'test-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Test content`,
      );

      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act: Load skills, clear cache, load again
      const firstLoad = await service.getSkills();
      service.clearCache();
      const secondLoad = await service.getSkills();

      // Assert: Different references after cache clear
      expect(firstLoad).toHaveLength(1);
      expect(secondLoad).toHaveLength(1);
      expect(secondLoad).not.toBe(firstLoad); // Different reference (reloaded)
    });

    it('should call onCacheInvalidated callback when cache is cleared by file watcher', async () => {
      // Arrange
      const onCacheInvalidated = vi.fn();
      const skillDir = join(skillsDir, 'test-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---
name: test-skill
description: A test skill
---
Test content`,
      );

      const service = new SkillService(tempDir, ['skills'], { onCacheInvalidated, host: createNodeProxyHost() });

      // Pre-populate the cache
      await service.getSkills();

      // Act: Start watching, then repeatedly modify the SKILL.md file until the
      // watcher reports the change. fs.watch (FSEvents on macOS) can drop events
      // fired during its warm-up window, and its delivery latency varies with
      // system load, so a single modify + fixed sleep is racy under CI. Retrying
      // until the callback fires exits as soon as the event lands and removes both
      // races; the deadline guards against a genuinely broken watcher.
      await service.startWatching();

      const deadline = Date.now() + 8000;
      while (onCacheInvalidated.mock.calls.length === 0 && Date.now() < deadline) {
        await appendFile(join(skillDir, 'SKILL.md'), '\nModified content');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // Stop watching
      service.stopWatching();

      // Assert: Callback should have been called
      expect(onCacheInvalidated).toHaveBeenCalled();
    }, 15000);

    it('should not call onCacheInvalidated for non-SKILL.md files', async () => {
      // Arrange
      const onCacheInvalidated = vi.fn();
      const service = new SkillService(tempDir, ['skills'], { onCacheInvalidated, host: createNodeProxyHost() });

      // Act: Start watching and create a non-SKILL.md file
      await service.startWatching();

      // Give the watcher time to initialize
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Create a non-skill file
      await writeFile(join(skillsDir, 'README.md'), 'Not a skill file');

      // Wait for the file system event to be processed
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Stop watching
      service.stopWatching();

      // Assert: Callback should not have been called
      expect(onCacheInvalidated).not.toHaveBeenCalled();
    });
  });

  describe('startWatching and stopWatching', () => {
    it('should start and stop without errors', async () => {
      // Arrange
      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act & Assert: Should not throw
      await expect(service.startWatching()).resolves.not.toThrow();
      service.stopWatching();
    });

    it('should handle non-existent directories gracefully', async () => {
      // Arrange: Use a non-existent path
      const service = new SkillService(tempDir, ['non-existent-skills'], { host: createNodeProxyHost() });

      // Act & Assert: Should not throw
      await expect(service.startWatching()).resolves.not.toThrow();
      service.stopWatching();
    });

    it('should stop existing watchers when startWatching is called again', async () => {
      // Arrange
      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act: Start watching twice
      await service.startWatching();
      await service.startWatching(); // Should stop first watcher

      // Assert: Should not throw and cleanup should work
      service.stopWatching();
    });
  });

  describe('getSkill', () => {
    it('should return skill by name after cache is populated', async () => {
      // Arrange: Create a skill file
      const skillDir = join(skillsDir, 'my-skill');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---
name: my-skill
description: My test skill
---
Skill content`,
      );

      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act
      const skill = await service.getSkill('my-skill');

      // Assert
      expect(skill).toBeDefined();
      expect(skill?.name).toBe('my-skill');
      expect(skill?.description).toBe('My test skill');
    });

    it('should return undefined for non-existent skill', async () => {
      // Arrange
      const service = new SkillService(tempDir, ['skills'], { host: createNodeProxyHost() });

      // Act
      const skill = await service.getSkill('non-existent');

      // Assert
      expect(skill).toBeUndefined();
    });
  });
});
