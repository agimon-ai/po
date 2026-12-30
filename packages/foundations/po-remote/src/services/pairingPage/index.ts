/**
 * The package-owned page a scanned QR opens before any cockpit JavaScript runs.
 *
 * It cannot be the cockpit bundle. The bundle sits behind the guard and must be
 * verified first. Its only subresource is the separately built package-owned PWA
 * bootstrap, whose worker verifies and stages the signed host bundle.
 *
 * Request data is never echoed into the markup. Local-loopback responses may embed
 * the package-generated public signer fields, whose alphabets cannot form markup.
 */

import { builtinTheme, DEFAULT_THEME, themeCssText, tokenValue } from '@agimon-ai/po-theme';

import type { BundlePairingTrust } from '../../types/remoteContract';
import { PAIRING_SCRIPT } from './_lib/pairingScript';

/** Asserted by the tunnel self-test to prove the pairing route is reachable end to end. */
export const PAIRING_PAGE_MARKER = 'po-pairing-page';

export interface PairingPageInput {
  /** Per-response nonce; the CSP admits exactly this one inline script. */
  nonce: string;
  /** Local-loopback bootstrap trust. Remote callers must bring it in the QR fragment. */
  localTrust?: BundlePairingTrust;
  /**
   * A self-hosted origin with no pairing channel (po-cloudflare bearer mode). The owner opens
   * `/pair#s=<key>&r=<rev>` from the deploy output: the fragment alone pins the signer, no code is
   * claimed, and the scanner, manual code and passkey steps stay hidden. The origin's own login gates the page.
   */
  fragmentTrust?: boolean;
  /** This team host offers its own same-origin issuer. Personal QR pairing stays account-free. */
  accountPairing?: boolean;
}

export function pairingPageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}' 'self'`,
    "connect-src 'self'",
    "img-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function pairingPageHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': pairingPageCsp(nonce),
  };
}

const PO_NORD = builtinTheme('po-nord-dark') ?? DEFAULT_THEME;

/**
 * Po Bloom by day and Po Nord by night, inlined from the shared theme package: this page renders
 * before, and without, the cockpit bundle that would otherwise define the tokens.
 */
const STYLE = `${themeCssText(DEFAULT_THEME)}@media (prefers-color-scheme: dark){${themeCssText(PO_NORD)}}
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: var(--po-bg); color: var(--po-text);
    font: 16px/1.5 'IBM Plex Sans', ui-sans-serif, system-ui, -apple-system, sans-serif;
  }
  main {
    width: min(30rem, 100% - 2.5rem); box-sizing: border-box; margin: 1rem 0; padding: 2rem; text-align: center;
    background: var(--po-panel); border: 1px solid var(--po-border-soft); border-radius: 1rem;
  }
  [hidden] { display: none !important; }
  h1 { font-size: 1.25rem; font-weight: 600; margin: 0 0 0.5rem; color: var(--po-hi); }
  p { margin: 0 0 1rem; color: var(--po-dim); }
  .state { font-weight: 600; color: var(--po-hi); }
  .bad { color: var(--po-red); }
  .ok { color: var(--po-green); }
  form, .actions { display: flex; gap: 0.5rem; margin-top: 1.5rem; }
  input, button {
    font: inherit; padding: 0.6rem 0.8rem; border-radius: 0.5rem; min-height: 44px;
    border: 1px solid var(--po-border); background: var(--po-bg); color: var(--po-hi);
  }
  input { flex: 1; min-width: 0; }
  button { flex: 1; background: var(--po-selected); border-color: var(--po-selected); color: var(--po-on-selected); font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; border-color: var(--po-border); color: var(--po-hi); }
  button:disabled { opacity: 0.6; }
  #passkey { width: 100%; margin-top: 0.75rem; }
  :focus-visible { outline: 2px solid var(--po-green); outline-offset: 2px; }
  video { width: 100%; max-height: 18rem; border-radius: 0.75rem; margin-top: 1rem; }
  code { display: block; overflow-wrap: anywhere; margin: 0.75rem 0; color: var(--po-hi); }
`;

export function pairingPageHtml(input: PairingPageInput): string {
  const localSigner = input.localTrust?.publicKey ?? '';
  const localRevision = input.localTrust?.revision ?? '';
  const localFingerprint = input.localTrust?.fingerprint ?? '';
  const fragmentTrust = input.fragmentTrust === true;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${tokenValue(DEFAULT_THEME, 'bg')}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${tokenValue(PO_NORD, 'bg')}">
<link rel="manifest" href="/manifest.webmanifest">
<title>Pair with Po</title>
<style>${STYLE}</style>
</head>
<body data-marker="${PAIRING_PAGE_MARKER}" data-local-signer="${localSigner}" data-local-revision="${String(localRevision)}" data-local-fingerprint="${localFingerprint}"${fragmentTrust ? ' data-fragment-trust="1"' : ''}${input.accountPairing === true ? ' data-account-pairing="1"' : ''}>
<main>
  <h1>Pair this device</h1>
  <p>This cockpit can run shell commands on the host machine. Pair only your own device.</p>
  <p id="state" class="state">Starting.</p>
  <form id="manual" hidden>
    <input name="code" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="one-time-code" placeholder="8-digit pairing code" aria-label="8-digit pairing code">
    <button type="submit">Pair</button>
  </form>
  <button id="passkey" class="secondary" type="button" hidden>Sign in with passkey</button>
  <div id="trust" hidden>
    <p>Signing-key fingerprint</p>
    <code id="trust-fingerprint"></code>
    <button id="accept-trust" type="button">Fingerprint matches</button>
  </div>
  <div id="actions" class="actions" hidden>
    <button id="add-passkey" type="button">Add passkey</button>
    <button id="skip-passkey" class="secondary" type="button">Not now</button>
  </div>
  <section id="scanner"${fragmentTrust ? ' hidden' : ''}>
    <p id="pwa-status" role="status">Checking browser support.</p>
    <video id="camera" playsinline muted hidden></video>
    <div class="actions">
      <button id="scan" type="button">Scan pairing QR</button>
      <button id="cancel" class="secondary" type="button" hidden>Cancel</button>
    </div>
  </section>
  <noscript><p class="bad">Pairing needs JavaScript, because the code never leaves your browser.</p></noscript>
</main>
<script nonce="${input.nonce}">${PAIRING_SCRIPT}</script>
<script type="module" src="/pwa/pwa.js"></script>
</body>
</html>`;
}
