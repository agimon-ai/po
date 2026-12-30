import type { PoCodemodeMember } from '@agimon-ai/po-core/codemode';

export type { PoCodemodeMember };

export interface DeclarationSource {
  readonly name: string;
  readonly declarations: string;
}

export interface DeclarationBlock {
  readonly name: string;
  readonly scope: string;
  readonly kind: string;
  readonly start: number;
  readonly docStart: number;
  readonly body: number;
  readonly end: number;
}

export type MemberRanges = Map<string, [number, number][]>;
