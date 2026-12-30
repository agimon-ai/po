import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { HostedBootstrap, HostedSession, HostedTeam } from '../src/services/hostedAccount/type';
import { createHostedAccountFlow, hostedAccountViewModel } from '../src/services/hostedAccountFlow';

const issuer = 'https://cloud.example';
const home: HostedTeam = { org: 'org-home', name: 'Home', role: 'owner' };
const work: HostedTeam = { org: 'org-work', name: 'Work', role: 'member' };
const signedOut: HostedBootstrap = {
  kind: 'hosted',
  issuer,
  authBasePath: '/api/auth',
  cloudApiPrefix: '/hosts/cloud',
  emailOtp: true,
  session: null,
  workspace: null,
};
const session = (orgs: HostedTeam[], org: HostedTeam | null): HostedSession => ({
  userId: 'person',
  email: 'a@example.com',
  name: '',
  org: org?.org ?? null,
  orgName: org?.name ?? null,
  role: org?.role ?? null,
  needsOrg: org ? null : orgs.length === 0 ? 'create' : 'choose',
  orgs,
});
const inTeam = (orgs: HostedTeam[], org: HostedTeam | null): HostedBootstrap => ({
  ...signedOut,
  session: session(orgs, org),
  workspace: org ? { id: `ws-${org.org}` } : null,
});

const account = {
  discover: vi.fn(),
  sendCode: vi.fn(async () => undefined),
  signInWithCode: vi.fn(async () => undefined),
  createTeam: vi.fn(),
  chooseTeam: vi.fn(),
  signOut: vi.fn(async () => undefined),
};
const useSaved = vi.fn(async () => undefined);
const saved = vi.fn(async (_bootstrap: HostedBootstrap): Promise<string | undefined> => undefined);
const connect = vi.fn(async (bootstrap: HostedBootstrap) => `host:${bootstrap.session?.org}`);
const forget = vi.fn(async () => undefined);
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

