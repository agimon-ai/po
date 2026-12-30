import {
  createDirectHarnessRuntime,
  createHeadlessChildSessionService,
  type DirectHarnessRuntimeOptions,
} from '@agimon-ai/po-core/server';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { createPlacementJournal } from '@agimon-ai/po-network';
import { federationDigest } from '@agimon-ai/po-web-security/deviceProof';

import { cliHost, createCliPlatform, path } from '../../bin/hostBootstrap';
import type { ChildParentResolver } from './executionChild';

const MIRROR_SCOPE = 'child-mirrors:v1';
type Binding = Parameters<ChildParentResolver>[0];
type Mirror = NonNullable<Awaited<ReturnType<ChildParentResolver>>>;
/** Trusted host provisioning only. This is not a network request or a workspace session lookup. */
interface ApprovedMirror extends Mirror {
  binding: Binding;
  policyRevision: string;
}

function fingerprint({ caller, parent, destination, delegationId, parentGeneration }: Binding, policyRevision: string) {
  const via = caller.via;
  if (
    !via ||
    caller.org !== parent.networkId ||
    destination.networkId !== parent.networkId ||
    via.callingHostId !== parent.hostId ||
    parent.hostId === destination.hostId ||
    !Number.isSafeInteger(parentGeneration) ||
    parentGeneration < 0
  )
    return;
  const fields = [
    caller.principal.issuer,
    caller.principal.subject,
    caller.device.keyId,
    via.grantId,
    parent.networkId,
    parent.hostId,
    parent.workspaceId,
    parent.sessionId,
    destination.hostId,
    delegationId,
    policyRevision,
  ];
  if (!fields.every((value) => typeof value === 'string' && value.trim())) return;
  return federationDigest(JSON.stringify(['child-mirror-v1', parentGeneration, ...fields]), cliHost.webSecurityCrypto);
}

/** Host allocates a dedicated, non-discoverable Harness with this ID, never a coordinator or chat session. */
export function childMirrorSessionId(binding: Binding, policyRevision: string) {
  const digest = fingerprint(binding, policyRevision);
  if (!digest) throw new Error('Invalid mirror binding');
  return 'mirror-' + digest;
}

/** One issuer per host. Approved policy and Harness handles stay local. Only the immutable
 * delegation receipt and generation-fenced cancellation survive in the placement journal. */
export async function createChildMirrorIssuer(
  database: ScopedPoDbNamespace,
  approved: (delegationId: string) => Promise<ApprovedMirror | undefined>,
) {
  const journal = await createPlacementJournal(database, MIRROR_SCOPE);
  const active = new Map<string, AbortController>();
  async function live(id: string, digest: string, generation: number) {
    const row = await journal.get(id);
    const key = await journal.child(id);
    return (
      row?.digest === digest &&
      row.receipt.state === 'registered' &&
      row.receipt.generation === generation &&
      key?.delegationId === id &&
      key.parentGeneration === generation &&
      !key.cancelled
    );
  }
  const resolve: ChildParentResolver = async (binding) => {
    const { delegationId: id, parentGeneration: generation } = binding;
    // Do not look up a Harness for an unissued or already revoked remote identifier.
    const claim = await journal.child(id);
    if (!claim || claim.cancelled || claim.parentGeneration !== generation) return;
    const mirror = await approved(id);
    if (!mirror || mirror.revoked.aborted) return;
    const digest = fingerprint(binding, mirror.policyRevision);
    if (
      !digest ||
      digest !== fingerprint(mirror.binding, mirror.policyRevision) ||
      mirror.service.harnessSessionId !== 'mirror-' + digest
    )
      return;
    let controller = active.get(id);
    if (!controller) {
      controller = new AbortController();
      active.set(id, controller);
    }
    const revoked = AbortSignal.any([controller.signal, mirror.revoked]);
    if (!(await live(id, digest, generation)) || revoked.aborted) return;
    return {
      service: mirror.service,
      revoked,
      exportAnswer: (answer) => mirror.exportAnswer(answer),
      authorize: async (operation, prompt) =>
        (await mirror.authorize(operation, prompt)) &&
        (await live(id, digest, generation)) &&
        !revoked.aborted &&
        mirror.service.harnessSessionId === 'mirror-' + digest &&
        fingerprint(mirror.binding, mirror.policyRevision) === digest,
    };
  };
  return {
    resolve,
    async issue(id: string) {
      const mirror = await approved(id);
      if (!mirror || mirror.binding.delegationId !== id || mirror.revoked.aborted) return false;
      const { parent, destination, parentGeneration: generation } = mirror.binding;
      const digest = fingerprint(mirror.binding, mirror.policyRevision);
      if (
        !digest ||
        mirror.service.harnessSessionId !== 'mirror-' + digest ||
        !(await mirror.authorize('probe')) ||
        mirror.revoked.aborted
      )
        return false;
      const workspaceId = parent.workspaceId;
      const claim = await journal.reserve({
        kind: 'child',
        digest,
        target: destination,
        workspaceId,
        receipt: { attemptId: id, state: 'pending' },
        child: { delegationId: id, parentGeneration: generation },
      });
      if (claim === 'quota' || claim.intent.digest !== digest) return false;
      await journal.finish({
        ...claim.intent,
        receipt: {
          attemptId: id,
          state: 'registered',
          generation,
          ref: { kind: 'child', target: { ...destination, workspaceId, sessionId: mirror.service.harnessSessionId } },
        },
      });
      return !mirror.revoked.aborted && live(id, digest, generation);
    },
    async revoke(id: string, generation: number) {
      if (!(await journal.cancelChild(id, generation))) return false;
      active.get(id)?.abort();
      active.delete(id);
      return true;
    },
  };
}

