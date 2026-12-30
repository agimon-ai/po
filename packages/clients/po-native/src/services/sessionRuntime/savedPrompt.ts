import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { ApiTransport } from '@agimon-ai/po-core/web';
import { newClientRequestId } from '@agimon-ai/po-web-dashboard/core';
import * as SecureStore from 'expo-secure-store';

async function admission(request: ApiTransport, path: string, body?: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await request(path, {
      signal: controller.signal,
      ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body } : { method: 'GET' }),
    });
    if (response.status === 404) return 'missing';
    if (response.status === 200) {
      const result = await response.json();
      if (result?.ok === true && typeof result.receiptId === 'string' && result.receiptId.trim()) return 'accepted';
    }
  } catch {
    // A dropped response is not evidence of rejection.
  } finally {
    clearTimeout(timer);
  }
  return 'unknown';
}

function createSavedPromptSubmitter() {
  const claimed = new Set<string>();
  /** Persist only the id, scoped to the authorized host identity and exact submission. */
  return async function submitSavedNativePrompt(
    api: { request: ApiTransport; workspaceId: string; key: string },
    partition: string,
    sessionId: string,
    prompt: { message: string; images: readonly unknown[] },
    current: () => boolean,
    live?: () => Promise<boolean>,
  ): Promise<boolean> {
    if (claimed.has(sessionId) || !current()) return false;
    claimed.add(sessionId);
    try {
      const key = 'po.prompt.' + sha256(JSON.stringify([partition, api.key, api.workspaceId, sessionId, prompt]));
      const path =
        '/api/workspaces/' + encodeURIComponent(api.workspaceId) + '/sessions/' + encodeURIComponent(sessionId);
      const saved = await SecureStore.getItemAsync(key);
      if (!current()) return false;
      if (!saved && live) return await live();
      const clientRequestId = saved ?? newClientRequestId();
      const lookup = () => admission(api.request, path + '/receipts/' + encodeURIComponent(clientRequestId));
      if (saved) {
        const state = await lookup();
        if (!current() || state === 'unknown') return false;
        if (state === 'accepted') {
          await SecureStore.deleteItemAsync(key);
          return current();
        }
        // Only this explicit subsequent press can retry a missing receipt, with the same id.
      } else await SecureStore.setItemAsync(key, clientRequestId);
      if (!current()) return false;
      const state = await admission(api.request, path + '/submit', JSON.stringify({ ...prompt, clientRequestId }));
      if (!current() || (state !== 'accepted' && (await lookup()) !== 'accepted') || !current()) return false;
      await SecureStore.deleteItemAsync(key);
      return current();
    } finally {
      claimed.delete(sessionId);
    }
  };
}
export const submitSavedNativePrompt = createSavedPromptSubmitter();