async function start(bootstrap: HostedBootstrap, firstRun = false) {
  const flow = createHostedAccountFlow(
    { account, saved, useSaved, connect, forget, onScan: vi.fn(), onOwnServer: vi.fn() },
    bootstrap,
    { firstRun },
  );
  flow.start();
  await flush();
  return { flow, view: () => hostedAccountViewModel(flow.state.state, { firstRun }) };
}
async function signIn(flow: Awaited<ReturnType<typeof start>>['flow'], after: HostedBootstrap) {
  account.discover.mockResolvedValueOnce(after);
  flow.setEmail(' a@example.com ');
  await flow.run('send-email');
  flow.setCode(' 123456 ');
  await flow.run('verify-email');
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

it('asks a new account to name its team, then connects only once that team exists', async () => {
  const { flow, view } = await start(signedOut, true);
  await flush();
  expect(view()).toMatchObject({ page: 'welcome', firstRun: true });
  await flow.run('cloud-sign-in');
  await signIn(flow, inTeam([], null));
  expect(account.sendCode).toHaveBeenCalledWith(signedOut, 'a@example.com');
  expect(account.signInWithCode).toHaveBeenCalledWith(signedOut, 'a@example.com', '123456');
  expect(view()).toMatchObject({ page: 'team', teamMode: 'create', teams: [] });
  expect(connect).not.toHaveBeenCalled();

  account.createTeam.mockResolvedValueOnce(inTeam([home], home));
  flow.setTeamName('Home');
  await flow.run('create-team');
  expect(account.createTeam).toHaveBeenCalledWith(inTeam([], null), 'Home');
  expect(connect).toHaveBeenCalledExactlyOnceWith(inTeam([home], home));
  expect(view()).toMatchObject({
    page: 'cloud',
    account: { email: 'a@example.com', team: 'Home' },
    cloud: { connected: true },
  });
});

it('skips the team step for one team, including an invited sign-up, and never creates one', async () => {
  const { flow, view } = await start(signedOut);
  await signIn(flow, inTeam([work], work));
  expect(account.createTeam).not.toHaveBeenCalled();
  expect(account.chooseTeam).not.toHaveBeenCalled();
  expect(view()).toMatchObject({ page: 'cloud', account: { team: 'Work' } });
});

it('makes a person in several teams choose one for this device, and refuses a team they left', async () => {
  const { flow, view } = await start(signedOut);
  await signIn(flow, inTeam([home, work], null));
  expect(view()).toMatchObject({ page: 'team', teamMode: 'choose', teams: [home, work] });
  expect(connect).not.toHaveBeenCalled();

  account.chooseTeam.mockRejectedValueOnce(new Error('You are no longer in that team. Choose another.'));
  await flow.run('team:org-gone');
  expect(view()).toMatchObject({ page: 'team', error: 'You are no longer in that team. Choose another.' });
  expect(connect).not.toHaveBeenCalled();

  account.chooseTeam.mockResolvedValueOnce(inTeam([home, work], work));
  await flow.run('team:org-work');
  expect(account.chooseTeam).toHaveBeenLastCalledWith(inTeam([home, work], null), 'org-work');
  expect(view()).toMatchObject({ page: 'cloud', account: { team: 'Work' }, error: undefined });
});

it('keeps the person on the code step after a wrong or expired code, and a new code still works', async () => {
  const { flow, view } = await start(signedOut);
  flow.setEmail('a@example.com');
  await flow.run('send-email');
  account.signInWithCode.mockRejectedValueOnce(new Error('Invalid OTP'));
  flow.setCode('000000');
  await flow.run('verify-email');
  await flush();
  expect(view()).toMatchObject({ page: 'email-code', error: 'Invalid OTP', busy: false });
  vi.advanceTimersByTime(30_000);
  await flow.run('send-email');
  expect(view()).toMatchObject({ page: 'email-code', error: undefined, code: '' });
  account.discover.mockResolvedValueOnce(inTeam([home], home));
  flow.setCode('123456');
  await flow.run('verify-email');
  await flush();
  expect(view().page).toBe('cloud');
});

it('treats a cancelled request as a quiet notice and lets the person go back', async () => {
  const { flow, view } = await start(signedOut);
  flow.setEmail('a@example.com');
  account.sendCode.mockRejectedValueOnce(new Error('Request cancelled'));
  await flow.run('send-email');
  expect(view()).toMatchObject({ page: 'email', error: undefined, notice: expect.stringContaining('Cancelled') });
  await flow.run('send-email');
  await flow.run('Email code');
  expect(view().page).toBe('email');
});

it('restores this device’s team after a restart without choosing or connecting again', async () => {
  saved.mockResolvedValueOnce('host:org-work');
  const { view } = await start(inTeam([home, work], work));
  await flush();
  expect(saved).toHaveBeenCalledOnce();
  expect(useSaved).toHaveBeenCalledWith('host:org-work');
  expect(connect).not.toHaveBeenCalled();
  expect(account.chooseTeam).not.toHaveBeenCalled();
  expect(view()).toMatchObject({ page: 'cloud', account: { team: 'Work' } });
});

it('asks again when the restored team was removed, and connects nothing', async () => {
  const { view } = await start(inTeam([home, work], null));
  await flush();
  expect(view()).toMatchObject({ page: 'team', teamMode: 'choose' });
  expect(saved).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it('signs out, forgets the Po Cloud host, and can sign back in to a different team', async () => {
  saved.mockResolvedValueOnce('host:org-home');
  const { flow, view } = await start(inTeam([home, work], home));
  await flush();
  await flow.run('sign-out');
  expect(account.signOut).toHaveBeenCalledOnce();
  expect(forget).toHaveBeenCalledWith(issuer);
  expect(view()).toMatchObject({ page: 'email', notice: 'Signed out of Po Cloud on this phone.' });
  expect(view().account).toBeUndefined();
  await signIn(flow, inTeam([home, work], null));
  account.chooseTeam.mockResolvedValueOnce(inTeam([home, work], work));
  await flow.run('team:org-work');
  expect(view()).toMatchObject({ page: 'cloud', account: { team: 'Work' } });
});

it('refuses to send or verify without input', async () => {
  const { flow, view } = await start(signedOut);
  await flow.run('send-email');
  expect(view().error).toBe('Enter your email first.');
  expect(account.sendCode).not.toHaveBeenCalled();
  flow.setEmail('a@example.com');
  await flow.run('send-email');
  await flow.run('verify-email');
  await flush();
  expect(view().error).toBe('Enter the code from your email.');
});

it('translates errors, maps TypeError to a reachable-check message, and restores a resumed draft', async () => {
  const t = (key: string, fallback: string) =>
    ({
      'identity.hosted.enterEmail': 'T:enter-email',
      'identity.hosted.cantReach': 'T:cant-reach',
      'identity.hosted.signedOut': 'T:signed-out',
    })[key] ?? fallback;

  const flow = createHostedAccountFlow(
    { account, saved, useSaved, connect, forget, onScan: vi.fn(), onOwnServer: vi.fn() },
    signedOut,
    { firstRun: true, resume: { page: 'email', email: 'alex@example.com' }, t },
  );
  flow.start();
  await flush();
  expect(hostedAccountViewModel(flow.state.state, { firstRun: true })).toMatchObject({
    page: 'email',
    email: 'alex@example.com',
  });

  flow.setEmail('   ');
  await flow.run('send-email');
  expect(flow.state.state.error).toBe('T:enter-email');

  flow.setEmail('alex@example.com');
  account.sendCode.mockRejectedValueOnce(new TypeError('Network request failed'));
  await flow.run('send-email');
  expect(flow.state.state.error).toBe('T:cant-reach');

  await flow.run('sign-out');
  expect(flow.state.state.notice).toBe('T:signed-out');
});

async function codeStep() {
  const result = await start(signedOut);
  result.flow.setEmail('a@example.com');
  await result.flow.run('send-email');
  return result;
}

it('normalizes before truncating, disallows partial verification and locks autofill against submit races', async () => {
  const { flow, view } = await codeStep();
  flow.setCode('0 12-3');
  expect(view()).toMatchObject({ code: '0123', canVerify: false });
  await flow.run('verify-email');
  expect(account.signInWithCode).not.toHaveBeenCalled();
  account.discover.mockResolvedValueOnce(inTeam([home], home));
  flow.setCode('0 12-34 56');
  flow.setCode('123456');
  await Promise.all([flow.run('verify-email'), flow.run('send-email')]);
  await flush();
  expect(account.signInWithCode).toHaveBeenCalledExactlyOnceWith(signedOut, 'a@example.com', '012345');
  expect(account.sendCode).toHaveBeenCalledOnce();
  expect(view().page).toBe('cloud');
});

it('recomputes resend and expiry on foreground from elapsed wall time', async () => {
  const { flow, view } = await codeStep();
  expect(view()).toMatchObject({ expiresIn: 300, resendIn: 30 });
  vi.setSystemTime(Date.now() + 29999);
  await flow.run('send-email');
  expect(account.sendCode).toHaveBeenCalledOnce();
  expect(view().resendIn).toBe(1);
  vi.setSystemTime(Date.now() + 1);
  await flow.run('send-email');
  expect(account.sendCode).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 300000);
  flow.setCode('123456');
  await flow.run('verify-email');
  expect(view()).toMatchObject({ expiresIn: 0, resendIn: 0, canVerify: false });
  expect(account.signInWithCode).not.toHaveBeenCalled();
});

it('clears consumed digits before discovery and retries only the session read after losing connectivity', async () => {
  const { flow, view } = await codeStep();
  account.discover
    .mockImplementationOnce(async () => {
      expect(view()).toMatchObject({ code: '', reconciling: true, busy: true });
      throw new TypeError('offline');
    })
    .mockResolvedValueOnce(inTeam([home], home));
  flow.setCode('123456');
  await flush();
  expect(view()).toMatchObject({ reconciling: true, error: expect.stringContaining('connection') });
  flow.setCode('123456');
  await flow.run('retry');
  expect(account.signInWithCode).toHaveBeenCalledOnce();
  expect(account.discover).toHaveBeenCalledTimes(2);
  expect(view()).toMatchObject({ page: 'cloud', code: '', reconciling: false });
});

it.each(['email', 'issuer'])('ignores stale session responses after %s changes', async (change) => {
  const { flow, view } = await codeStep();
  let finish!: (setup: HostedBootstrap) => void;
  account.discover.mockReturnValueOnce(
    new Promise<HostedBootstrap>((resolve) => {
      finish = resolve;
    }),
  );
  flow.setCode('123456');
  await flush();
  expect(account.discover).toHaveBeenCalledWith(issuer);
  if (change === 'issuer') flow.dispose();
  else flow.setEmail('b@example.com');
  finish(inTeam([home], home));
  await flush();
  expect(connect).not.toHaveBeenCalled();
  expect(view().page).not.toBe('cloud');
});

it('does not treat throttling as a wrong code', async () => {
  const { flow, view } = await codeStep();
  account.signInWithCode.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { status: 429 }));
  flow.setCode('123456');
  await flush();
  expect(view().error).toContain('Too many requests');
  expect(account.discover).not.toHaveBeenCalled();
});

