import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));

test('offline Kubernetes plan requires a pinned image and private single-writer storage', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'po-kube-plan-'));
  try {
    const home = join(scratch, 'home');
    mkdirSync(home);
    cpSync(join(source, 'alchemy.run.ts'), join(scratch, 'alchemy.run.ts'));
    symlinkSync(join(source, 'node_modules'), join(scratch, 'node_modules'), 'dir');
    const plan = (image) => {
      const result = spawnSync(
        process.execPath,
        [
          join(source, 'node_modules', 'alchemy', 'bin', 'cli.js'),
          'plan',
          '--no-input',
          '--detailed',
          '--stage',
          'test',
        ],
        {
          cwd: scratch,
          encoding: 'utf8',
          timeout: 20_000,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            KUBECONFIG: join(scratch, 'does-not-exist'),
            PO_KUBE_CONTEXT: 'offline-fixture',
            PO_KUBE_NAMESPACE: 'po-test',
            PO_KUBE_STORAGE_CLASS: 'csi-test',
            PO_KUBE_IMAGE: image,
          },
        },
      );
      if (result.error) throw result.error;
      return { status: result.status, output: result.stdout + result.stderr };
    };
    const good = plan(`example.invalid/po@sha256:${'1'.repeat(64)}`);
    assert.equal(good.status, 0, good.output);
    assert.match(good.output, /Plan: 3 to create/);
    assert.match(good.output, /kind: StatefulSet/);
    assert.match(good.output, /replicas: 1/);
    assert.equal([...good.output.matchAll(/ReadWriteOncePod/g)].length, 2);
    assert.match(good.output, /whenDeleted: Retain/);
    assert.match(good.output, /whenScaled: Retain/);
    assert.match(good.output, /kind: NetworkPolicy/);
    assert.match(good.output, /ingress: \[\]/);
    assert.doesNotMatch(good.output, /kind: Ingress|type: (LoadBalancer|NodePort)|hostNetwork: true/);
    const bad = plan('example.invalid/po:latest');
    assert.notEqual(bad.status, 0);
    assert.match(bad.output, /PO_KUBE_IMAGE/);
    assert.doesNotMatch(bad.output, /Plan: 3 to create/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
