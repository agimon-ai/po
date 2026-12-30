# Po on EC2: offline provisioning reference

This beta.87 reference declares a dedicated EC2 VM and an SSH-only security group. It is not a deployed stack or a retained-storage/replacement acceptance pass. No Po release pins are changed. The existing [VPS bootstrap](../po-selfhost-vps/) remains a separate, explicit step.

## Offline plan

Use Node.js 24.11.1 or newer. From this directory, run `npm ci` first (requires registry access or a populated npm cache). Only the checks after dependency installation are offline:

```sh
npm ci
export PO_EC2_SSH_CIDR=203.0.113.7/32
export PO_EC2_VPC_ID=vpc-0123456789abcdef0
export PO_EC2_SUBNET_ID=subnet-0123456789abcdef0
export PO_EC2_AMI_ID=ami-0123456789abcdef0
export PO_EC2_INSTANCE_TYPE=t4g.small
export PO_EC2_KEY_NAME=offline-fixture
npm run plan
npm run typecheck
npm test
```

These IDs are placeholders, not deployable inputs. The reference requires an existing VPC, subnet and SSH key pair. It creates no DNS or IAM resources and exposes no Po ports. For live use, verify that TCP 22 is routable from the operator IPv4 `/32` to the instance; the security group permits it but does not create a route. The subnet and AMI must be appropriate to the selected region, and the AMI architecture must match the instance type. Verify the AMI publisher and prerequisite packages separately. Those checks are not simulated as deployment evidence.

Expect `Plan: 2 to create`, with `[PoHost] create` and `[PoSsh] create`. Ingress is TCP 22 only.

`npm run plan` runs the full native Alchemy planner with no resource exclusions, in temporary empty local state. `scripts/offline.cjs` simulates only EC2 empty discovery and the CLI version lookup. Telemetry is disabled. Credentials are fake, the account is a fixture, and the fixture region is us-east-1. Other network requests, sockets and SSH are denied. Existing credentials, dotenv files, profiles and deployment state are not inherited. All fixture files are removed afterward. This previews fresh declarations, not cloud drift, permissions, costs, capacity, AMI validity or service readiness. Native `alchemy plan` is **not offline**: beta.87 performs provider discovery. Do not substitute it for this command under an offline-only authorization.

## Intended operator handoff, not executed

No deployment command is supplied here. A future approved deployment needs real provider configuration and a persistent Alchemy state directory, not the temporary fixture. Keep one checkout/stage and serialize all operations. The host and firewall are decorated with `RemovalPolicy.protect()`, which rejects Alchemy replacement or deletion after the policy is stored. Do not remove that protection, rename the stack/stage, use `--adopt`, or run another state file as a recovery shortcut.

After an independently approved provision:

1. Record the instance ID, region, root volume ID and SSH address. Obtain the SSH host key fingerprint through a trusted provider console channel. Never trust unauthenticated `ssh-keyscan` output alone or disable strict host-key checking.
2. Verify the fingerprint before adding the host to `known_hosts`. Provision system-wide Node/npm and the other [VPS prerequisites](../po-selfhost-vps/README.md#before-you-start) using a reviewed procedure. This stack has no cloud-init application installer, Docker build, instance profile or public HTTP listener.
3. In the existing VPS template, set `PO_VPS_SSH_TARGET=ubuntu@<verified-address>` (or the AMI's actual admin account), retain its installation ID, and follow its plan, check-host and install procedure. The bootstrap uses strict SSH and installs a non-root systemd service with private Po listeners. The public pins still predate the immutable-install correction; this reference does not resolve that release gate.
4. Connect only through the VPS guide's strict SSH loopback tunnel, with the same local and remote web port. Provider authentication plus the pinned SSH identity is the access boundary, not a publicly exposed Po console.

## State and teardown limitations

Fresh Po state lives on the VM root filesystem at `/var/lib/po-selfhost`. Stop/start persistence is expected from EBS, not verified here. In beta.87 `EC2.InstanceProps` and `buildRunInstancesRequest` expose **no block-device mapping or root `DeleteOnTermination` control**. This reference cannot enforce `DeleteOnTermination=false`. The AMI/root mapping may delete the root volume on out-of-band termination. Alchemy protection is not a backup, cloud deletion protection, or a guarantee against external termination or missing-resource recreation.

Before any termination, replacement or protection change, stop Po and take a consistent private backup of its complete state, ownership and installation marker. Independently verify the root volume's actual deletion setting and any retained backup. If a volume is manually retained, record its ID and encryption/access requirements and explicitly approve its eventual cleanup. Do not assume an old root disk can simply attach to a new host and boot unchanged.

A separately retained EBS disk, provider-ID/UUID mount guard, continuous mount-loss behavior and ordered cross-VM handoff require a separate design and acceptance. This reference neither formats nor auto-attaches a data disk and does not force handoff into fresh install. Never restore over a live writer. `alchemy destroy` is intentionally blocked by protection; the VPS retained-data uninstall does not delete the VM. Any eventual VM, security group or retained-volume cleanup needs a separate explicit operator decision after backup verification.

Local tests check TypeScript types, fixture-backed native plans for both resources, invalid CIDR and missing-setting rejection, and source protection assertions. Validate provider provisioning, host-key verification, bootstrap, browser/model access, upgrades, recovery, and teardown in your target AWS account before production use.

Source contracts: `@alchemy.run/aws@2.0.0-beta.87`, `src/EC2/Instance.ts`, `src/EC2/SecurityGroup.ts`; `alchemy@2.0.0-beta.87`, `src/RemovalPolicy.ts`. [EC2 root volumes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/RootDeviceStorage.html).
