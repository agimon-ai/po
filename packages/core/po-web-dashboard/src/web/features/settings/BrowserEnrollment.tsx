import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import {
  browserAccountStore,
  type PoBrowserAccountClient,
  type PoBrowserAccountOwner,
  type PoBrowserSignIn,
} from '../../stores/browserAccountStore';

export function BrowserEnrollment({ linked, approvalOnly }: { linked: () => void; approvalOnly?: boolean }) {
  const client = useStore(browserAccountStore, (state) => state.client);
  const [request, setRequest] = useState('');
  const [review, setReview] = useState<Awaited<ReturnType<PoBrowserAccountClient['review']>>>();
  const [approved, setApproved] = useState(false);
  const [owner, setOwner] = useState<PoBrowserAccountOwner>();
  const [pending, setPending] = useState<PoBrowserSignIn>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const [code, setCode] = useState<string>();
  const [recovery, setRecovery] = useState<string>();
  useEffect(() => {
    if (!client) return undefined;
    let active = true;
    void client
      .read()
      .then(({ account, pending, nonOwner }) => {
        if (!active) return;
        if (nonOwner) throw new Error();
        const { issuer, subject, email } = account;
        if (account.signedIn && account.verified && issuer && subject) setOwner({ issuer, subject, email });
        setPending(pending);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [client]);
  if (!client) return null;
  async function act(client: PoBrowserAccountClient) {
    setBusy(true);
    setError(false);
    try {
      if (!owner) {
        if (!pending) setPending(await client.signIn());
        else linked();
        return;
      }
      if (approvalOnly) {
        if (review) {
          await review.approve();
          setReview(undefined);
          setApproved(true);
          setRequest('');
        } else setReview(await client.review(owner, request.trim()));
        return;
      }
      const result = await client.register(owner, code);
      setCode(result.code);
      setRecovery(result.recovery);
      if (result.linked) linked();
    } catch {
      setError(true);
      setCode(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <span>
      {owner && approvalOnly ? (
        <>
          <input
            aria-label="Browser approval code"
            placeholder="Browser approval code"
            value={request}
            onChange={(e) => {
              setReview(undefined);
              setApproved(false);
              setRequest(e.target.value);
            }}
            disabled={busy}
          />
          {approved && <span role="status">Approved. Return to your new browser now.</span>}
          {review && (
            <span className="break-all">
              Grant account access to {review.review.name} ({review.review.deviceId}) for {owner.email ?? owner.subject}{' '}
              at {owner.issuer}? Only approve a code you requested on your own browser. Public key:{' '}
              {review.review.publicKey}{' '}
            </span>
          )}
        </>
      ) : owner ? (
        <>
          Register this browser and link this computer to {owner.email ?? owner.subject} at {owner.issuer}. Cloud
          launches stay off until you allow them.{' '}
        </>
      ) : pending ? (
        <>
          <a className="underline" href={pending.url} target="_blank" rel="noopener noreferrer">
            Approve sign-in code {pending.code}
          </a>{' '}
        </>
      ) : null}
      {code && <>Approve code {code} from a trusted browser. </>}
      {recovery && (
        <>
          Save your account recovery code privately before continuing: <code>{recovery}</code>{' '}
        </>
      )}
      <button type="button" disabled={busy} className="underline" onClick={() => void act(client)}>
        {owner && approvalOnly
          ? review
            ? 'Approve this device'
            : 'Review device'
          : owner
            ? code
              ? 'Check approval and link'
              : recovery
                ? 'I saved the code. Link this computer'
                : 'I own this computer. Register and link'
            : pending
              ? 'Check sign-in'
              : approvalOnly
                ? 'Sign in to approve another browser'
                : 'Sign in to Po Cloud'}
      </button>
      {error && (
        <span role="alert"> Could not verify enrollment. Check your local Po Web account and browser approval.</span>
      )}
    </span>
  );
}
