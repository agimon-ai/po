import type { TSchema } from 'typebox';

import type { PoHeadlessTool, PoHeadlessToolResult, PoMcpSkillAccess } from '../../schemas/headless';
export interface PoMcpReExportLink {
  readonly outboundNodeId: string;
  readonly inboundNodeId: string;
}
import type { PoMcpUiResource } from '../../schemas/mcpFacet';

export interface SessionToolDescriptor {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: TSchema;
  readonly annotations?: PoHeadlessTool['annotations'];
  readonly outputSchema?: PoHeadlessTool['outputSchema'];
  readonly _meta?: PoHeadlessTool['_meta'];
}

export interface SessionSkillDescriptor {
  readonly name: string;
  readonly description: string;
  readonly uri: string;
}

export type SessionUiResourceDescriptor = Omit<PoMcpUiResource, 'read'>;

export interface SessionToolSurfaceSnapshot {
  readonly revision: number;
  readonly tools: readonly SessionToolDescriptor[];
  readonly skills: readonly SessionSkillDescriptor[];
  readonly uiResources?: readonly SessionUiResourceDescriptor[];
}

/** Host-only gap explanation for an active local capability without a remote MCP equivalent. */
export interface SessionMcpUnavailableCapability {
  readonly kind: 'tool' | 'skill' | 'namespace';
  readonly source: string;
  readonly name: string;
  readonly reason: string;
}

/** Host-only metadata from the same applied revision as the remote catalog. */
export interface SessionMcpCapabilitySnapshot {
  readonly revision: number;
  readonly capabilities: readonly {
    readonly kind: 'tool' | 'skill';
    readonly source: string;
    readonly name: string;
    readonly description: string;
    readonly active: boolean;
    readonly guides?: readonly string[];
  }[];
  readonly unavailable?: readonly SessionMcpUnavailableCapability[];
  readonly reExportLinks?: readonly PoMcpReExportLink[];
}

export interface SessionToolInvocation {
  readonly revision: number;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly signal?: AbortSignal;
  /** Grant-filtered remote skills for this invocation only. */
  readonly mcpSkills?: PoMcpSkillAccess;
  readonly authorize?: () => void | Promise<void>;
  readonly onUpdate?: (result: PoHeadlessToolResult) => void;
}

/** Live, session-owned boundary used by transports that expose the applied capability surface. */
export interface SessionToolSurface {
  readSurface(): SessionToolSurfaceSnapshot;
  invokeTool(invocation: SessionToolInvocation): Promise<PoHeadlessToolResult>;
  readSkill(revision: number, uri: string): string | Promise<string>;
  readUiResource?(revision: number, uri: string): string | Promise<string>;
}