it('does not connect another account or issuer while reconciling a consumed code', async () => {
  const { flow, view } = await codeStep();
  const current = inTeam([home], home);
  account.discover
    .mockResolvedValueOnce({ ...current, issuer: 'https://other.example' })
    .mockResolvedValueOnce({ ...current, session: { ...current.session, email: 'b@example.com' } })
    .mockResolvedValueOnce(signedOut);
  flow.setCode('123456');
  await flush();
  await flow.run('verify-email');
  await flow.run('send-email');
  expect(account.signInWithCode).toHaveBeenCalledOnce();
  expect(account.sendCode).toHaveBeenCalledOnce();
  expect(account.discover).toHaveBeenCalledTimes(3);
  expect(connect).not.toHaveBeenCalled();
  expect(view()).toMatchObject({ reconciling: true, code: '', error: expect.stringContaining('confirm') });
});

it('does not start a connection after leaving the issuer while restoring a saved host', async () => {
  const flow = createHostedAccountFlow(
    { account, saved, useSaved, connect, forget, onScan: vi.fn(), onOwnServer: vi.fn() },
    inTeam([home], home),
  );
  flow.start();
  flow.dispose();
  await flush();
  expect(saved).toHaveBeenCalledOnce();
  expect(connect).not.toHaveBeenCalled();
});

