import { authLanguage } from '../authLocale';
import type { AuthLanguageSource } from '../authLocale/type';
import { AuthWebPages } from '../authWebPages';
import { OWNER_BOOTSTRAP_PATH, type createIdentityHome } from '../identityHome';

/** Account pages, not a workspace bridge. A signed-in browser still pairs with the computer. */
export const IDENTITY_WEB_ROUTES = {
  signIn: '/api/auth/browser/sign-in',
  challenge: '/api/auth/browser/two-factor',
  security: '/api/auth/browser/security',
  ownerSession: '/api/auth/browser/session',
  /** The owner's first account on a host without mail. The server prints this path with a one-time token. */
  owner: '/api/auth/browser/owner',
  org: '/api/auth/browser/team',
  device: '/api/auth/browser/device',
  invitations: '/api/auth/browser/invitations/',
  /** Password reset, under `/browser/` so it never shadows Better Auth's own `/reset-password` endpoints. */
  forgotPassword: '/api/auth/browser/forgot-password',
  resetPassword: '/api/auth/browser/reset-password',
  authBase: '/api/auth',
  csrfHeader: 'x-po-csrf',
} as const;

const invitation = /^\/api\/auth\/browser\/invitations\/([A-Za-z0-9_-]{1,128})$/u;
const device = /^\/api\/auth\/browser\/device(?:\?user_code=[A-Za-z0-9-]{1,16})?$/u;
const noStore = { 'cache-control': 'no-store' };
const redirect = (location: string) => new Response(null, { status: 302, headers: { ...noStore, location } });
/** The team page in switch mode: a person in several teams picks again instead of going straight on. */
const TEAM_SWITCH = `${IDENTITY_WEB_ROUTES.org}?switch=1`;

/** Only these account pages and the pairing page can follow sign-in. Never a caller's URL. */
function nextPage(value: string | null, fallback: string, pairing: boolean): string {
  return value &&
    ((pairing && value === '/pair') ||
      value === IDENTITY_WEB_ROUTES.security ||
      value === IDENTITY_WEB_ROUTES.org ||
      value === TEAM_SWITCH ||
      invitation.test(value) ||
      device.test(value))
    ? value
    : fallback;
}

