import { formatMessage } from '@agimon-ai/po-core/locale';
import type {
  DeviceApprovalChallenge,
  DeviceApprovalStatus,
  DeviceEnrollmentResponse,
  DeviceRecoveryPending,
  IdentityDeviceStatus,
  IdentityProviders,
} from '@agimon-ai/po-core/native';
import { Store } from '@tanstack/store';

import { SIGN_IN_UNREACHABLE, type AccountPage } from '../../constants/accountPages';
import { unlinkAccountHub } from '../accountRoster';
import { acceptDeviceApproval, type AccountRecord } from '../accountTrust';
import type { AccountClient } from '../phoneAccount';
import type {
  AccountFlowState,
  AccountViewModel,
  FlowCloudHost,
  FlowPairedHost,
  PhoneAccountFlowHost,
  RecoveredComputer,
} from './type';

type AccountText = typeof import('@agimon-ai/po-core/native').t;
const english: AccountText = (_key, fallback, vars) => formatMessage(fallback, vars);

/** Account rosters provide labels only. They never establish a local QR pin. */
export async function recoveredComputers(
  request: (path: string) => Promise<unknown>,
  record: Pick<AccountRecord, 'issuer' | 'subject' | 'deviceId'>,
  pairings: readonly FlowPairedHost[],
  t: AccountText = english,
): Promise<RecoveredComputer[]> {
  const networks = await request('/organization/list');
  if (!Array.isArray(networks))
    throw new Error(t('identity.phone.invalidNetworks', 'The identity home returned invalid networks.'));
  const computers = new Map<string, RecoveredComputer>();
  for (const network of networks) {
    if (!network || typeof network !== 'object' || !('id' in network) || typeof network.id !== 'string')
      throw new Error(t('identity.phone.invalidNetwork', 'The identity home returned an invalid network.'));
    const roster = await request(`/api/networks/${encodeURIComponent(network.id)}/roster`);
    if (
      !roster ||
      typeof roster !== 'object' ||
      !('payload' in roster) ||
      !roster.payload ||
      typeof roster.payload !== 'object' ||
      !('hosts' in roster.payload) ||
      !Array.isArray(roster.payload.hosts)
    )
      throw new Error(t('identity.phone.invalidRoster', 'The identity home returned an invalid computer roster.'));
    for (const entry of roster.payload.hosts) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('payload' in entry) ||
        !entry.payload ||
        typeof entry.payload !== 'object'
      )
        throw new Error(t('identity.phone.invalidComputer', 'The identity home returned an invalid computer.'));
      const host = entry.payload;
      if (
        !('owner' in host) ||
        !host.owner ||
        typeof host.owner !== 'object' ||
        !('issuer' in host.owner) ||
        !('subject' in host.owner) ||
        host.owner.issuer !== record.issuer ||
        host.owner.subject !== record.subject
      )
        continue;
      if (!('hostId' in host) || typeof host.hostId !== 'string' || !host.hostId)
        throw new Error(
          t('identity.phone.invalidComputerIdentity', 'The identity home returned an invalid computer identity.'),
        );
      const local = pairings.find((pairing) => pairing.federationHostId === host.hostId);
      const pinned =
        !!local &&
        local.person?.issuer === record.issuer &&
        local.person.subject === record.subject &&
        local.accountDeviceKeyId === record.deviceId;
      computers.set(host.hostId, {
        id: local?.id ?? host.hostId,
        label: local?.displayName || local?.label || host.hostId,
        linked: true,
        pinned,
      });
    }
  }
  return [...computers.values()];
}

