import type { FormFieldFacts } from '@agimon-ai/po-browse-tool';
import type { PoOperationEvidence } from '@agimon-ai/po-core/operationHook';

/** The parts of `browser_inspect_element` used by input operation hooks. */
export interface InspectedField {
  tagName: string;
  role: string;
  accessibleName?: string;
  enabled?: boolean;
  placeholder: string | null;
  value: string | null;
  rect: { x: number; y: number; width: number; height: number } | null;
  field: FormFieldFacts;
}

/** Field facts available to input operation hooks. */
export interface FormField {
  kind: 'text' | 'textarea' | 'richtext';
  inputType?: string;
  role?: string;
  label?: string;
  name?: string;
  placeholder?: string;
}

/** One fill or type, with the browser operations its hooks can use. */
export interface FormInput {
  action: 'fill' | 'type';
  /** As the agent wrote it: `{{ secrets.X }}` references stay literal. */
  value: string;
  pageUrl: string | undefined;
  pageId?: string;
  /** Bounded hint memory owned by this session, shared across input operations and runs. */
  fieldHints?: Map<string, string>;
  signal: AbortSignal;
  /** The target field now, or undefined when it cannot be inspected (no match, or locked after a secret). */
  inspect(): Promise<InspectedField | undefined>;
  /** A cropped screenshot of the field. Rejects with the reason when none can be taken. */
  screenshot(field: InspectedField): Promise<{ data: string; mimeType: string }>;
  /** The page's visible area around the field, such as the post a comment replies to. Rejects with the reason. */
  pageScreenshot(): Promise<{ data: string; mimeType: string }>;
  /** Screenshots saved for the approval card. */
  evidence(): Promise<PoOperationEvidence>;
}