/** Host-only opt-in. The platform must use private mirror storage outside the hub's session index.
 * Provision only model and storage capabilities; never copy a session's environment or tool registry. */
export interface NodeChildPolicy {
  /** Host-admitted, private storage outside all workspace and hub roots. Never taken from the wire. */
  privateRoot: string;
  startsPerHour: number;
  approved(id: string): Promise<
    | (Omit<ApprovedMirror, 'service' | 'reserve' | 'release' | 'capacity'> & {
        runtime: Required<Pick<DirectHarnessRuntimeOptions, 'model' | 'models'>>;
      })
    | undefined
  >;
}

/** Bind the trusted issuer to dedicated parent Harnesses. Probing consults policy only; neither
 * the journal nor model storage is opened until the destination has approved this admission. */
export function nodeChildMirrors(
  policy: NodeChildPolicy,
  database: () => Promise<ScopedPoDbNamespace | undefined>,
  signal: AbortSignal,
) {
  const root = policy.privateRoot;
  if (!root || !path.isAbsolute(root) || path.normalize(root) !== root || root === path.parse(root).root)
    throw new Error('Invalid private mirror root');
  type Grant = NonNullable<Awaited<ReturnType<NodeChildPolicy['approved']>>>;
  async function open(grant: Grant, sessionId: string, resume: boolean) {
    const { models, model } = grant.runtime;
    // The only derived component is a fixed-prefix base64url digest. Caller IDs never become paths.
    const cwd = path.join(root, sessionId);
    const platform = createCliPlatform({
      homeDirectory: cwd,
      temporaryDirectory: cwd,
      sessionsRoot: path.join(cwd, 'sessions'),
    });
    const runtime = await createDirectHarnessRuntime({
      cwd,
      platform,
      models,
      model,
      sessionId,
      ...(resume ? { resume: true } : {}),
      tools: [],
      activeToolNames: [],
    });
    const service = createHeadlessChildSessionService({ cwd, runtime });
    let revoked: Promise<boolean> | undefined;
    const revoke = () => {
      revoked = issuer!.then((registry) => registry.revoke(grant.binding.delegationId, grant.binding.parentGeneration));
      // The signal stops live lanes immediately. Shutdown also waits for the durable fence.
      void revoked.catch(() => {});
    };
    if (grant.revoked.aborted) revoke();
    else grant.revoked.addEventListener('abort', revoke, { once: true });
    return {
      runtime,
      service,
      revoked: grant.revoked,
      async close() {
        try {
          await service.close();
        } finally {
          grant.revoked.removeEventListener('abort', revoke);
          await runtime.dispose();
          await revoked;
        }
      },
    };
  }
  type Parent = Awaited<ReturnType<typeof open>>;
  const parents = new Map<string, Promise<Parent>>();
  let closing: Promise<void> | undefined;
  function close() {
    closing ??= Promise.all([...parents.values()].map(async (parent) => (await parent).close())).then(() => {});
    return closing;
  }
  signal.addEventListener(
    'abort',
    () => {
      void close().catch(() => {});
    },
    { once: true },
  );
  let issuer: ReturnType<typeof createChildMirrorIssuer> | undefined;
  async function approved(id: string): Promise<ApprovedMirror | undefined> {
    if (signal.aborted || closing || !Number.isSafeInteger(policy.startsPerHour) || policy.startsPerHour < 1) return;
    const grant = await policy.approved(id);
    if (
      !grant ||
      grant.revoked.aborted ||
      grant.binding.delegationId !== id ||
      !grant.runtime.models ||
      !grant.runtime.model
    )
      return;
    const { binding } = grant;
    const sessionId = childMirrorSessionId(binding, grant.policyRevision);
    const { parent, caller } = binding;
    const scope =
      'child-starts:' +
      federationDigest(
        JSON.stringify([
          parent.networkId,
          parent.hostId,
          parent.workspaceId,
          parent.sessionId,
          caller.principal.issuer,
          caller.principal.subject,
        ]),
        cliHost.webSecurityCrypto,
      );
    let loaded: Parent | undefined;
    const acquire = async (resume: boolean) => {
      if (signal.aborted || closing || grant.revoked.aborted) throw new Error('Child unavailable');
      let opening = parents.get(sessionId);
      if (!opening) {
        opening = open(grant, sessionId, resume);
        parents.set(sessionId, opening);
        void opening.catch(() => parents.delete(sessionId));
      }
      loaded = await opening;
      if (
        signal.aborted ||
        closing ||
        grant.revoked.aborted ||
        loaded.revoked.aborted ||
        loaded.service.harnessSessionId !== sessionId
      )
        throw new Error('Child unavailable');
      return loaded;
    };
    const db = async () => {
      const connection = await database();
      if (!connection) throw new Error('Child unavailable');
      issuer ??= createChildMirrorIssuer(connection, approved);
      return { journal: await createPlacementJournal(connection, scope), registry: await issuer };
    };
    const release = async (runId: string) => {
      const { journal } = await db();
      await journal.completeControl(runId, sessionId);
    };
    function track(handle: Awaited<ReturnType<Mirror['service']['start']>>) {
      handle.subscribe((event) => {
        if (event.state !== 'running' && event.state !== 'starting') void release(handle.runId).catch(() => {});
      });
      return handle;
    }
    return {
      ...grant,
      async capacity() {
        const connection = await database();
        if (!connection) return false;
        return (await createPlacementJournal(connection, scope)).laneAvailable(policy.startsPerHour, 3600000);
      },
      release,
      async reserve(runId) {
        const { journal, registry } = await db();
        if (!(await registry.issue(id)) || !(await registry.resolve(binding))) throw new Error('Child unavailable');
        const inserted = await journal.reserveLane(runId, sessionId, policy.startsPerHour, 3600000);
        if (!inserted) return false;
        try {
          await acquire(false);
          return true;
        } catch (error) {
          await release(runId);
          throw error;
        }
      },
      service: {
        harnessSessionId: sessionId,
        async start(request, startup) {
          if (!loaded) throw new Error('Child unavailable');
          return track(await loaded.service.start(request, startup));
        },
        get: (runId) => loaded?.service.get(runId),
        async delegatedRun(runId, parentId, key) {
          const { journal, registry } = await db();
          if (!(await registry.resolve(binding)) || !(await journal.hasControl(runId, sessionId))) return;
          const { service } = await acquire(true);
          const run = await service.delegatedRun(runId, parentId, key);
          if (run && run.state !== 'running') await release(runId);
          return run;
        },
        async restore(runId) {
          const { service, runtime } = await acquire(true);
          const handle = track(await service.restore!(runId));
          await runtime.admitResume();
          return handle;
        },
        async abandon(runId) {
          const { service } = await acquire(true);
          await service.abandon!(runId);
          await release(runId);
        },
      },
    };
  }
  const resolve: ChildParentResolver = async (binding) => {
    const mirror = await approved(binding.delegationId);
    if (!mirror || fingerprint(binding, mirror.policyRevision) !== fingerprint(mirror.binding, mirror.policyRevision))
      return;
    const connection = await database();
    if (!connection) return;
    // An approved grant can be narrowed or revoked, never rebound. Probes only read.
    const row = await (await createPlacementJournal(connection, MIRROR_SCOPE)).mirrorBinding(binding.delegationId);
    if (row && (row.cancelled || row.digest !== fingerprint(binding, mirror.policyRevision))) return;
    return mirror;
  };
  return Object.assign(resolve, { close });
}
