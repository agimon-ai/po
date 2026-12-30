import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { CLOUD_HOST_ID, CLOUD_PROXY_PREFIX } from '../../types/cloud';
import { cloudRequest } from '../lib/cloudPageStore';
export function LocalLaunch({ workspaceId }: { workspaceId: string }) {
  const [attempt, setAttempt] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [done, setDone] = useState(false);
  const workspace = workspaceId.startsWith(CLOUD_HOST_ID + '/')
    ? workspaceId.slice(CLOUD_HOST_ID.length + 1)
    : workspaceId;
  async function submit(data: FormData) {
    if (busy || done) return;
    const attemptId = attempt ?? crypto.randomUUID();
    setBusy(true);
    setAttempt(attemptId);
    try {
      const response = await cloudRequest(
        CLOUD_PROXY_PREFIX + '/api/workspaces/' + encodeURIComponent(workspace) + '/local-launch',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            attempt
              ? { action: 'read', attemptId }
              : {
                  action: 'launch',
                  attemptId,
                  hostId: data.get('hostId'),
                  name: data.get('name'),
                  brief: data.get('brief'),
                },
          ),
        },
      );
      if (!response.ok) throw new Error();
      const receipt = await response.json();
      if (receipt.attemptId !== attemptId) throw new Error();
      if (receipt.state === 'registered') {
        setDone(true);
        setStatus('Started session ' + receipt.ref.target.sessionId);
      } else if (receipt.state === 'pending') setStatus('Waiting for approval or confirmation.');
      else if (receipt.state === 'rejected') {
        setAttempt(undefined);
        setStatus('Launch declined or computer unavailable.');
      } else throw new Error();
    } catch {
      setStatus('Could not confirm launch. Check the coordinator and signed device grants before trying again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>Run on an enrolled computer instead</summary>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(new FormData(event.currentTarget));
        }}
      >
        <p className="text-sm text-po-dim">
          Uses the local workspace default, not the Cloud profile above. Requires host opt-in, signed coordinator grants
          and approval for this session.
        </p>
        <input
          aria-label="Computer host ID"
          placeholder="Computer host ID"
          name="hostId"
          required
          disabled={!!attempt}
        />
        <input
          aria-label="Local session name"
          placeholder="Session name"
          name="name"
          required
          maxLength={256}
          disabled={!!attempt}
        />
        <textarea
          aria-label="Session brief"
          placeholder="What should the assistant do?"
          name="brief"
          required
          maxLength={4000}
          disabled={!!attempt}
        />
        <Button type="submit" variant="outline" disabled={busy || done}>
          {attempt ? 'Check launch status' : 'Request local session'}
        </Button>
        <p role="status">{status}</p>
      </form>
    </details>
  );
}
