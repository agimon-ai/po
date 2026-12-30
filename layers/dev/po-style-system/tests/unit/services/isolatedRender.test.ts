import { expect, it, vi } from 'vitest';

import { renderIsolatedStory, type IsolatedStoryRenderer } from '../../../src/exports/portable';

const grant = {
  jobId: 'job1',
  workspaceId: 'workspace',
  revision: 'rev1',
  snapshotSha256: 'a'.repeat(64),
  appPath: 'app',
  storyPath: 'app/Button.stories.tsx',
  storyExport: 'Primary',
};
const signal = new AbortController().signal;
function fake(patch = {}) {
  return {
    render: vi.fn<IsolatedStoryRenderer['render']>(async (request) => ({
      ...request,
      hydrated: true,
      disposed: true,
      bytes: 512,
      diagnostics: ['build_warning'],
      ...patch,
    })),
  };
}

it('binds the exact story to a disposable job without forwarding ambient fields or accepting approval', async () => {
  const service = fake({ visualFidelity: 'PASS', mockup: false });
  const input = { ...grant, cookies: 'private', outputPath: '../outside' };
  const result = await renderIsolatedStory(input, service, signal);
  expect(service.render).toHaveBeenCalledWith(
    {
      ...grant,
      operation: 'story-render',
      browser: 'disposable-unauthenticated-no-egress',
      storyId: 'app#app/Button.stories.tsx#Primary',
      artifactPath: 'renders/job1.png',
    },
    signal,
  );
  expect(result).toEqual({
    storyId: 'app#app/Button.stories.tsx#Primary',
    revision: grant.revision,
    snapshotSha256: grant.snapshotSha256,
    screenshot: { artifactPath: 'renders/job1.png', bytes: 512 },
    diagnostics: ['build_warning'],
    sourceChecks: 'NOT_RUN',
    renderedAppearance: 'UNREVIEWED',
    functionalAcceptance: 'NOT_RUN',
    visualFidelity: 'BLOCKED',
    runtimeVerification: 'HYDRATED',
  });
});

it('fails closed before dispatch without capability, valid admission or an active signal', async () => {
  const service = fake();
  await expect(renderIsolatedStory(grant, undefined, signal)).rejects.toMatchObject({ code: 'capability_unavailable' });
  await expect(renderIsolatedStory(grant, service, AbortSignal.abort())).rejects.toThrow();
  for (const patch of [
    { jobId: '../job' },
    { snapshotSha256: 'bad' },
    { storyPath: 'app/../Other.stories.tsx' },
    { appPath: 'other' },
    { storyExport: 'Primary()' },
  ]) {
    await expect(renderIsolatedStory({ ...grant, ...patch }, service, signal)).rejects.toThrow('grant');
  }
  expect(service.render).not.toHaveBeenCalled();
});

it('rejects stale, incomplete, unbounded or unauthorized evidence', async () => {
  for (const patch of [
    { jobId: 'other' },
    { workspaceId: 'other' },
    { revision: 'old' },
    { snapshotSha256: 'b'.repeat(64) },
    { storyId: 'wrong' },
    { hydrated: false },
    { disposed: false },
    { artifactPath: '../outside.png' },
    { bytes: 0 },
    { bytes: 1024 ** 2 + 1 },
    { diagnostics: Array(17).fill('asset_warning') },
    { diagnostics: ['secret'] },
  ]) {
    await expect(renderIsolatedStory(grant, fake(patch), signal)).rejects.toThrow('Invalid');
  }
});