/** The data the phone's AccountView renders, derived from flow state. */
export function accountViewModel<C extends FlowCloudHost>(
  state: AccountFlowState<C>,
  options: { firstRun: boolean; linkNotice?: string; t?: AccountText },
): AccountViewModel {
  const { t = english } = options;
  const { record, review, challenge, pending } = state;
  return {
    page: state.page,
    firstRun: options.firstRun && !state.cloudSignIn,
    welcomeBack: options.firstRun && state.cloudSignIn,
    signInUnavailable: state.errorCode === 'sign-in-unreachable',
    providers: state.providers.providers,
    emailOtp: state.providers.emailOtp,
    deviceName: state.deviceName,
    assurance: record?.assurance,
    recoveryCodeCreatedAt: state.status?.recoveryCodeCreatedAt,
    issuer: state.issuer,
    email: state.email,
    code: state.code,
    busy: state.busy,
    error: state.error,
    notice: state.notice ?? options.linkNotice,
    issuerDraft: state.issuerDraft,
    currentDeviceId: record?.deviceId,
    // ponytail: reconnect credentials cannot mint a QR enrollment. Unlinked hubs use the existing QR flow;
    // a future hub-approved enrollment refresh can remove this extra scan without trusting the issuer alone.
    hubs:
      record?.trust === 'recovered'
        ? state.recoveredHubs
        : state.hubs.map((host) => ({
            id: host.id,
            // A tunnel address means little to the person; the computer name tells two computers apart.
            label: host.displayName ?? new URL(host.origin).host,
            linked: host.person?.issuer === record?.issuer && host.person?.subject === record?.subject,
          })),
    cloud: record?.trust ? { connected: !!state.cloudHost, label: state.cloudHost?.displayName } : undefined,
    cloudOffered: state.providers.cloud !== false,
    providerKey: state.providerKey,
    signedIn: !!record?.trust,
    locked: record?.trust === 'recovered',
    recoveryCode: state.recoveryCode,
    approvalCode:
      state.page === 'approve'
        ? review
          ? `${review.name ?? review.deviceId}\n${review.model ?? t('identity.phone.unknownModel', 'Unknown model')}\n${record?.issuer}`
          : undefined
        : challenge?.code,
    dueAt: pending ? new Date(pending.dueAt).toISOString() : undefined,
    devices: state.status?.devices,
  };
}

/**
 * The self-hosted identity-home flow behind the phone's Account screen: sign-in, device trust,
 * approval, recovery, hub links and Po Cloud. Account state is separate from host pairing.
 * Neither cookies nor keys cross issuer boundaries.
 */
