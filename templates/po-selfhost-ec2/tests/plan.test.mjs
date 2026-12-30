import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { plan } from '../scripts/plan.mjs';

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = {
  PO_EC2_SSH_CIDR: '203.0.113.7/32',
  PO_EC2_VPC_ID: 'vpc-0123456789abcdef0',
  PO_EC2_SUBNET_ID: 'subnet-0123456789abcdef0',
  PO_EC2_AMI_ID: 'ami-0123456789abcdef0',
  PO_EC2_INSTANCE_TYPE: 't4g.small',
  PO_EC2_KEY_NAME: 'offline-fixture',
};

test('full native plan uses only simulated empty discovery and exposes SSH alone', () => {
  const result = plan(fixture);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Plan: 2 to create/);
  assert.match(result.output, /\[PoHost\] create/);
  assert.match(result.output, /\[PoSsh\] create/);
  assert.match(result.output, /fromPort: 22/);
  assert.match(result.output, /toPort: 22/);
  assert.doesNotMatch(result.output, /7533|7534/);
  assert.match(result.audit, /DescribeSecurityGroups/);
  assert.doesNotMatch(result.audit, /DENIED/);
});

test('unsafe ingress and missing settings are refused offline', () => {
  for (const cidr of ['0.0.0.0/0', '203.0.113.0/24', '999.0.0.1/32', '::/0']) {
    const result = plan({ ...fixture, PO_EC2_SSH_CIDR: cidr });
    assert.notEqual(result.status, 0, cidr);
    assert.match(result.output, /PO_EC2_SSH_CIDR/);
    assert.doesNotMatch(result.audit, /DENIED/);
  }
  const result = plan({});
  assert.notEqual(result.status, 0);
  assert.match(result.output, /PO_EC2_SSH_CIDR/);
});

test('both native resources are protected and bootstrap is an explicit separate step', () => {
  const source = readFileSync(join(projectDir, 'alchemy.run.ts'), 'utf8');
  assert.equal((source.match(/RemovalPolicy\.protect\(\)/g) ?? []).length, 2);
  assert.doesNotMatch(source, /userData:|instanceProfileName:|main:|context:|VolumeAttachment|Hetzner\.Service\(/);
});
