import type { PoHostTerminalService } from '@agimon-ai/po-contract';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';
import { RegistryClientError } from '@agimon-ai/po-registry-client';
import { createNodeRegistryClient } from '@agimon-ai/po-registry-client/node';
import type { PairingRequestView, RemoteAccessStateView } from '@agimon-ai/po-remote/remoteContract';

import { cliHost } from '../../../bin/hostBootstrap';
import { parseAdmin } from '../../adminProgram';
import { wantsHelp } from '../../router';
import { daemonClient } from './daemonClient';
import { safe, terminal } from './presenter';

interface Snapshot {
  state: RemoteAccessStateView;
  intent?: boolean;
  restoreFailed?: boolean;
  linked?: boolean;
  origin?: string;
  org?: string;
  host?: string;
  subject?: string;
}
interface Invitation {
  transport: string;
  invitationGeneration: number;
  pairUrl: string;
  expiresAt: string;
}

export async function executeHost(
  args: string[],
  request: Awaited<ReturnType<typeof daemonClient>>,
  io: ReturnType<typeof terminal>,
  label: string,
  wait: (ms: number) => Promise<void> = (ms) => cliHost.sleep(ms),
  parsed?: ReturnType<typeof parseAdmin>,
) {
  const [command, arg] = args;
  const { print } = io;
  const snapshot = (transport: string) => request<Snapshot>(transport + '/state');
  async function status() {
    const direct = await snapshot('tunnel');
    const relay = direct.state.transport === 'lan' ? undefined : await snapshot('relay');
    print(
      relay?.linked
        ? 'Po Cloud: ' + [relay.origin, relay.org, relay.host, relay.subject].map(safe).join(' / ')
        : 'Po Cloud: not linked',
    );
    const phones = new Set<string>();
    for (const result of [direct, relay]) {
      if (!result) continue;
      const { state, intent, restoreFailed } = result;
      print(
        (state.transport === 'relay' ? 'Private Relay' : state.transport) +
          ': ' +
          (restoreFailed ? 'restore failed' : state.status === 'starting' && intent ? 'restoring' : state.status) +
          '; persisted opt-in: ' +
          (intent ? 'yes' : 'no'),
      );
      for (const phone of state.trustedDevices) phones.add(phone.id);
      for (const entry of state.pending) print('Pending: ' + safe(entry.approvalRef) + ' ' + safe(entry.userAgent));
      for (const entry of state.correlations ?? [])
        print([entry.approvalRef, entry.stage, entry.federationStatus].map(safe).join(' '));
    }
    print('Trusted phones: ' + phones.size);
    return relay;
  }
  async function decide(ref: string, deny: boolean, minted?: Invitation) {
    if (!/^[\w-]+$/u.test(ref)) throw new Error('Invalid reference');
    const { request: live } = await request<{ request: PairingRequestView }>('pairing/requests/' + ref);
    const now = Date.now();
    const expiresAt = Math.min(Date.parse(live.expiresAt), now + (live.approvalRemainingMs ?? 0));
    const remaining = expiresAt - now;
    if (
      (live.transport !== 'relay' && live.transport !== 'lan' && live.transport !== 'tunnel') ||
      live.approvalRef !== ref ||
      !(remaining > 0) ||
      (minted && (live.transport !== minted.transport || live.invitationGeneration !== minted.invitationGeneration))
    )
      throw new Error('Not pending');
    print(
      [
        'Host: ' + safe(label),
        'Transport: ' + safe(live.transport),
        'Device: ' + safe(live.userAgent),
        'Reported IP: ' + safe(live.edgeIp),
        'Commitment: ' + (live.commitmentBound ? 'bound' : 'unbound'),
        'Match code: ' + safe(live.comparisonCode),
        'Account proof: ' + safe(live.accountProofStatus),
        'Request: ' + ref + ' (' + Math.ceil(remaining / 1000) + 's left)',
      ].join('\n'),
    );
    if (!deny && !io.interactive) throw new Error('Interactive approval required');
    const approve = !deny && (await io.ask('[a]pprove / [D]eny', remaining)) === 'a';
    if (Date.now() >= expiresAt) throw new Error('Not pending');
    const route = live.transport === 'lan' ? 'tunnel' : live.transport;
    await request(route + '/pairing/' + ref + (approve ? '/approve' : '/deny'), {});
    print(approve ? 'Approved.' : 'Denied.');
    return approve;
  }
  if (command === 'status' && args.length === 1) {
    await status();
    return;
  }
  if (command === 'unlink' && args.length === 1) {
    await request('relay/unlink', {});
    print('Unlinked.');
    return;
  }
  if (command === 'relay' && args.length === 2 && (arg === 'on' || arg === 'off')) {
    await request('relay/' + (arg === 'on' ? 'enable' : 'disable'), {});
    await status();
    return;
  }
  if ((command === 'approve' || command === 'deny') && args.length === 2 && arg) {
    await decide(arg, command === 'deny');
    return;
  }
  if (command === 'register') {
    const values = (parsed ?? parseAdmin('host', args)).opts<{ name?: string; origin?: string }>();
    // A leading dash in a label needs the explicit --name=-label form.
    if (
      args.some(
        (token, i) =>
          (token === '--name' || token === '--origin') && args[i + 1]?.startsWith('-') && args[i + 1] !== '-',
      )
    )
      throw new Error('Invalid registration value');
    if (values.name === '') throw new Error('Invalid name');
    const cloud = marketplaceOrigin(values.origin);
    const code = await request<{ url: string; userCode: string; expiresAt: number }>('relay/start', {
      origin: cloud,
      name: values.name,
    });
    if (
      !/^[A-Za-z0-9-]{4,16}$/u.test(code.userCode) ||
      code.url !== cloud + '/api/owner/device?user_code=' + code.userCode ||
      !(code.expiresAt > Date.now())
    )
      throw new Error('Invalid code');
    print(io.qr(code.url));
    print('Open ' + code.url + ' and verify ' + code.userCode);
    while (Date.now() < code.expiresAt) {
      await wait(5000);
      const result = await request<{ status: string }>('relay/finish', {});
      if (result.status === 'pending') continue;
      if (result.status !== 'linked' || !(await status())?.linked) throw new Error('Not linked');
      print('Linking to Po Cloud does not enable any remote transport on its own.');
      if ((await io.ask('Enable Private Relay? [y/N]')) === 'y') {
        await request('relay/enable', {});
        await status();
      }
      return;
    }
    throw new Error('Expired');
  }
  if (command !== 'pair' || !io.interactive) throw new Error('Interactive pairing required');
  let selected;
  try {
    const options = (parsed ?? parseAdmin('host', args)).opts<{ tunnel?: boolean; transport?: string }>();
    if (args.length > 3 || (options.tunnel && args.length !== 2)) throw new Error('Invalid pairing options');
    selected = options.tunnel ? 'tunnel' : (options.transport ?? 'relay');
  } catch {
    throw new Error('Unsupported transport');
  }
  if (selected !== 'relay' && selected !== 'lan' && selected !== 'tunnel') throw new Error('Unsupported transport');
  const transport = selected === 'lan' ? 'tunnel' : selected;
  const { state } = await snapshot(transport);
  if (state.transport !== selected) throw new Error('Transport unavailable');
  if (state.status !== 'on') {
    if ((await io.ask('Enable ' + selected + '? [y/N]')) !== 'y') return;
    await request(transport + '/enable', {});
  }
  const minted = await request<Invitation>(transport + '/codes', {});
  if (minted.transport !== selected || !Number.isSafeInteger(minted.invitationGeneration))
    throw new Error('Invalid invitation');
  const hide = io.showInvitation(minted.pairUrl);
  let ref: string | undefined;
  try {
    while (Date.now() < Date.parse(minted.expiresAt)) {
      await wait(750);
      const { state: current } = await snapshot(transport);
      if (current.transport !== selected || current.invitationGeneration !== minted.invitationGeneration) break;
      if (current.invitationState === 'active') continue;
      if (current.invitationState === 'claimed')
        ref = current.pending.find(
          (entry) => entry.invitationGeneration === minted.invitationGeneration && entry.transport === selected,
        )?.approvalRef;
      break;
    }
  } finally {
    hide();
  }
  if (!ref) {
    print('Invitation expired or replaced. Check po host status.');
    return;
  }
  if (!(await decide(ref, false, minted))) return;
  const deadline = Date.now() + 180000;
  let registered = false;
  while (Date.now() < deadline) {
    await wait(1000);
    const { state: current } = await snapshot(transport);
    if (current.transport !== selected || current.invitationGeneration !== minted.invitationGeneration) break;
    const progress = current.correlations?.find((item) => item.approvalRef === ref);
    if ((progress?.stage === 'key_registered' || progress?.stage === 'phone_confirmed') && !registered) {
      registered = true;
      print(
        'Device key registered on this host (' +
          safe(label) +
          '). Waiting for signed phone reconnect & confirmation...',
      );
    }
    if (progress?.stage === 'phone_confirmed') {
      print('Paired and confirmed on ' + safe(label) + '.');
      print('Federation: ' + safe(progress.federationStatus));
      return;
    }
  }
  print('Phone confirmation not observed. Check po host status.');
}
async function sessionCommand(args: string[]) {
  const [command, id, generation] = args;
  const environment = cliHost.runtime.environment ?? {};
  const client = createNodeRegistryClient({ environment, homeDirectory: environment.HOME ?? cliHost.homeDirectory });
  if (command === 'sessions' && args.length <= 2)
    return client.request('session/list', id === undefined ? {} : { cursor: id });
  if (command === 'session' && id && args.length === 2) return client.request('session/get', { sessionId: id });
  if (command === 'close' && id && generation && args.length === 3 && /^[1-9]\d*$/u.test(generation))
    return client.request('session/close', {
      sessionId: id,
      generation: Number(generation),
      idempotencyKey: crypto.randomUUID(),
    });
  throw new TypeError('Invalid session command.');
}