it('keeps network throttling across addresses until the exact retry deadline', async () => {
  const { flow, view } = await start(signedOut);
  flow.setEmail('a@example.com');
  account.sendCode.mockRejectedValueOnce({ status: 429, retryAfter: 17 });
  await flow.run('send-email');
  expect(view().error).toContain('3 codes per minute');
  flow.setEmail('b@example.com');
  vi.setSystemTime(Date.now() + 16999);
  await flow.run('send-email');
  expect(view()).toMatchObject({ page: 'email', resendIn: 1 });
  expect(account.sendCode).toHaveBeenCalledOnce();
  vi.setSystemTime(Date.now() + 1);
  await flow.run('send-email');
  expect(view()).toMatchObject({ page: 'email-code', resendIn: 30 });
  expect(account.sendCode).toHaveBeenCalledTimes(2);
});

it('limits only the normalized inbox for ten minutes without extending code validity', async () => {
  const { flow, view } = await codeStep();
  vi.setSystemTime(Date.now() + 30000);
  account.sendCode.mockRejectedValueOnce({ status: 429, inboxLimited: true });
  await flow.run('send-email');
  expect(view().error).toContain('3 messages in 10 minutes');
  expect(view()).toMatchObject({ resendIn: 600, expiresIn: 270 });
  flow.setEmail('b@example.com');
  await flow.run('send-email');
  expect(account.sendCode).toHaveBeenCalledTimes(3);
  flow.setEmail(' A@example.com ');
  vi.setSystemTime(Date.now() + 599999);
  await flow.run('send-email');
  expect(account.sendCode).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now() + 1);
  await flow.run('send-email');
  expect(account.sendCode).toHaveBeenCalledTimes(4);
});

it('does not guess a scope for an unknown send throttle', async () => {
  const { flow, view } = await start(signedOut);
  flow.setEmail('a@example.com');
  account.sendCode.mockRejectedValueOnce({ status: 429 });
  await flow.run('send-email');
  expect(view().error).toContain('Too many requests');
  expect(view().resendIn).toBe(0);
});

it('resumes activation on restart without creating a second team', async () => {
  const pending = { ...inTeam([], null), pendingOrgId: home.org };
  account.chooseTeam.mockResolvedValueOnce(inTeam([home], home));
  const { view } = await start(pending);
  expect(account.chooseTeam).toHaveBeenCalledWith(pending, home.org);
  expect(account.createTeam).not.toHaveBeenCalled();
  expect(view().page).toBe('cloud');
});

it('waits for explicit selection, refreshes access and restores only the selected workspace', async () => {
  const a = { id: 'a' },
    b = { id: 'b' };
  const boot = { ...inTeam([home], home), workspace: a, workspaces: [a, b] };
  const { flow } = await start(boot);
  expect(saved).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(flow.state.state.workspaceChoices).toEqual([a, b]);
  account.discover.mockResolvedValueOnce({ ...boot, workspaces: [b] });
  await flow.run('workspace:a');
  expect(saved).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  account.discover.mockResolvedValueOnce(boot);
  await flow.run('workspace:b');
  expect(saved).toHaveBeenCalledWith({ ...boot, workspace: b }, b);
  expect(connect).toHaveBeenCalledWith({ ...boot, workspace: b });
});

it('never falls back to a revoked legacy workspace when the list is empty', async () => {
  await start({ ...inTeam([home], home), workspaces: [] });
  expect(saved).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it('reconciles a timed out create with discovery, without a second create or implicit team selection', async () => {
  const { flow, view } = await start(inTeam([], null));
  flow.setTeamName('Home');
  account.createTeam.mockRejectedValueOnce(new TypeError('timeout'));
  account.discover.mockResolvedValueOnce(inTeam([home, { ...work, name: home.name }], null));
  await flow.run('create-team');
  expect(view()).toMatchObject({ page: 'team', teamMode: 'choose' });
  expect(account.createTeam).toHaveBeenCalledOnce();
  expect(account.chooseTeam).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it('checks the destination before restoring a voluntary team switch', async () => {
  const { flow, view } = await start(inTeam([home, work], home));
  account.chooseTeam.mockResolvedValueOnce(inTeam([home, work], home));
  await flow.run('team:org-work');
  expect(view().error).toBeTruthy();
  expect(saved).toHaveBeenCalledTimes(1);
  account.chooseTeam.mockResolvedValueOnce(inTeam([home, work], work));
  await flow.run('team:org-work');
  expect(view().account?.team).toBe('Work');
  expect(saved).toHaveBeenLastCalledWith(inTeam([home, work], work), { id: 'ws-org-work' });
});
