import {
  REVIEW_SETTINGS_API_BASE_PATH,
  type ReviewSettingsState,
  type ReviewSettingsWrite,
  type ReviewSettingsPreview,
  type ReviewSettingsPreviewRequest,
} from '../../../types/reviewSettings';

export type Transport = (input: string, init?: RequestInit) => Promise<Response>;
// React Native and DOM declare different onabort callbacks for the same fetch signal.
function fetchSignal(signal: AbortSignal) {
  return signal as RequestInit['signal'];
}
export async function reviewSettings(
  request: Transport,
  workspaceId: string | undefined,
  signal: AbortSignal,
  write?: ReviewSettingsWrite,
) {
  const prefix = workspaceId === undefined ? '/api' : '/api/workspaces/' + encodeURIComponent(workspaceId);
  const response = await request(prefix + '/plugins/' + REVIEW_SETTINGS_API_BASE_PATH, {
    signal: fetchSignal(signal),
    ...(write ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(write) } : {}),
  });
  if (write && response.status === 409) return 'conflict' as const;
  if (!write && response.status === 404) return 'unavailable' as const;
  if (!response.ok) throw new Error('Reviews unavailable');
  const state = (await response.json()) as ReviewSettingsState;
  if (
    state.scope !== (workspaceId === undefined ? 'host' : 'workspace') ||
    typeof state.hash !== 'string' ||
    !Array.isArray(state.features)
  )
    throw new Error('Invalid reviews response');
  return state;
}
export async function reviewModels(request: Transport, signal: AbortSignal) {
  const response = await request('/api/plugins/po/models', { signal: fetchSignal(signal) });
  if (!response.ok) throw new Error('Model catalog unavailable');
  const { models } = (await response.json()) as {
    models: { value: string; label: string; group?: string; input?: readonly string[] }[];
  };
  return models.map(({ value, label, group, input }) => {
    const provider = value.split('/')[0];
    return {
      id: value,
      name: label || value,
      provider,
      providerName: group || provider,
      vision: !!input?.includes('image'),
    };
  });
}
export async function previewStory(request: Transport, draft: ReviewSettingsPreviewRequest, signal: AbortSignal) {
  const response = await request('/api/plugins/' + REVIEW_SETTINGS_API_BASE_PATH + '/preview', {
    method: 'POST',
    signal: fetchSignal(signal),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  });
  if (!response.ok) throw new Error('Preview unavailable');
  const preview = (await response.json()) as ReviewSettingsPreview;
  if (
    !preview.draftPolicyRevision ||
    !Array.isArray(preview.resolvedDestinations) ||
    !preview.resolvedDestinations.every((id) => typeof id === 'string' && !!id)
  )
    throw new Error('Invalid preview');
  return preview;
}

/** One model entry for ModelChoice's Custom picker, compatible with both web and native ModelChoice. */
export interface ReviewModelChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly group?: string;
}

/** Converts catalog entries into provider-grouped options for ModelChoice. */
export function toModelChoiceOptions(
  catalog: readonly { readonly id: string; readonly name: string; readonly providerName: string }[],
): ReviewModelChoiceOption[] {
  return [...catalog]
    .sort((a, b) => a.providerName.localeCompare(b.providerName))
    .map((model) => ({
      value: model.id,
      label: model.name,
      group: model.providerName,
    }));
}
