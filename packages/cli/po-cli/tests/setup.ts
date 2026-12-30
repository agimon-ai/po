import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Do not preload configuration loaders before test-module mocks are installed.
import { HARNESS_STATE_POINTER, resetHarnessStore } from '@agimon-ai/po-config/harnessStore';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';

// Point HOME at an empty directory before any test module is imported. Every
// .po document layers ~/.po underneath the repository copy, so without
// this a developer who has run `po init` would have their own layers,
// domains and profiles merged into these fixtures. PO_HOME would move Po's
// home back out of the isolated one.
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-test-home-'));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
delete process.env.PO_HOME;
// Po Desktop exports PO_DISTRIBUTION=desktop to its children, which adds
// Computer Use to every default set; fixtures describe the plain distribution.
delete process.env.PO_DISTRIBUTION;
// A launcher from before the preset rename exports this name, which Po now refuses.
delete process.env.PO_MAJOR_MODE; // retired-name

// Global test setup
beforeAll(async () => {
  // Initialize test environment
  vi.clearAllMocks();
});

afterAll(async () => {
  // Cleanup after all tests
  vi.resetAllMocks();
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

beforeEach(() => {
  // Unit tests start outside the parent Pi process's persisted harness.
  // Cases that exercise persisted state arrange their own pointer explicitly.
  delete process.env[HARNESS_STATE_POINTER];
  resetHarnessStore();
  vi.clearAllMocks();
});

afterEach(() => {
  // Cleanup after each test
  vi.clearAllMocks();
});
