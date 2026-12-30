import { createHash } from 'node:crypto';

import { PoOwnerObject } from '../../src/composition/poOwnerObject';
import type { PoWorkerEnv } from '../../src/composition/poSessionObject';
import { ownerSpaceRoutes } from '../../src/composition/space';

export class HostedOwner extends PoOwnerObject {
  protected override storageLayout() {
    return 'v2' as const;
  }

  override async accountUpload(...args: Parameters<PoOwnerObject['accountUpload']>) {
    const [, target, , options] = args;
    if (target.endsWith('/chunked') !== (options.contentLength === undefined))
      throw new Error('Unexpected RPC content length');
    return super.accountUpload(...args);
  }

  protected override async spaceMember(subject: string, org: string) {
    return subject === 'ada' && org === 'acme';
  }
}

export default {
  async fetch(request: Request, env: PoWorkerEnv) {
    const url = new URL(request.url);
    const owners = env.PO_OWNER;
    const org = 'acme';
    const bucket = env.PO_ARTIFACTS!;
    if (url.pathname === '/keys') return Response.json((await bucket.list()).objects.map((o) => o.key));
    if (url.pathname === '/transfer') {
      const [, personal] = ownerSpaceRoutes(bucket, {
        layout: 'v2',
        org,
        authority: (key) => owners.get(owners.idFromName('account:' + key)),
      });
      const endpoint = personal!.rows.transfer!;
      const root = personal!.root + '/' + url.searchParams.get('key');
      if (request.method === 'GET') {
        await endpoint.pin(root + '/source');
        return new Response('unfenced pin accepted');
      }
      // An incoming DO file does not need the account store to own the source.
      const bytes = await request.arrayBuffer();
      const op = {
        srcAuthority: 'session',
        srcKey: '/incoming',
        srcStoreKind: 'do_fs' as const,
        srcMutationGen: 1,
        srcSha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'),
        srcSize: bytes.byteLength,
        srcVersion: null,
        srcEtag: null,
        dstAuthority: endpoint.authority,
        dstKey: root + '/received',
        opId: crypto.randomUUID(),
        createdMs: Date.now(),
        expiresMs: Date.now() + 60000,
      };
      if (!(await endpoint.publishExclusive(op, new Blob([bytes]).stream())))
        return new Response(null, { status: 409 });
      return Response.json({ opId: op.opId, published: (await endpoint.probe(op))?.customMetadata?.opId });
    }
    const owner = owners.get(owners.idFromName('org:' + org));
    await owner.bindOwnerOrg(org);
    const headers = new Headers(request.headers);
    headers.set('x-po-api-caller-locality', 'remote');
    headers.set('x-po-api-caller-device-id', 'test');
    headers.set('x-po-api-caller-step-up', 'verified');
    headers.set(
      'x-po-api-caller-federation',
      JSON.stringify({
        principal: { issuer: env.PO_IDENTITY_ISSUER, subject: headers.get('subject') ?? 'ada' },
        org: headers.get('org') ?? org,
        device: { keyId: 'test' },
      }),
    );
    const chunked = url.searchParams.get('path') === 'chunked';
    headers.delete('content-length');
    const body =
      request.body && (chunked ? request.body.pipeThrough(new TransformStream()) : await request.arrayBuffer());
    return owner.fetch(request.url, { method: request.method, headers, body });
  },
};
