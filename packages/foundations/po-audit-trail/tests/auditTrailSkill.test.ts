import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EMPTY_PACKAGE_RESOURCE, PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import skillContribution from '../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-audit-trail.server';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('codemode-how-to-audit-trail skill resource', () => {
  it('registers a pinned skill resource that reads the packaged SKILL.md', async () => {
    const resource = await Effect.runPromise(
      skillContribution.make.pipe(
        Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, {
          ...EMPTY_PACKAGE_RESOURCE,
          path: (_from, relative) => resolve(PACKAGE_ROOT, relative),
          read: (_from, relative) => readFile(resolve(PACKAGE_ROOT, relative), 'utf8'),
        }),
      ),
    );

    expect(resource.name).toBe('codemode-how-to-audit-trail');
    expect(resource.kind).toBe('skill');
    expect(resource.pinned).toBe(true);
    expect(resource.description).toMatch(/auditTrail/i);

    const content = await resource.read();
    expect(content).toContain('name: codemode-how-to-audit-trail');
    expect(content).toContain('auditTrail.history');
    expect(content).toContain('auditTrail.latest');
    expect(content).toContain("kind: 'file'");
    expect(content).toContain("kind: 'calendar.event'");
    expect(content).toContain('network.ask');
    expect(content).toContain('team.ask');
    expect(content).toContain('feedback.ask');
    expect(content).toContain('unavailable');
    expect(content).toContain('parent');
    expect(content).toMatch(/ask once/i);
    expect(content).toMatch(/continue unrelated work/i);
  });
});
