import { PO_CODEMODE_CATALOG_CONTRACT, type PoCodemodeCatalogEntry } from '../../../schemas/codemode';
import { createServerTelemetry } from '../../../services/serverTelemetry';
import type { BorrowedHarnessTool } from '../../child/adapters/headlessChildTools';
import { createHeadlessEphemeralForkService } from '../../child/adapters/headlessEphemeralFork';
import type { EphemeralForkOptions } from '../../child/types/ephemeralFork';
import { projectTool } from './headlessHost';
import type { HeadlessSessionState } from './headlessSessionState';
import { childParentTools } from './headlessSessionTools';

export function sessionForkService(shared: HeadlessSessionState) {
  const telemetry = shared.platform.telemetry
    ? createServerTelemetry({ host: shared.platform.telemetry, serviceName: 'po-core' })
    : undefined;
  return createHeadlessEphemeralForkService({
    ...(shared.platform.telemetry ? { hostTelemetry: shared.platform.telemetry } : {}),
    runtime: shared.runtime,
    models: () => shared.modelRuntime,
    isAuthorized: () => !shared.disposed,
    tools: (allowedMembers, discovery) => forkReadonlyTools(shared, allowedMembers, discovery),
    ...(telemetry ? { telemetry } : {}),
  });
}

/** Bind only the admitted parent generation. A replacement never inherits an old fork's grants. */
export function forkReadonlyTools(
  shared: HeadlessSessionState,
  requested?: EphemeralForkOptions['allowedMembers'],
  discovery?: EphemeralForkOptions['discoverForkReads'],
) {
  const parent = childParentTools(shared);
  const host = shared.headlessHost;
  const bind = parent?.bindChild;
  if (!host || !bind || shared.options.childCodeMode) return [];
  const catalog = discovery ? shared.mcpServiceRoot?.resolve(PO_CODEMODE_CATALOG_CONTRACT) : undefined;
  const entries = new Map(catalog?.list().map((entry) => [entry.name, entry]));
  const declared = (entry: PoCodemodeCatalogEntry, name: string) => {
    const member = entry.access?.members?.[name];
    if (!entry.portable || !entry.access?.childScope || entry.name === 'shell' || name.includes('.')) return false;
    if (member?.effect !== 'read' || member.caller === 'main' || Object.hasOwn(entry.approval ?? {}, name))
      return false;
    if (member.forkReadonly !== true && !(discovery === 'steering' && member.forkReadonly === 'steering')) return false;
    if (catalog?.isActive?.(entry, name) === false) return false;
    if (entry.name !== 'files') return !entry.childTools?.length;
    return (
      (entry.source ?? catalog?.sourceOf?.(entry)) === '@agimon-ai/po-codemode' &&
      entry.childTools?.includes(name) === true &&
      parent.allows(name)
    );
  };
  const granted = (namespace: string, name: string) => {
    if (!discovery) return true;
    const entry = entries.get(namespace);
    return !!entry && catalog?.list().includes(entry) === true && declared(entry, name);
  };
  const candidates = discovery
    ? [...entries].flatMap(([key, entry]) => {
        const names = Object.keys(entry.access?.members ?? {}).filter(
          (name) =>
            (!requested || (Object.hasOwn(requested, key) && requested[key]?.includes(name))) && declared(entry, name),
        );
        return names.length ? [[key, names] as const] : [];
      })
    : Object.entries(requested ?? {});
  const allowedMembers = Object.freeze(
    Object.fromEntries(candidates.map(([key, names]) => [key, Object.freeze([...names])])),
  );
  const live = () =>
    !shared.disposed &&
    shared.toolSurfaceReady &&
    shared.headlessHost === host &&
    host.status.ready &&
    shared.bindChildTools === bind &&
    host.allowsEffect?.('read') !== false;
  const native = ['read', 'grep', 'find', 'ls'].filter(
    (name) => allowedMembers.files?.includes(name) && parent.allows(name),
  );
  const allows = (name: string) => live() && native.includes(name) && parent.allows(name) && granted('files', name);
  const carriers = ['discover', 'exec'];
  const bounded = () =>
    live() &&
    parent.codeMode?.bounded === true &&
    carriers.every((name) => host.ownsCodeTool(name) && parent.allows(name));
  const tools = bind(native, {
    forkReadonly: true,
    allowedMembers,
    restrictedTools: native,
    childCwd: shared.options.cwd,
    childEnvironment: shared.options.environment,
    childAllows: allows,
    childAllowsEffect: (effect) => effect === 'read' && live(),
    childAllowsMember: (full) => {
      const [namespace, member, ...extra] = full.split('.');
      return (
        bounded() &&
        !!namespace &&
        !!member &&
        !extra.length &&
        Object.hasOwn(allowedMembers, namespace) &&
        allowedMembers[namespace]?.includes(member) === true &&
        granted(namespace, member)
      );
    },
  });
  const admitted = (tool: BorrowedHarnessTool) =>
    carriers.includes(tool.name) ? bounded() : tool.effect === 'read' && allows(tool.name);
  return tools.filter(admitted).map((tool): BorrowedHarnessTool =>
    projectTool(tool, {
      async execute(...args) {
        if (!admitted(tool)) throw new Error('Fork tool authority revoked.');
        return tool.execute(...args);
      },
    }),
  );
}