export function createPhoneAccountFlow<C extends FlowCloudHost>(
  host: PhoneAccountFlowHost<C>,
  options: {
    firstRun?: boolean;
    foreground?: boolean;
    t?: AccountText;
    readLocale?: () => string;
    /** Opens on this page, for example identity-home choice reached from hosted sign-in. */
    page?: AccountPage;
    /** False skips restoring the selected issuer's account, which may be hosted Po Cloud. */
    restore?: boolean;
  } = {},
) {
  const { account } = host;
  const { t = english } = options;
  const now = host.now ?? Date.now;
  const model = host.deviceModel;
  const state = new Store<AccountFlowState<C>>({
    page: options.page ?? (options.firstRun ? 'welcome' : 'account'),
    cloudSignIn: false,
    providerKey: '',
    providers: { providers: [], emailOtp: false },
    deviceName: model,
    scanning: false,
    foreground: options.foreground ?? true,
    issuer: '',
    hubs: [],
    recoveredHubs: [],
    issuerDraft: '',
    email: '',
    code: '',
    busy: false,
  });
  let disposed = false;
  let working = false;
  let cloudConnecting = false;
  let client: AccountClient | undefined;
  const returnTo: Partial<Record<'recovery-chooser' | 'recovery', AccountPage>> = {};
  const patch = (next: Partial<AccountFlowState<C>>) => {
    if (!disposed) state.setState((current) => ({ ...current, ...next }));
  };
  const read = () => state.state;

  const getClient = async () => {
    const configured = await account.selectedIdentityIssuer();
    if (client?.issuer !== configured) {
      await account.accountTrust.prepareKey(configured);
      client = await account.createAccountClient(configured);
    }
    return client;
  };
  const proofFields = () => ({ enrollment: true, name: read().deviceName, model });
  const signedIn = async () => {
    const auth = await getClient();
    const user = await auth.session();
    if (!user)
      throw new Error(t('identity.phone.signInIncomplete', 'Sign-in did not finish. Choose a method to try again.'));
    await account.accountTrust.prepare(auth.issuer, user.id);
    const devices = await auth.request<IdentityDeviceStatus>('/devices');
    const saved = await account.accountTrust.hydrate(auth.issuer, devices);
    if (!saved) throw new Error(t('identity.phone.noAccountKey', 'This phone has no account key.'));
    if (disposed) return;
    patch({ record: saved, status: devices });
    if (devices.pendingRecovery) patch({ pending: devices.pendingRecovery, page: 'wait' });
    else if (saved.trust) patch({ page: 'account' });
    else if (!devices.hasEnrolled) patch({ page: 'confirm' });
    else {
      const approval = await auth.request<DeviceApprovalChallenge>('/devices/approval/request', {
        proof: await account.accountTrust.proof(saved, 'approval-request', proofFields()),
      });
      patch({ challenge: approval, page: 'later-device' });
    }
  };
  const remember = async (result: DeviceEnrollmentResponse) => {
    const { record } = read();
    if (!record) throw new Error(t('identity.phone.signInToEnroll', 'Sign in before enrolling this phone.'));
    const saved = await account.accountTrust.remember(record, result);
    patch({
      record: saved,
      recoveryCode: result.recoveryCode,
      page: result.recoveryCode ? 'recovery-code' : 'account',
    });
  };
  const requestApproval = async (record: AccountRecord, auth: AccountClient) =>
    auth.request<DeviceApprovalChallenge>('/devices/approval/request', {
      proof: await account.accountTrust.proof(record, 'approval-request', proofFields()),
    });

  async function act(action: string): Promise<void> {
    const { email, code, issuerDraft, providerKey, review, challenge, pending, cloudHost, recoveryCode } = read();
    if (action === 'scan') {
      host.onScan();
      return;
    }
    if (action === 'select-issuer') {
      if (!issuerDraft.trim())
        throw new Error(t('identity.phone.enterServerAddress', 'Enter your sign-in server address.'));
      const selected = await account.selectIdentityIssuer(issuerDraft.trim());
      client = undefined;
      patch({
        issuer: selected,
        issuerDraft: selected,
        record: undefined,
        status: undefined,
        pending: undefined,
        challenge: undefined,
        review: undefined,
        recoveryCode: undefined,
        email: '',
        code: '',
      });
      // The account route re-discovers the new issuer and mounts its own flow, which reads its sign-in methods.
      // A hosted Po Cloud issuer has no /providers, so this flow must not ask for them here.
      patch({
        page: 'welcome',
        notice: t(
          'identity.phone.issuerSelected',
          'Identity home selected. Choose a sign-in method whenever you are ready.',
        ),
      });
      return;
    }
    if (action === 'welcome') return patch({ page: 'welcome' });
    if (action === 'cloud-sign-in') return patch({ cloudSignIn: true, page: 'welcome' });
    if (action === 'welcome-back') return patch({ cloudSignIn: false });
    if (action === 'methods') return patch({ page: 'methods' });
    if (action === 'Email code') {
      await getClient();
      return patch({ page: 'email' });
    }
    if (action === 'Apple' || action === 'Google' || action === 'Microsoft' || action === 'GitHub') {
      await (await getClient()).social(action);
      await signedIn();
      return;
    }
    if (action === 'send-email') {
      await (await getClient()).sendEmail(email.trim());
      return patch({ page: 'email-code' });
    }
    if (action === 'verify-email') {
      await (await getClient()).verifyEmail(email.trim(), code.trim());
      patch({ code: '' });
      await signedIn();
      return;
    }
    if (action === 'copy-recovery') {
      if (recoveryCode) await host.copy(recoveryCode);
      return;
    }
    if (action === 'saved-code') {
      patch({ recoveryCode: undefined, page: 'account' });
      // Enrollment and rotation date the new code on the server; show that date, not a stale status.
      patch({ status: await (await getClient()).request<IdentityDeviceStatus>('/devices') });
      return;
    }
    if (action === 'account') return patch({ code: '', page: 'account' });
    if (action === 'recovery' || action === 'recovery-chooser') {
      returnTo[action] = read().page;
      return patch({ code: '', page: action });
    }
    if (action === 'return') {
      const current = read().page;
      const target =
        current === 'recovery' || current === 'recovery-chooser' ? (returnTo[current] ?? 'account') : 'account';
      return patch({ code: '', page: target });
    }
    const { record } = read();
    if (!record) throw new Error(t('identity.phone.signInToManage', 'Sign in before managing your account.'));
    const auth = await getClient();
    if (auth.issuer !== record.issuer)
      throw new Error(t('identity.phone.signInToHome', 'Sign in to the selected identity home first.'));
    if (action === 'scan-approval') {
      if (!(await host.cameraAllowed()))
        throw new Error(t('identity.phone.cameraOff', 'Camera access is off. Type the device code instead.'));
      return patch({ scanning: true });
    }
    if (action === 'rotate-recovery') {
      const rotated = await auth.rotateRecovery(record);
      patch({ recoveryCode: rotated.recoveryCode });
      patch({ status: await auth.request<IdentityDeviceStatus>('/devices'), page: 'recovery-code' });
      return;
    }
    if (action === 'reject') {
      if (!review || review.expiresAt <= now() || review.status !== 'pending')
        throw new Error(t('identity.phone.reviewCurrent', 'Review a current device request first.'));
      await auth.rejectDevice(record, code.trim(), review.deviceId);
      return patch({ review: undefined, code: '', page: 'account' });
    }
    if (action === 'enroll') {
      await remember(
        await auth.request<DeviceEnrollmentResponse>(
          '/devices/enroll',
          await account.accountTrust.proof(record, 'enroll', proofFields()),
        ),
      );
      return;
    }
    if (action.startsWith('revoke:')) {
      const targetDeviceId = action.slice('revoke:'.length);
      if (targetDeviceId === record.deviceId)
        throw new Error(t('identity.phone.revokeElsewhere', 'Use another trusted device to revoke this phone.'));
      await auth.revokeDevice(record, targetDeviceId);
      patch({ status: await auth.request<IdentityDeviceStatus>('/devices') });
      return patch({ notice: t('identity.phone.deviceRevoked', 'The lost device can no longer get account access.') });
    }
    if (action.startsWith('unlink:')) {
      const id = action.slice('unlink:'.length);
      const paired = (await host.loadHosts()).find((entry) => entry.id === id);
      if (paired?.person?.issuer !== record.issuer || paired.person.subject !== record.subject)
        throw new Error(t('identity.phone.onlyOwnHub', 'Only your own linked hub can be unlinked here.'));
      const request = host.hostRequest(id);
      await unlinkAccountHub(async (path, body) => {
        const result = await request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (!result.ok)
          throw new Error(
            t('identity.phone.unlinkFailed', 'The hub could not unlink. Reconnect it and try again. Local data stays.'),
          );
        return result.json();
      });
      await host.associateHostAccount(id);
      patch({ hubs: await host.loadHosts() });
      return patch({ notice: t('identity.phone.hubUnlinked', 'Your hub is unlinked. All local data stays.') });
    }
    if (action === 'use-cloud') {
      if (read().providers.cloud === false)
        throw new Error(t('identity.phone.noCloud', 'This sign-in server runs no Po Cloud.'));
      const org = await auth.personalOrg();
      const saved = await host.ensureCloudHost({
        // Po Cloud is served by the identity home that issued the session cookie.
        origin: auth.issuer,
        person: { issuer: record.issuer, subject: record.subject },
        networkId: org.organizationId,
        workspaceId: org.workspaceId,
      });
      await host.onUseCloud?.(saved);
      if (disposed) return;
      return patch({
        cloudHost: saved,
        notice: t('identity.phone.cloudReady', 'Po Cloud is ready. Your personal workspace is in Sessions.'),
      });
    }
    if (action === 'provider-key-save' || action === 'provider-key-remove') {
      if (!cloudHost) throw new Error(t('identity.phone.connectCloud', 'Use Po Cloud on this phone first.'));
      const value = providerKey.trim();
      if (action === 'provider-key-save' && !value)
        throw new Error(t('identity.phone.pasteKey', 'Paste a provider key first.'));
      await host.setCloudProviderKey(cloudHost, action === 'provider-key-save' ? value : null);
      if (disposed) return;
      return patch({
        providerKey: '',
        notice:
          action === 'provider-key-save'
            ? t('identity.phone.keySaved', 'Provider key saved. New Po Cloud sessions use it.')
            : t('identity.phone.keyRemoved', 'Provider key removed from Po Cloud.'),
      });
    }
    if (action === 'devices') {
      patch({ status: await auth.request<IdentityDeviceStatus>('/devices') });
      return patch({ page: 'devices' });
    }
    if (action === 'approve-page') return patch({ code: '', review: undefined, page: 'approve' });
    if (action === 'review-approval') {
      return patch({
        review: await auth.request<DeviceApprovalStatus>(`/devices/approval?code=${encodeURIComponent(code.trim())}`),
      });
    }
    if (action === 'approve') {
      if (!review || review.expiresAt <= now() || review.status !== 'pending')
        throw new Error(t('identity.phone.reviewCurrent', 'Review a current device request first.'));
      const issuedAt = now();
      const approval = await account.accountTrust.approve(record, {
        issuer: record.issuer,
        subject: record.subject,
        newDeviceKey: review.publicKey,
        newDeviceKeyId: review.deviceId,
        approverDeviceKeyId: record.deviceId,
        networkId: review.org,
        issuedAt,
        expiresAt: Math.min(issuedAt + 60_000, review.expiresAt),
      });
      await auth.request('/devices/approval', { code: code.trim(), approval });
      return patch({ review: undefined, code: '', page: 'account' });
    }
    if (action === 'check-approval') {
      if (!challenge || challenge.expiresAt <= now())
        throw new Error(t('identity.phone.codeExpired', 'This device code expired. Sign in again to create another.'));
      const approved = await auth.request<DeviceApprovalStatus>(
        `/devices/approval?code=${encodeURIComponent(challenge.code)}`,
      );
      if (approved.status === 'rejected')
        throw new Error(
          t(
            'identity.phone.deviceDeclined',
            'Your trusted device declined this request. Sign in again to try another code.',
          ),
        );
      if (approved.expiresAt <= now())
        throw new Error(t('identity.phone.codeExpired', 'This device code expired. Sign in again to create another.'));
      if (!approved.approval)
        return patch({
          notice: t(
            'identity.phone.awaitingDevice',
            'Still waiting for your trusted device. You can check again whenever you are ready.',
          ),
        });
      const devices = await auth.request<IdentityDeviceStatus>('/devices');
      const approver = devices.devices.find(
        (device) =>
          device.deviceId === approved.approval?.payload.approverDeviceKeyId &&
          !device.revoked &&
          device.trust !== 'org-admin',
      );
      if (
        !approver ||
        !(await acceptDeviceApproval({
          record,
          approval: approved.approval,
          pinnedApprover: { deviceId: approver.deviceId, publicKey: approver.publicKey, person: record },
          networkId: approved.org,
          now: now(),
        }))
      )
        throw new Error(t('identity.phone.approvalUnverified', 'The device approval could not be verified.'));
      await remember(
        await auth.request<DeviceEnrollmentResponse>('/devices/enroll', {
          ...(await account.accountTrust.proof(record, 'enroll', {
            enrollment: true,
            org: approved.org,
            name: read().deviceName,
            model,
          })),
          approval: approved.approval,
        }),
      );
      return;
    }
    if (action === 'recover-code') {
      await remember(
        await auth.request<DeviceEnrollmentResponse>('/devices/recovery/code', {
          proof: await account.accountTrust.proof(record, 'recover-code', proofFields()),
          recoveryCode: code.trim(),
        }),
      );
      return patch({ code: '' });
    }
    if (action === 'recover-start') {
      const wait = await auth.request<DeviceRecoveryPending>('/devices/recovery/start', {
        proof: await account.accountTrust.proof(record, 'recover-start', proofFields()),
      });
      return patch({ pending: wait, page: 'wait' });
    }
    if (action === 'check-recovery' || action === 'recovery-status') {
      const devices = await auth.request<IdentityDeviceStatus>('/devices');
      patch({ status: devices, pending: devices.pendingRecovery });
      const saved = await account.accountTrust.hydrate(record.issuer, devices);
      return patch({ record: saved, page: devices.pendingRecovery ? 'wait' : 'account' });
    }
    if (action === 'found-device' && !pending) {
      return patch({ challenge: await requestApproval(record, auth), page: 'later-device' });
    }
    if (action === 'cancel-recovery' || action === 'found-device') {
      if (!pending) throw new Error(t('identity.phone.noPendingRecovery', 'No waiting recovery was found.'));
      await auth.request('/devices/recovery/cancel', {
        proof: await account.accountTrust.proof(record, 'cancel-recovery', {
          targetDeviceId: pending.recoveryId,
          enrollment: !record.trust,
        }),
      });
      patch({ pending: undefined });
      if (action === 'found-device') patch({ challenge: await requestApproval(record, auth), page: 'later-device' });
      else patch({ page: 'account' });
      return;
    }
    if (action === 'delete-page') return patch({ code: '', page: 'delete' });
    if (action === 'delete') {
      if (code !== 'DELETE')
        throw new Error(t('identity.phone.typeDelete', 'Type DELETE exactly to delete your account.'));
      const receipt = await auth.deleteAccount();
      await account.accountTrust.forget(record);
      return patch({
        record: undefined,
        status: undefined,
        notice: receipt?.purgeDueAt
          ? t(
              'identity.phone.deletedBy',
              'Account access has stopped. Cloud workspaces will be removed by {date}. Your own hubs unlink and keep local data.',
              { date: new Date(receipt.purgeDueAt).toLocaleDateString(options.readLocale?.()) },
            )
          : t(
              'identity.phone.deletedWithin',
              'Account access has stopped. Cloud workspaces will be removed within 30 days. Your own hubs unlink and keep local data.',
            ),
        page: 'account',
      });
    }
  }

  async function run(action: string): Promise<void> {
    if (working) return;
    working = true;
    patch({ busy: true, error: undefined, errorCode: undefined, notice: undefined });
    try {
      await act(action);
    } catch (failure) {
      const message =
        failure instanceof Error
          ? failure.message
          : t('identity.phone.requestFailed', 'Po could not finish this request. Try again.');
      if (/cancel/iu.test(message))
        patch({
          notice: t(
            'identity.phone.cancelled',
            'Cancelled. Nothing further was sent. You can try again whenever you are ready.',
          ),
        });
      else patch({ error: message });
    } finally {
      working = false;
      patch({ busy: false });
    }
  }

  /** Restores the saved account. Provider discovery is public; status needs the saved local identity. */
  async function restore(): Promise<void> {
    const savedIssuer = await account.selectedIdentityIssuer();
    if (!savedIssuer || disposed) return;
    patch({ issuer: savedIssuer, issuerDraft: savedIssuer, hubs: await host.loadHosts() });
    const discovery = await account.createAccountClient(savedIssuer);
    let available: IdentityProviders;
    try {
      available = await discovery.providers();
    } catch {
      // An unreachable sign-in server is not the person's fault, and pairing still works without it.
      return patch({ error: SIGN_IN_UNREACHABLE, errorCode: 'sign-in-unreachable' });
    }
    if (disposed) return;
    patch({ providers: available });
    if (!(await account.loadLocalAccount(savedIssuer)) || disposed) return;
    const auth = await account.createAccountClient(savedIssuer);
    const user = await auth.session();
    if (disposed || !user) return;
    client = auth;
    const devices = await auth.request<IdentityDeviceStatus>('/devices');
    const saved = await account.accountTrust.hydrate(savedIssuer, devices);
    if (disposed) return;
    patch({ status: devices, record: saved, pending: devices.pendingRecovery });
    if (devices.pendingRecovery) patch({ page: 'wait' });
    else if (saved?.trust) patch({ page: 'account' });
  }

  // Reactions that the old screen ran as effects, keyed on the same inputs.
  let timer: ReturnType<typeof setInterval> | undefined;
  let pollKey: DeviceApprovalChallenge | undefined;
  let recoveredFor: unknown[] = [];
  let recoveredRun = 0;
  let cloudFor: AccountRecord | undefined | null = null;
  let cloudRun = 0;
  const changed = (previous: unknown[], next: unknown[]) =>
    previous.length !== next.length || next.some((value, index) => value !== previous[index]);
  function react(): void {
    if (disposed) return;
    const current = read();
    const polling = current.page === 'later-device' && !!current.challenge && !current.error && current.foreground;
    if (!polling || pollKey !== current.challenge) {
      if (timer) clearInterval(timer);
      timer = undefined;
      pollKey = undefined;
    }
    if (polling && !timer) {
      pollKey = current.challenge;
      timer = setInterval(() => void run('check-approval'), 3000);
    }
    const recoveredInputs = [current.record, current.page];
    if (changed(recoveredFor, recoveredInputs)) {
      recoveredFor = recoveredInputs;
      const ticket = ++recoveredRun;
      const { record } = current;
      if (current.recoveredHubs.length) patch({ recoveredHubs: [] });
      if (record?.trust === 'recovered' && current.page === 'account')
        void (async () => {
          const auth = await getClient();
          const computers = await recoveredComputers(auth.request, record, await host.loadHosts(), t);
          if (ticket === recoveredRun) patch({ recoveredHubs: computers });
        })().catch((failure: unknown) => {
          if (ticket === recoveredRun)
            patch({
              error:
                failure instanceof Error
                  ? failure.message
                  : t('identity.phone.loadComputers', 'Could not load your computers.'),
            });
        });
    }
    if (cloudFor !== current.record) {
      cloudFor = current.record;
      const ticket = ++cloudRun;
      const { record } = current;
      if (!record?.trust) {
        if (current.cloudHost) patch({ cloudHost: undefined });
      } else
        void host
          .loadCloudHosts()
          .then((saved) => {
            if (ticket !== cloudRun) return;
            const found = saved.find(
              (entry) => entry.person.issuer === record.issuer && entry.person.subject === record.subject,
            );
            // A record saved before the identity home said it runs no Po Cloud points at nothing: forget it.
            // ponytail: forgotten when Account opens, not at app start; move to the host manager if phantoms outlive test rigs.
            if (found && read().providers.cloud === false) return host.onForgetCloud?.(record.issuer);
            patch({ cloudHost: found });
            return undefined;
          })
          .catch((failure: unknown) => {
            if (ticket === cloudRun)
              patch({
                error:
                  failure instanceof Error
                    ? failure.message
                    : t('identity.phone.readCloud', 'Could not read Po Cloud on this phone.'),
              });
          });
    }
    // "Sign in with Po" connects once the phone is trusted and any recovery code is saved; a failure
    // leaves "Use Po Cloud" to try again. An identity home that runs no Po Cloud has nothing to connect.
    if (
      current.cloudSignIn &&
      current.providers.cloud !== false &&
      !cloudConnecting &&
      !current.busy &&
      current.page === 'account' &&
      current.record?.trust &&
      current.record.trust !== 'recovered' &&
      !current.cloudHost
    ) {
      cloudConnecting = true;
      void run('use-cloud');
    }
  }
  let scheduled = false;
  let subscription: { unsubscribe: () => void } | undefined;

  return {
    state,
    run,
    /** Starts the flow: restores any saved account and begins its reactions. Safe to call again after dispose. */
    start(): void {
      disposed = false;
      subscription ??= state.subscribe(() => {
        if (scheduled) return;
        scheduled = true;
        // After the change settles, like an effect after render; never re-enter a store update.
        queueMicrotask(() => {
          scheduled = false;
          react();
        });
      });
      react();
      if (options.restore === false) return;
      void restore().catch((failure: unknown) => {
        patch({
          error:
            failure instanceof Error
              ? failure.message
              : t('identity.phone.restoreFailed', 'Could not restore your account.'),
        });
      });
    },
    dispose(): void {
      disposed = true;
      subscription?.unsubscribe();
      subscription = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
      pollKey = undefined;
    },
    setForeground: (foreground: boolean) => patch({ foreground }),
    setDeviceName: (deviceName: string) => patch({ deviceName }),
    setIssuerDraft: (issuerDraft: string) => patch({ issuerDraft }),
    setEmail: (email: string) => patch({ email }),
    setCode: (code: string) => patch({ code, review: undefined }),
    setProviderKey: (providerKey: string) => patch({ providerKey }),
    /** A scanned device approval code; the review is fetched again for it. */
    scanned: (raw: string) => {
      const state = read();
      if (state.page !== 'approve' || !state.scanning || !state.foreground || state.busy) return;
      // The issuer generates 16 base64url characters. Never forward a host QR fragment to it.
      const code = raw.trim();
      if (!/^[A-Za-z0-9_-]{16}$/.test(code)) {
        return patch({
          scanning: false,
          code: '',
          review: undefined,
          error: t(
            'identity.phone.approvalQrOnly',
            'Scan a device approval code here. To pair a computer, use Scan on Home.',
          ),
        });
      }
      patch({ scanning: false, code, review: undefined, error: undefined });
    },
  };
}

export type PhoneAccountFlow = ReturnType<typeof createPhoneAccountFlow>;
