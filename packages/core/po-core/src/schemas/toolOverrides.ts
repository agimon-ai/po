import { defineServiceContract } from './serverScope';

/** Runtime-scoped ownership registry for Pi tool replacements. */
export const PO_TOOL_OVERRIDES_SERVICE = 'po/tool-overrides';

export interface PoToolOverrideClaim {
  readonly source: string;
  /** One atomic set. The claim is denied when any requested tool is already owned. */
  readonly tools: readonly string[];
}

export interface PoToolOverrideRegistration {
  readonly granted: boolean;
  readonly tools: readonly string[];
  /** Releases a granted claim. Repeated disposal is a no-op. */
  dispose(): void;
}

export interface PoToolOverridesService {
  readonly generation: string;
  claim(claim: PoToolOverrideClaim): PoToolOverrideRegistration;
  owner(tool: string): string | undefined;
}

export const PO_TOOL_OVERRIDES_CONTRACT = defineServiceContract<PoToolOverridesService>()(PO_TOOL_OVERRIDES_SERVICE, {
  scope: 'session',
  description: 'Override how individual tools behave for a session.',
});