export async function runHost(
  args: string[],
  host: PoHostTerminalService | undefined,
  parsed?: ReturnType<typeof parseAdmin>,
) {
  if (!host?.writeStdout) return 1;
  if (!args.length || wantsHelp(args)) {
    const { commandHelp } = await import('../../program');
    host.writeStdout(commandHelp('host', ...args));
    return 0;
  }
  if (args[0] === 'sessions' || args[0] === 'session' || args[0] === 'close') {
    try {
      const result = await sessionCommand(args);
      host.writeStdout(JSON.stringify(result) + '\n');
      if (('session' in result && !result.session) || ('closed' in result && !result.closed)) {
        host.writeStderr?.('Session missing or changed. Check po host sessions for the current ID and generation.\n');
        return 1;
      }
      return 0;
    } catch (error) {
      host.writeStderr?.(
        error instanceof RegistryClientError
          ? error.code + ': ' + error.message + '\n'
          : 'Check the local Po home and session arguments with po host --help.\n',
      );
      return 1;
    }
  }
  try {
    await executeHost(
      args,
      await daemonClient(cliHost.runtime.environment ?? {}),
      terminal(host, process),
      cliHost.hostname(),
      undefined,
      parsed,
    );
    return 0;
  } catch {
    host.writeStderr?.(
      'Host operation not completed. Check the local daemon, po host status and po host --help. Approvals require a live request and interactive terminal.\n',
    );
    return 1;
  }
}