/** Mount beside the issuer API. Only Node enables identity pairing. */
export async function identityWebResponse(
  request: Request,
  home: Pick<Awaited<ReturnType<typeof createIdentityHome>>, 'bootstrap' | 'signedIn' | 'fetch'>,
  language?: AuthLanguageSource,
  { pairing = true } = {},
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = url.pathname;
  const invite = invitation.exec(path);
  if (
    path !== IDENTITY_WEB_ROUTES.signIn &&
    path !== IDENTITY_WEB_ROUTES.challenge &&
    path !== IDENTITY_WEB_ROUTES.security &&
    path !== IDENTITY_WEB_ROUTES.ownerSession &&
    path !== IDENTITY_WEB_ROUTES.org &&
    path !== IDENTITY_WEB_ROUTES.device &&
    path !== IDENTITY_WEB_ROUTES.owner &&
    path !== IDENTITY_WEB_ROUTES.forgotPassword &&
    path !== IDENTITY_WEB_ROUTES.resetPassword &&
    !invite
  )
    return undefined;

  const pages = new AuthWebPages(IDENTITY_WEB_ROUTES, undefined, authLanguage(request.headers, language));
  if (path === IDENTITY_WEB_ROUTES.ownerSession) {
    if (request.method !== 'DELETE') return new Response(null, { status: 405, headers: noStore });
    const { issuer } = await home.bootstrap(request.headers);
    if (request.headers.get('origin') !== issuer || request.headers.get(IDENTITY_WEB_ROUTES.csrfHeader) !== '1')
      return new Response('Invalid origin', { status: 403, headers: noStore });
    const headers = new Headers(request.headers);
    headers.set('content-type', 'application/json');
    return home.fetch(new Request(new URL('/api/auth/sign-out', request.url), { method: 'POST', headers, body: '{}' }));
  }
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: noStore });
  if (path === IDENTITY_WEB_ROUTES.challenge)
    return pages.twoFactor(nextPage(url.searchParams.get('next'), IDENTITY_WEB_ROUTES.org, pairing));
  if (path === IDENTITY_WEB_ROUTES.security) {
    const session = await home.signedIn(request.headers);
    return session
      ? pages.security(session.email)
      : redirect(IDENTITY_WEB_ROUTES.signIn + '?next=' + encodeURIComponent(path));
  }
  if (path === IDENTITY_WEB_ROUTES.owner) return pages.owner(OWNER_BOOTSTRAP_PATH, IDENTITY_WEB_ROUTES.org);
  if (path === IDENTITY_WEB_ROUTES.forgotPassword || path === IDENTITY_WEB_ROUTES.resetPassword) {
    const { methods } = await home.bootstrap(request.headers);
    // Without a mail sender no reset link can arrive, so these pages would only strand the person.
    if (!canResetPassword(methods)) return redirect(IDENTITY_WEB_ROUTES.signIn);
    return path === IDENTITY_WEB_ROUTES.forgotPassword ? pages.forgotPassword() : pages.resetPassword();
  }
  if (path === IDENTITY_WEB_ROUTES.signIn) {
    const after = nextPage(url.searchParams.get('next'), IDENTITY_WEB_ROUTES.org, pairing);
    // A browser that is already signed in has nothing to do here; send it on instead of asking again.
    if (await home.signedIn(request.headers)) return redirect(after);
    const { methods } = await home.bootstrap(request.headers);
    return pages.signIn(
      {
        emailPassword: methods.emailPassword,
        signUp: methods.emailConfigured !== false,
        passwordReset: canResetPassword(methods),
        emailOtp: methods.emailOtp === true,
        magicLink: methods.magicLink,
        google: methods.providers.includes('google'),
        github: methods.providers.includes('github'),
        microsoft: methods.providers.includes('microsoft'),
        apple: methods.providers.includes('apple'),
      },
      after,
    );
  }
  const code = url.searchParams.get('user_code') ?? '';
  if (path === IDENTITY_WEB_ROUTES.device && code && !/^[A-Za-z0-9-]{1,16}$/u.test(code))
    return new Response('Invalid device code', { status: 400, headers: noStore });
  const next =
    path === IDENTITY_WEB_ROUTES.device
      ? `${path}${code ? `?user_code=${encodeURIComponent(code)}` : ''}`
      : invite
        ? path
        : nextPage(url.searchParams.get('next'), pairing ? '/pair' : '/', pairing);
  const switching = path === IDENTITY_WEB_ROUTES.org && url.searchParams.get('switch') === '1';
  const session = await home.signedIn(request.headers);
  if (!session) {
    const afterSignIn = path === IDENTITY_WEB_ROUTES.org ? (switching ? TEAM_SWITCH : IDENTITY_WEB_ROUTES.org) : next;
    return redirect(`${IDENTITY_WEB_ROUTES.signIn}?next=${encodeURIComponent(afterSignIn)}`);
  }
  if (invite) return pages.invitation(invite[1]!);
  if (path === IDENTITY_WEB_ROUTES.device) {
    if (session.needsOrg === 'create') return pages.org('create', session.orgs, next, session.email);
    return pages.device(code, session.email, { orgs: session.orgs, active: session.org });
  }
  if (switching && session.orgs.length > 1) return pages.org('choose', session.orgs, next, session.email);
  return session.needsOrg ? pages.org(session.needsOrg, session.orgs, next, session.email) : redirect(next);
}

function canResetPassword(methods: { emailPassword: boolean; emailConfigured?: boolean }): boolean {
  return methods.emailPassword && methods.emailConfigured === true;
}
