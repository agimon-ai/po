import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRunnerApi } from '../../src/services/runnerLogApi';
import { createTestRunnerPlatform } from '../helpers/platform';

/**
 * The surfaces this package ships.
 *
 * The runner's API is the only session-scoped one in the repository, so this is
 * also where the session half of the mount is exercised: the host hands a
 * session id and a cwd that a hub-scoped API would never see.
 */

describe('the API surface', () => {
  let temporaryDirectory: string;
  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-api-'));
  });
  afterEach(() => fs.rmSync(temporaryDirectory, { recursive: true, force: true }));
  it('answers on the path a browser asks for, once the host strips the mount', async () => {
    const mounted = mountPackageApi(createRunnerApi({ platform: createTestRunnerPlatform() }), {
      scope: 'session',
      sessionId: 's1',
      cwd: '/repo',
      environment: { PO_SESSION_TEMP_DIR: temporaryDirectory },
    });

    // A run that does not exist is the cheapest route that proves the mount:
    // the answer comes from the package's own handler, not from the harness.
    const response = await mounted.fetch('/api/plugins/runner/runners/absent-run/log');

    expect(mounted.mountPath).toBe('/api/plugins/runner');
    expect(response.status).toBe(404);
    mounted.close();
  });

  it('refuses a path outside its own mount', async () => {
    const mounted = mountPackageApi(createRunnerApi({ platform: createTestRunnerPlatform() }), {
      scope: 'session',
      sessionId: 's1',
      environment: { PO_SESSION_TEMP_DIR: temporaryDirectory },
    });

    expect((await mounted.fetch('/api/plugins/workflow/runs')).status).toBe(404);
    mounted.close();
  });

  it('refuses to start without an admitted host platform', () => {
    expect(() =>
      mountPackageApi(createRunnerApi({}), {
        scope: 'session',
        sessionId: 's1',
        environment: { PO_SESSION_TEMP_DIR: temporaryDirectory },
      }),
    ).toThrow(/RunnerHostPlatform/);
  });
});
