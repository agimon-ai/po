import * as Hetzner from '@alchemy.run/hetzner';
import * as Alchemy from 'alchemy';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

export const stack = Alchemy.Stack(
  'PoSelfHostHetzner',
  { providers: Hetzner.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const client = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/32$/)),
      'PO_HETZNER_SSH_CIDR',
    );
    const firewall = yield* Hetzner.Firewall('PoSsh', {
      rules: [{ direction: 'in', protocol: 'tcp', port: '22', sourceIps: [client] }],
    }).pipe(RemovalPolicy.protect());
    const host = yield* Hetzner.Server('PoHost', {
      serverType: yield* Config.String('PO_HETZNER_SERVER_TYPE'),
      image: yield* Config.String('PO_HETZNER_IMAGE'),
      location: yield* Config.String('PO_HETZNER_LOCATION'),
      // A raw MIME payload bypasses beta.87's automatic NodeSource root script.
      // Prerequisites and Po are installed separately after SSH identity verification.
      userData: 'Content-Type: text/cloud-config\nMIME-Version: 1.0\n\n#cloud-config\n{}\n',
      sshKeys: [{ id: yield* Config.Int('PO_HETZNER_SSH_KEY_ID') }],
      firewalls: [firewall],
      enableIpv4: true,
      enableIpv6: false,
      deleteProtection: true,
    }).pipe(RemovalPolicy.protect());
    return { serverId: host.id, sshAddress: host.ipv4 };
  }),
);

export default stack;
