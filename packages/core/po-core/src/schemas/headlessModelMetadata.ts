/** Credential-free catalog metadata. Packages cannot obtain auth, headers, or a mutable registry. */
export interface PoHeadlessModelMetadata {
  readonly provider: string;
  readonly id: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly name?: string;
  readonly compat?: Readonly<Record<string, boolean | string>>;
  readonly maxTokens?: number;
  /** Input kinds the model accepts. Absent when the host does not report them. */
  readonly input?: readonly ('text' | 'image')[];
}
