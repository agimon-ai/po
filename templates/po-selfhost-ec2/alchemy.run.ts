import * as AWS from '@alchemy.run/aws';
import * as EC2 from '@alchemy.run/aws/EC2';
import * as Alchemy from 'alchemy';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

export const stack = Alchemy.Stack(
  'PoSelfHostEc2',
  { providers: AWS.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const client = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\/32$/)),
      'PO_EC2_SSH_CIDR',
    );
    const firewall = yield* EC2.SecurityGroup('PoSsh', {
      vpcId: yield* Config.schema(Schema.TemplateLiteral(['vpc-', Schema.String]), 'PO_EC2_VPC_ID'),
      description: 'Po operator SSH only, no public Po ports',
      ingress: [{ ipProtocol: 'tcp', fromPort: 22, toPort: 22, cidrIpv4: client }],
    }).pipe(RemovalPolicy.protect());
    const host = yield* EC2.Instance('PoHost', {
      imageId: yield* Config.String('PO_EC2_AMI_ID'),
      instanceType: yield* Config.String('PO_EC2_INSTANCE_TYPE'),
      subnetId: yield* Config.schema(Schema.TemplateLiteral(['subnet-', Schema.String]), 'PO_EC2_SUBNET_ID'),
      keyName: yield* Config.String('PO_EC2_KEY_NAME'),
      securityGroupIds: [firewall.groupId],
      associatePublicIpAddress: true,
      metadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 1 },
      tags: { Name: 'po-selfhost' },
    }).pipe(RemovalPolicy.protect());
    return { instanceId: host.instanceId, sshAddress: host.publicIpAddress };
  }),
);

export default stack;
