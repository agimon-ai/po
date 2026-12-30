import { unavailable } from '../designCapabilities';
import type { DesignPreviewInput } from './type';

/** Supplied by trusted admission, never constructed from a tool invocation. */
export interface StoryRenderGrant extends Pick<DesignPreviewInput, 'appPath' | 'storyPath' | 'storyExport'> {
  readonly jobId: string;
  readonly workspaceId: string;
  readonly revision: string;
  readonly snapshotSha256: string;
}

interface StoryRenderRequest extends StoryRenderGrant {
  readonly operation: 'story-render';
  readonly storyId: string;
  readonly artifactPath: string;
  readonly browser: 'disposable-unauthenticated-no-egress';
}

/** Only the isolated host can attest hydration and return authorized, disposed job artifacts. */
export interface IsolatedStoryRenderer {
  render(request: StoryRenderRequest, signal: AbortSignal): Promise<unknown>;
}

function validPath(value: string) {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    value.split('/').every((part) => /^[a-zA-Z0-9_(-][a-zA-Z0-9_.()-]*$/u.test(part))
  );
}

export async function renderIsolatedStory(
  grant: StoryRenderGrant,
  renderer: IsolatedStoryRenderer | undefined,
  signal: AbortSignal,
) {
  if (!renderer) unavailable('render');
  signal.throwIfAborted();
  const { jobId, workspaceId, revision, snapshotSha256, appPath, storyPath, storyExport } = grant;
  if (
    ![jobId, workspaceId, revision].every((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(id)) ||
    typeof snapshotSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(snapshotSha256) ||
    !validPath(storyPath) ||
    !/[.]stories[.][jt]sx?$/u.test(storyPath) ||
    (appPath !== '.' && (!validPath(appPath) || !storyPath.startsWith(appPath + '/'))) ||
    typeof storyExport !== 'string' ||
    !/^[a-zA-Z_$][a-zA-Z0-9_$]{0,127}$/u.test(storyExport)
  ) {
    throw new Error('Invalid story render grant.');
  }
  const storyId = [appPath, storyPath, storyExport].join('#');
  const artifactPath = 'renders/' + jobId + '.png';
  const request: StoryRenderRequest = Object.freeze({
    operation: 'story-render',
    browser: 'disposable-unauthenticated-no-egress',
    jobId,
    workspaceId,
    revision,
    snapshotSha256,
    appPath,
    storyPath,
    storyExport,
    storyId,
    artifactPath,
  });
  const report = await renderer.render(request, signal);
  signal.throwIfAborted();
  if (!report || typeof report !== 'object') throw new Error('Missing story render report.');
  const receipt = report as Record<string, unknown>;
  const { bytes, diagnostics } = receipt;
  if (
    receipt.jobId !== jobId ||
    receipt.workspaceId !== workspaceId ||
    receipt.revision !== revision ||
    receipt.snapshotSha256 !== snapshotSha256 ||
    receipt.storyId !== storyId ||
    receipt.artifactPath !== artifactPath ||
    receipt.disposed !== true ||
    receipt.hydrated !== true ||
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    bytes > 1024 ** 2 ||
    !Array.isArray(diagnostics) ||
    diagnostics.length > 16
  ) {
    throw new Error('Invalid story render report.');
  }
  return {
    storyId,
    revision,
    snapshotSha256,
    screenshot: { artifactPath, bytes },
    diagnostics: Array.from(diagnostics, (code: unknown) => {
      if (code !== 'build_warning' && code !== 'asset_warning') throw new Error('Invalid build diagnostic.');
      return code;
    }),
    sourceChecks: 'NOT_RUN',
    renderedAppearance: 'UNREVIEWED',
    functionalAcceptance: 'NOT_RUN',
    visualFidelity: 'BLOCKED',
    runtimeVerification: 'HYDRATED',
  } as const;
}
