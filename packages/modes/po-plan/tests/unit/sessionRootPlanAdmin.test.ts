import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessExecutionContext,
  PoHeadlessHostService,
  PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import { PO_MODE_CATALOG_CONTRACT } from '@agimon-ai/po-mode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPlan } from '../_lib/installPlan';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plan-root-'));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

/** Mounts the real session root the way a hub-less host does, with Help on. */
async function mount(options: { homeDirectory?: string }) {
  let selection: PoHeadlessSelection = { preset: 'p', activeLayers: [], domains: [], state: { mode: ['help'] } };
  const listeners = new Set<(next: PoHeadlessSelection) => void>();
  const registration = () => ({ dispose: vi.fn() });
  const execution = {
    repoRoot: home,
    environment: {},
    session: { entries: async () => [], appendCustomEntry: async () => undefined },
    client: { request: vi.fn(), notify: vi.fn(), setStatus: vi.fn() },
    get selection() {
      return selection;
    },
  } as unknown as PoHeadlessExecutionContext;
  const agent = {
    context: execution,
    assertActive: vi.fn(),
    subscribeSelection: (listener: (next: PoHeadlessSelection) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changeSelection: vi.fn(),
    registerToolRestriction: vi.fn(registration),
    registerResource: vi.fn(registration),
    registerTool: vi.fn(registration),
    registerHook: vi.fn(registration),
    registerCommand: vi.fn(registration),
    registerActivity: (activity: { start(): (() => void) | void }) => {
      const stop = activity.start();
      return { dispose: () => stop?.() };
    },
    forOwner() {
      return this;
    },
  } as unknown as PoHeadlessHostService;
  const namespaces: string[] = [];
  const codemode = {
    register: (_source: string, namespace: PoCodemodeNamespace) => {
      namespaces.push(namespace.name);
      return registration();
    },
  };
  const plan = await installPlan({
    level: 'session',
    cwd: home,
    agent,
    ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
    bind: async (scope) => {
      await scope.bind(PO_MODE_CATALOG_CONTRACT, {
        registerOwner: vi.fn(() => ({ publish: vi.fn(), dispose: vi.fn() })),
      } as never);
      await scope.bind(PO_CODEMODE_CONTRACT, codemode as never);
    },
  });
  return {
    namespaces,
    setModes: (modes: string[]) => {
      selection = { ...selection, state: { mode: modes } };
      for (const listener of listeners) listener(selection);
    },
    close: () => plan.close(),
  };
}

describe('po-plan session root and planAdmin', () => {
  it('registers planAdmin in Help when the host gives it a file system and a home directory', async () => {
    const test = await mount({ homeDirectory: home });
    try {
      await vi.waitFor(() => expect(test.namespaces).toContain('planAdmin'));
    } finally {
      await test.close();
    }
  });

  it('offers no planAdmin without a home directory, since it would have no config to edit', async () => {
    // The root gates planAdmin on both a file system and a home directory; a served scope always has po/fs.
    const test = await mount({});
    try {
      // The plan namespace is Plan-only, so nothing registers in Help; give any async binder its chance.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(test.namespaces).not.toContain('planAdmin');
    } finally {
      await test.close();
    }
  });
});
