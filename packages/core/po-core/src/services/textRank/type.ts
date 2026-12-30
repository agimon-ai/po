/** One item `rankText` can return: a namespace member, a script or a skill. */
export interface PoRankCandidate {
  /** Qualified id; a query equal to it ranks the candidate first. */
  readonly id: string;
  /** Words a term scores 3 for. */
  readonly name: string;
  /** Words a term scores 2 for, such as a member's doc comment. */
  readonly doc?: string;
  /** Words a term scores 1 for, such as the owning namespace's summary. */
  readonly summary?: string;
}
