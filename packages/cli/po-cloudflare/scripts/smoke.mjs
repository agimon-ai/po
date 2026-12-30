// Smoke check of a deployed signed-in Po Cloud Worker, the Phase 2 staging acceptance:
// health, providers, an unauthenticated socket refused, then email-code sign-in, personal org, workspace,
// session, socket prompt with a reply in the transcript, and delete.
// Usage: PO_SMOKE_EMAIL=you@example.com [PO_SMOKE_PROVIDER_KEY=...] node scripts/smoke.mjs https://po.example.test
// The email code is read from stdin when it arrives in the inbox. Without PO_SMOKE_PROVIDER_KEY the account's
// stored key is used.
import { createInterface } from 'node:readline/promises';

import { createProtocolClient, PoSessionContract, webSocketLink } from '@agimon-ai/po-core/sessionProtocol';

const base = process.argv[2]?.replace(/\/$/u, '');
const email = process.env.PO_SMOKE_EMAIL;
if (!base || !email) {
  console.error('Usage: PO_SMOKE_EMAIL=you@example.com node scripts/smoke.mjs https://<worker>');
  process.exit(2);
}
const socketBase = base.replace(/^http/u, 'ws');
const step = (name) => console.log(`- ${name}`);
const expectStatus = async (response, accepted, name) => {
  const list = Array.isArray(accepted) ? accepted : [accepted];
  if (!list.includes(response.status))
    throw new Error(`${name}: expected ${list.join(' or ')}, got ${response.status} ${await response.text()}`);
  return response;
};

try {
  step('health and providers');
  await expectStatus(await fetch(`${base}/healthz`), 200, 'healthz');
  const providers = await expectStatus(await fetch(`${base}/api/auth/providers`), 200, 'providers');
  await providers.json();

  step('an unauthenticated session socket is refused');
  // fetch cannot send an upgrade, so try a real socket: the Worker answers 401/403 and it never opens.
  const opened = await new Promise((done) => {
    const probe = new WebSocket(`${socketBase}/api/workspaces/none/sessions/none/ws`);
    probe.addEventListener('open', () => (probe.close(), done(true)), { once: true });
    probe.addEventListener('error', () => done(false), { once: true });
  });
  if (opened) throw new Error('unauthenticated session socket opened');

  step('email-code sign-in (Origin po://, as the apps send it)');
  const auth = (path, body, cookie = '') =>
    fetch(`${base}/api/auth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'po://', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  await expectStatus(await auth('email-otp/send-verification-otp', { email, type: 'sign-in' }), 200, 'send code');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const otp = (await input.question(`Email code sent to ${email}: `)).trim();
  input.close();
  const signedIn = await expectStatus(await auth('sign-in/email-otp', { email, otp }), 200, 'sign in');
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];

  step('personal org');
  const personal = await expectStatus(
    await auth('personal-org', { trigger: 'cloud-workspace' }, cookie),
    200,
    'personal org',
  );
  const { organizationId: org, workspaceId } = await personal.json();
  const cloud = (path, init = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { cookie, 'x-po-org': org, 'content-type': 'application/json', ...init.headers },
    });
  if (process.env.PO_SMOKE_PROVIDER_KEY)
    await expectStatus(
      await cloud(`/api/orgs/${org}/provider-key`, {
        method: 'POST',
        body: JSON.stringify({ apiKey: process.env.PO_SMOKE_PROVIDER_KEY }),
      }),
      200,
      'provider key',
    );

  step('workspace list, new session');
  const listed = await (await expectStatus(await cloud('/api/workspaces'), 200, 'list workspaces')).json();
  if (!listed.workspaces.some((workspace) => workspace.id === workspaceId))
    throw new Error('personal workspace not listed');
  const created = await expectStatus(
    await cloud(`/api/workspaces/${workspaceId}/sessions`, { method: 'POST', body: JSON.stringify({ name: 'Smoke' }) }),
    201,
    'create session',
  );
  const { sessionId } = await created.json();

  step('session socket, prompt, reply in the transcript');
  const socket = new WebSocket(`${socketBase}/api/workspaces/${workspaceId}/sessions/${sessionId}/ws`, {
    headers: { cookie, 'x-po-org': org },
  });
  await new Promise((done, fail) => {
    socket.addEventListener('open', done, { once: true });
    socket.addEventListener('error', () => fail(new Error('session socket refused')), { once: true });
  });
  const client = createProtocolClient({ openLink: async () => webSocketLink(socket) });
  await client.connect();
  const session = await client.get(PoSessionContract, { sessionId });
  await session.prompt({ text: 'Reply with the single word: pong', waitFor: 'settled' });
  const page = await session.readTranscriptPage({});
  session.release();
  client.dispose();
  const replied = page.entries.some((entry) => entry.type === 'message' && entry.message?.role === 'assistant');
  if (!replied) throw new Error(`no assistant reply in the transcript: ${JSON.stringify(page.entries).slice(0, 500)}`);

  step('delete session');
  await expectStatus(
    await cloud(`/api/workspaces/${workspaceId}/sessions/${sessionId}`, { method: 'DELETE' }),
    204,
    'delete',
  );
  console.log(`PASS smoke ${base}`);
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
