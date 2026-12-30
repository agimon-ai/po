import { UnknownChildPluginError } from '../../../dataTypes/childAgentSpecErrors';
import type { PoChildSessionPluginSelection, PoChildSessionRequest } from '../types/childSession';
export interface PoChildAgentSpecInput {
  readonly preset?: string;
  readonly mode?: string;
  readonly plugins?: PoChildSessionPluginSelection;
  readonly profile?: string;
}

export interface PoChildResolvedAgentSpec {
  /** Tool names allowed by the resolved preset/mode/plugins; undefined leaves the parent's set unchanged. */
  readonly allowedTools?: readonly string[];
  /** Tool names excluded by the resolved preset/mode/plugins. */
  readonly excludeTools?: readonly string[];
  /** System prompt contributed by the resolved preset/mode/profile. */
  readonly systemPrompt?: string;
  /** Default model when the request does not set one. */
  readonly model?: string;
  /** Default thinking level when the request does not set one. */
  readonly thinking?: string;
}

export type PoChildAgentSpecResolver = (
  spec: PoChildAgentSpecInput,
) => PoChildResolvedAgentSpec | Promise<PoChildResolvedAgentSpec>;

/** Matches either a full scoped package name (`@agimon-ai/po-browse`) or its short name (`po-browse`). */
export function matchesPackageName(packageName: string, selector: string): boolean {
  if (packageName === selector) return true;
  const slash = packageName.lastIndexOf('/');
  return slash >= 0 && packageName.slice(slash + 1) === selector;
}

export function hasAgentSpec(request: Pick<PoChildSessionRequest, 'preset' | 'mode' | 'plugins' | 'profile'>): boolean {
  return (
    request.preset !== undefined ||
    request.mode !== undefined ||
    request.profile !== undefined ||
    (request.plugins?.add?.length ?? 0) > 0 ||
    (request.plugins?.remove?.length ?? 0) > 0
  );
}

/**
 * Resolves preset, mode, plugins and profile into request fields.
 * The existing capability ceiling narrows the result; a spec never widens its parent.
 */
export async function resolveChildAgentSpec(
  request: PoChildSessionRequest,
  resolver?: PoChildAgentSpecResolver,
): Promise<PoChildSessionRequest> {
  if (!hasAgentSpec(request)) return request;
  if (!resolver) {
    const unknown = request.plugins?.add?.[0];
    if (unknown !== undefined) throw new UnknownChildPluginError({ plugin: unknown, installed: [] });
    return request;
  }
  const spec: PoChildAgentSpecInput = {
    ...(request.preset === undefined ? {} : { preset: request.preset }),
    ...(request.mode === undefined ? {} : { mode: request.mode }),
    ...(request.plugins === undefined ? {} : { plugins: request.plugins }),
    ...(request.profile === undefined ? {} : { profile: request.profile }),
  };
  const resolved = await resolver(spec);
  const excludeTools =
    resolved.excludeTools && resolved.excludeTools.length > 0
      ? [...new Set([...(request.excludeTools ?? []), ...resolved.excludeTools])]
      : request.excludeTools;
  const existingAllowed = request.capabilityCeiling?.allowedTools;
  let allowedTools: readonly string[] | undefined = existingAllowed;
  if (resolved.allowedTools !== undefined) {
    const resolvedSet = new Set(resolved.allowedTools);
    allowedTools =
      existingAllowed === undefined ? [...resolvedSet] : existingAllowed.filter((name) => resolvedSet.has(name));
  }
  const capabilityCeiling =
    allowedTools === undefined
      ? request.capabilityCeiling
      : {
          ...request.capabilityCeiling,
          allowedTools,
        };
  const systemPrompt =
    resolved.systemPrompt && request.systemPrompt
      ? `${resolved.systemPrompt}\n\n${request.systemPrompt}`
      : (request.systemPrompt ?? resolved.systemPrompt);
  const model = request.model ?? resolved.model;
  const thinking = request.thinking ?? resolved.thinking;
  return {
    ...request,
    ...(excludeTools === undefined ? {} : { excludeTools }),
    ...(capabilityCeiling === undefined ? {} : { capabilityCeiling }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
  };
}
