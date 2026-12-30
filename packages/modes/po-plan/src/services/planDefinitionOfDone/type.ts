/** The Definition of Done a saved plan hands to po-goal. */
export interface PlanDefinitionOfDone {
  criteria: string[];
  warnings: string[];
  truncated: boolean;
  /** Distinct criteria found before the 12-item cap. */
  totalFound: number;
}

/** Criteria read from the plan before the 12-item cap. */
export interface Collected {
  found: string[];
  clamped: number;
  warning?: string;
}
