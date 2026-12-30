import { AUTH_BOOTSTRAP_PATH, AUTH_PAIRING_PROOF_PATH } from '@agimon-ai/po-core';

import {
  BUNDLE_MINIMUM_REVISION_PARAM,
  BUNDLE_SIGNING_KEY_PARAM,
  PAIRING_ACCOUNT_ROUTE,
  PAIRING_CLAIM_ROUTE,
  PAIRING_CODE_TTL_MS,
  PAIRING_STATUS_QUERY,
  PAIRING_STATUS_ROUTE,
} from '../../../constants/remoteContract';
import {
  PASSKEY_REGISTER_BEGIN_ROUTE,
  PASSKEY_REGISTER_FINISH_ROUTE,
  REMOTE_API_ROUTE,
  BUNDLE_ACTIVATE_MESSAGE,
  BUNDLE_REFRESH_MESSAGE,
  BUNDLE_RESET_TRUST_MESSAGE,
} from '../../../constants/remoteContract';

/** How often the phone asks whether the host has answered. */
const POLL_INTERVAL_MS = 1000;

/**
 * The client half of the pairing handshake.
 *
 * The code arrives in the URL fragment, which no browser sends to any server,
 * so it never reaches Cloudflare's edge logs, this process's access log, or a
 * Referer header. It is scrubbed from the address bar before anything else
 * runs, so a screenshot or a shared history entry does not carry it either.
 */
