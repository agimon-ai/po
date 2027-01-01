import { FILE_FAILURES } from './fileFailures';

/** Host-owned failure codes allowed in code-mode member telemetry. */
export const PO_CODEMODE_CORE_ERROR_CODES: readonly string[] = [
  'gate/cancelled',
  'gate/subagent_refused',
  'gate/background_refused',
  'gate/service_unavailable',
  'gate/invalid_policy',
  'gate/input_too_large',
  'gate/submit_failed',
  'gate/inactive_namespace',
  'approval/conflict',
  'operation/invalid-args',
  'operation/approved-args-changed',
  'operation/inexact-approval',
  'operation/reviewed-args-changed',
  'operation/live-verification-failed',
  'operation/grant-unavailable',
  'hook/blocked',
  ...FILE_FAILURES.map(({ code }) => code),
  'member/permission_denied',
  'member/internal_error',
  'member/invalid_args',
  'member/not_found',
  'member/capability_unavailable',
  'operation/scoped-wait',
];

/** Names the code-mode host itself injects; a namespace may not take them. */
export const PO_CODEMODE_RESERVED_NAMES: readonly string[] = [
  'console',
  'image',
  'sleep',
  '__po_g',
  '__po_import',
  'globalThis',
];
