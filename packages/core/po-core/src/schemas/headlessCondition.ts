// Import-free leaf so code-mode contracts can name conditions without widening their declaration imports.
/** Conditions narrow an eligible owner's contributions; they can never restore a disabled owner. */
export interface PoHeadlessCondition {
  state?: Readonly<Record<string, string>>;
  attribution?: { kind: 'mode' | 'domain' | 'shared'; name: string; label?: string };
  domain?: string;
  /** Any selected domain must match. Absent is unrestricted; empty never matches. */
  domains?: readonly string[];
  /** Every named package must be active in the session, so an optional package's skills appear only with it. */
  packages?: readonly string[];
}