export const PAIRING_SCRIPT = `
  const params = new URLSearchParams(location.hash.slice(1));
  let code = params.get('c') ?? '';
  const accountPairing = document.body.dataset.accountPairing === '1';
  const state = document.getElementById('state');
  const manual = document.getElementById('manual');
  const actions = document.getElementById('actions');
  const addPasskey = document.getElementById('add-passkey');
  const skipPasskey = document.getElementById('skip-passkey');
  const trustPanel = document.getElementById('trust');
  const trustFingerprint = document.getElementById('trust-fingerprint');
  const acceptTrust = document.getElementById('accept-trust');
  const passkey = document.getElementById('passkey');
  const say = (text, tone) => { state.textContent = text; state.className = 'state ' + (tone ?? ''); };
  const openCockpit = () => location.replace('/');
  /** An error whose message was written for the person; any other error shows a plain fallback instead. */
  const shown = (text) => Object.assign(new Error(text), { shown: true });

  function trustOf(value) {
    if (!value || typeof value.publicKey !== 'string' || !/^[A-Za-z0-9_-]{80,512}$/.test(value.publicKey)) return undefined;
    const revision = Number(value.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return undefined;
    return { publicKey: value.publicKey, revision, fingerprint: typeof value.fingerprint === 'string' ? value.fingerprint : '' };
  }

  let scannedTrust = trustOf({
    publicKey: params.get('${BUNDLE_SIGNING_KEY_PARAM}'),
    revision: params.get('${BUNDLE_MINIMUM_REVISION_PARAM}'),
  });
  let fragmentClaimStarted = code !== '';
  const localTrust = trustOf({
    publicKey: document.body.dataset.localSigner,
    revision: document.body.dataset.localRevision,
    fingerprint: document.body.dataset.localFingerprint,
  });

  function rememberChannelKey(value) {
    if (typeof value !== 'string' || value === '') return false;
    try { sessionStorage.setItem('po.channelKey', value); return true; } catch { return false; }
  }
  rememberChannelKey(params.get('k'));
  history.replaceState(null, '', location.pathname);
  if (accountPairing) {
    try {
      const saved = JSON.parse(sessionStorage.getItem('po.pairing.resume') ?? 'null');
      sessionStorage.removeItem('po.pairing.resume');
      if (code === '' && saved && Number.isSafeInteger(saved.expiresAt) && saved.expiresAt > Date.now() &&
        saved.expiresAt <= Date.now() + ${String(PAIRING_CODE_TTL_MS)} && typeof saved.code === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(saved.code)) {
        code = saved.code;
        scannedTrust = trustOf(saved.trust);
        fragmentClaimStarted = true;
      }
    } catch { /* Missing, unavailable or malformed tab storage never supplies a pairing. */ }
  }
  window.addEventListener('hashchange', () => {
    const nextParams = new URLSearchParams(location.hash.slice(1));
    const nextCode = nextParams.get('c') ?? '';
    if (nextCode === '') return;
    fragmentClaimStarted = true;
    const nextTrust = trustOf({
      publicKey: nextParams.get('${BUNDLE_SIGNING_KEY_PARAM}'),
      revision: nextParams.get('${BUNDLE_MINIMUM_REVISION_PARAM}'),
    });
    rememberChannelKey(nextParams.get('k'));
    history.replaceState(null, '', location.pathname);
    void claim(nextCode, nextTrust);
  });

  async function requestWorker(message) {
    if (!('serviceWorker' in navigator)) return { ok: false, message: 'This browser cannot install the trusted verifier.' };
    let registration;
    try {
      registration = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, reject) => setTimeout(() => reject(new Error('The trusted verifier did not start.')), 20000)),
      ]);
    } catch (error) {
      return { ok: false, message: 'The trusted verifier did not start. Reload this page to try again.' };
    }
    const serviceWorker = registration.active ?? registration.waiting ?? registration.installing;
    if (!serviceWorker) return { ok: false, message: 'The trusted verifier is unavailable.' };
    const channel = new MessageChannel();
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: 'Bundle verification timed out.' }), 120000);
      channel.port1.addEventListener('message', (event) => {
        clearTimeout(timer);
        resolve(event.data && typeof event.data.ok === 'boolean' ? event.data : { ok: false, message: 'The verifier returned invalid data.' });
      }, { once: true });
      channel.port1.start();
      serviceWorker.postMessage(message, [channel.port2]);
    });
  }

  /**
   * Names the refusal in terms of what the person has to do about it.
   *
   * A rotated host key reaches the verifier as untrusted-public-key rather than
   * signer-mismatch, because a refresh always re-sends the pinned key and only
   * the signature check can notice the host moved on.
   */
  function bundleRefusalMessage(result) {
    if (result.code === 'untrusted-public-key')
      return 'This host now signs with a different key. Scan a fresh pairing QR so you can confirm the new fingerprint.';
    if (result.code === 'stale-revision')
      return 'This host offers an older cockpit build than this device already verified. Clear this site data to accept it.';
    // The worker can relay raw fetch or crypto errors; never show those to the person.
    return 'This cockpit build could not be verified. Reload this page to try again.';
  }

  async function activateTrust(trust, alreadyConfirmed = false) {
    say('Verifying every cockpit file before it can run.');
    let result = await requestWorker({ type: '${BUNDLE_ACTIVATE_MESSAGE}', publicKey: trust.publicKey, minimumRevision: trust.revision });
    if (!result.ok && result.code === 'signer-mismatch') {
      if (!alreadyConfirmed && !(await confirmManualTrust(trust))) return false;
      say('Resetting the old host key and verifying the newly paired host.');
      const reset = await requestWorker({ type: '${BUNDLE_RESET_TRUST_MESSAGE}' });
      if (!reset.ok) { say('The old host key could not be reset. Clear this site data, then pair again.', 'bad'); return false; }
      result = await requestWorker({ type: '${BUNDLE_ACTIVATE_MESSAGE}', publicKey: trust.publicKey, minimumRevision: trust.revision });
    }
    if (!result.ok) {
      say(bundleRefusalMessage(result), 'bad');
      return false;
    }
    return true;
  }

  function offerPasskey() {
    if (!window.PublicKeyCredential) {
      say('Paired and verified. Opening the cockpit.', 'ok');
      setTimeout(openCockpit, ${String(POLL_INTERVAL_MS)});
      return;
    }
    say('Paired and verified. Add a passkey to use Face ID, Touch ID, or your device PIN next time.', 'ok');
    actions.hidden = false;
  }

  async function signingFingerprint(publicKey) {
    try {
      const normalized = publicKey.replaceAll('-', '+').replaceAll('_', '/');
      const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
      const bytes = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return 'unavailable';
    }
  }

  async function confirmManualTrust(trust) {
    const fingerprint = trust.fingerprint || await signingFingerprint(trust.publicKey);
    return await new Promise((resolve) => {
      trustFingerprint.textContent = fingerprint.match(/.{1,8}/g)?.join(' ') ?? fingerprint;
      trustPanel.hidden = false;
      say('Compare this signing-key fingerprint with the one shown on the host.');
      acceptTrust.addEventListener('click', () => { trustPanel.hidden = true; resolve(true); }, { once: true });
    });
  }

  async function poll(requestId) {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, ${String(POLL_INTERVAL_MS)}));
      const response = await fetch('${PAIRING_STATUS_ROUTE}?${PAIRING_STATUS_QUERY}=' + encodeURIComponent(requestId), { credentials: 'same-origin' });
      if (!response.ok) { say('This pairing request is no longer valid. Scan again.', 'bad'); return undefined; }
      const body = await response.json();
      if (body.status === 'approved') return body;
      if (body.status === 'denied') { say('The host denied this device.', 'bad'); return undefined; }
      if (body.status === 'expired') { say('The request timed out. Scan again.', 'bad'); return undefined; }
    }
  }

  async function claim(value, candidateTrust) {
    try {
      if (accountPairing) {
        const response = await fetch('${AUTH_BOOTSTRAP_PATH}', { credentials: 'same-origin', redirect: 'error' });
        if (!response.ok) throw shown('Sign-in is unavailable. Try again.');
        const account = await response.json();
        if (account.issuer !== location.origin) throw shown('This computer does not offer same-origin sign-in.');
        if (typeof account.session?.org !== 'string' || account.session.org === '') {
          if (value !== '') sessionStorage.setItem('po.pairing.resume', JSON.stringify({ code: value, trust: candidateTrust, expiresAt: Date.now() + ${String(PAIRING_CODE_TTL_MS)} }));
          location.replace('/api/auth/browser/team?next=%2Fpair');
          return;
        }
      }
      if (value === '') {
        say('Scan the code shown on the host, or enter its 8-digit code.');
        manual.hidden = false;
        passkey.hidden = !window.PublicKeyCredential;
        return;
      }
      say('Asking the host to approve this device...');
      const response = await fetch('${PAIRING_CLAIM_ROUTE}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ code: value, ...(accountPairing ? { accountRequired: true } : {}) }),
      });
      if (!response.ok) {
        say(response.status === 429 ? 'Too many attempts. Wait a minute.' : 'That code is not valid. Scan again.', 'bad');
        manual.hidden = false;
        return;
      }
      const claimed = await response.json();
      if (accountPairing) {
        if (typeof claimed.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(claimed.requestId) ||
          typeof claimed.hostPublicKey !== 'string' || !/^[A-Za-z0-9_-]{80,512}$/.test(claimed.hostPublicKey))
          throw shown('The host returned an invalid pairing request.');
        const proofResponse = await fetch('${AUTH_PAIRING_PROOF_PATH}', {
          method: 'POST', credentials: 'same-origin', redirect: 'error',
          headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
          body: JSON.stringify({ requestId: claimed.requestId, hostPublicKey: claimed.hostPublicKey }),
        });
        if (!proofResponse.ok) throw shown('Your sign-in could not be verified for this pairing. Sign in and pair again.');
        const proof = await proofResponse.json();
        if (typeof proof.proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof.proof) || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= Date.now())
          throw shown('The sign-in server returned an invalid pairing proof.');
        const bound = await fetch('${PAIRING_ACCOUNT_ROUTE}', {
          method: 'POST', credentials: 'same-origin', redirect: 'error', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: claimed.requestId, proof: proof.proof }),
        });
        if (!bound.ok) throw shown('This account could not join the pairing. Check your team and pair again.');
      }
      say('Waiting for the host to approve this device.');
      const approved = await poll(claimed.requestId);
      if (!approved) return;
      rememberChannelKey(approved.hostPublicKey);
      const trust = candidateTrust ?? trustOf(approved.bundleTrust);
      if (!trust) { say('The host did not provide signed-bundle trust. Pair again.', 'bad'); return; }
      if (!candidateTrust && !(await confirmManualTrust(trust))) return;
      if (await activateTrust(trust, !candidateTrust)) offerPasskey();
    } catch (error) {
      say(error?.shown ? error.message : 'Pairing could not finish. Try again.', 'bad');
      manual.hidden = false;
    }
  }

  const fromBase64Url = (value) =>
    Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const toBase64Url = (buffer) =>
    btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

  function decodeAuthenticationOptions(options) {
    return {
      ...options,
      challenge: fromBase64Url(options.challenge),
      allowCredentials: (options.allowCredentials ?? []).map((entry) => ({ ...entry, id: fromBase64Url(entry.id) })),
    };
  }

  function decodeRegistrationOptions(options) {
    return {
      ...options,
      challenge: fromBase64Url(options.challenge),
      user: { ...options.user, id: fromBase64Url(options.user.id) },
      excludeCredentials: (options.excludeCredentials ?? []).map((entry) => ({ ...entry, id: fromBase64Url(entry.id) })),
    };
  }

  function encodeCredential(credential) {
    const assertion = credential.response;
    return {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        clientDataJSON: toBase64Url(assertion.clientDataJSON),
        authenticatorData: toBase64Url(assertion.authenticatorData),
        signature: toBase64Url(assertion.signature),
        userHandle: assertion.userHandle ? toBase64Url(assertion.userHandle) : undefined,
      },
    };
  }

  function encodeRegistrationCredential(credential) {
    const attestation = credential.response;
    return {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        clientDataJSON: toBase64Url(attestation.clientDataJSON),
        attestationObject: toBase64Url(attestation.attestationObject),
        transports: typeof attestation.getTransports === 'function' ? attestation.getTransports() : [],
      },
    };
  }

  async function passkeySignIn() {
    if (!window.PublicKeyCredential) return false;
    try {
      const begun = await fetch('${REMOTE_API_ROUTE}/passkeys/authenticate/begin', {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: '{}',
      });
      if (!begun.ok) return false;
      const { ceremonyId, options } = await begun.json();
      if (typeof ceremonyId !== 'string') return false;
      const credential = await navigator.credentials.get({ publicKey: decodeAuthenticationOptions(options) });
      if (!credential) return false;
      const finished = await fetch('${REMOTE_API_ROUTE}/passkeys/authenticate/finish', {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ ceremonyId, response: encodeCredential(credential) }),
      });
      if (!finished.ok) return false;
      const result = await finished.json();
      if (!rememberChannelKey(result.hostPublicKey)) return false;
      const refreshed = await requestWorker({ type: '${BUNDLE_REFRESH_MESSAGE}' });
      // A host this device cannot reach is not a trust decision. The pin is the
      // last bundle this device verified for itself, so it stays usable while
      // the host is away. Every other refusal is a trust decision and still
      // blocks entry.
      if (!refreshed.ok && refreshed.code === 'manifest-fetch') {
        say('Could not check for a newer cockpit build. Opening the last verified one.');
        return true;
      }
      if (!refreshed.ok) say(bundleRefusalMessage(refreshed), 'bad');
      return refreshed.ok;
    } catch {
      return false;
    }
  }

  async function registerPasskey() {
    addPasskey.disabled = true;
    skipPasskey.disabled = true;
    say('Confirm passkey setup on this device.');
    try {
      const begun = await fetch('${PASSKEY_REGISTER_BEGIN_ROUTE}', {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: '{}',
      });
      if (!begun.ok) throw shown('Passkey setup is unavailable.');
      const { ceremonyId, options } = await begun.json();
      if (typeof ceremonyId !== 'string') throw shown('Passkey setup is unavailable.');
      const credential = await navigator.credentials.create({ publicKey: decodeRegistrationOptions(options) });
      if (!credential) throw shown('Passkey setup was cancelled.');
      const finished = await fetch('${PASSKEY_REGISTER_FINISH_ROUTE}', {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ ceremonyId, response: encodeRegistrationCredential(credential) }),
      });
      if (!finished.ok) throw shown('That passkey was not accepted.');
      say('Passkey added. Opening the cockpit.', 'ok');
      setTimeout(openCockpit, ${String(POLL_INTERVAL_MS)});
    } catch (error) {
      if (error?.name === 'InvalidStateError') {
        say('A passkey for this site already exists. Opening the cockpit.', 'ok');
        setTimeout(openCockpit, ${String(POLL_INTERVAL_MS)});
        return;
      }
      say(error?.name === 'NotAllowedError' ? 'Passkey setup was cancelled.' : error?.shown ? error.message : 'Passkey setup failed. Try again.', 'bad');
      addPasskey.disabled = false;
      skipPasskey.disabled = false;
    }
  }

  manual.addEventListener('submit', (event) => {
    event.preventDefault();
    manual.hidden = true;
    void claim(new FormData(manual).get('code')?.toString().trim() ?? '', undefined);
  });
  addPasskey.addEventListener('click', () => void registerPasskey());
  skipPasskey.addEventListener('click', openCockpit);
  passkey.addEventListener('click', async () => {
    passkey.disabled = true;
    say('Confirm with your passkey on this device.');
    if (await passkeySignIn()) { say('Signed in and verified. Opening the cockpit.', 'ok'); openCockpit(); return; }
    // passkeySignIn names a refused bundle itself; anything else means no usable passkey here.
    if (!state.classList.contains('bad')) say('No passkey for this computer was found on this device. Scan the code instead.');
    passkey.disabled = false;
  });

  void (async () => {
    if (document.body.dataset.fragmentTrust === '1') {
      try { await navigator.serviceWorker?.register('/sw.js', { scope: '/' }); } catch { /* requestWorker reports it */ }
      if (scannedTrust) {
        if (await activateTrust(scannedTrust)) openCockpit();
        return;
      }
      const refreshed = await requestWorker({ type: '${BUNDLE_REFRESH_MESSAGE}' });
      if (refreshed.ok) { openCockpit(); return; }
      say('Open the pairing link printed when this deploy was built: /pair#s=<key>&r=<revision>.', 'bad');
      return;
    }
    if (localTrust) {
      if (await activateTrust(localTrust)) openCockpit();
      return;
    }
    if (code !== '') { await claim(code, scannedTrust); return; }
    // A landing with no code waits for the person: a passkey prompt nobody asked for reads as an error.
    if (!fragmentClaimStarted) await claim('', undefined);
  })();
`;
