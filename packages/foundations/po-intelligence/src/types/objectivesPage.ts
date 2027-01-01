/** What the owner's screens read. It mirrors the objectives routes and holds no server code. */
export interface PagePosition {
  readonly id: string;
  readonly title: string;
  readonly workspaceId: string;
  /** The team it belongs to. Missing from a computer on an older version. */
  readonly workspaceName?: string;
  /** Who holds it now. The tenure tells their own work from an earlier holder's. */
  readonly holder?: { readonly name: string; readonly tenure: number };
}

/** The tenure is missing from a computer on an older version. */
export interface PageAuthor {
  readonly positionId: string;
  readonly tenure?: number;
}

export interface PageKey {
  readonly ownerType: 'organization' | 'workspace' | 'position';
  readonly ownerId: string;
  readonly objectiveId: string;
}

export interface PageDraft {
  readonly measure: string;
  readonly unit: string;
  readonly kind: 'count' | 'level';
  readonly startValue: number;
  readonly target: number;
  readonly doneCondition: string;
  readonly requiredEvidence: string;
  readonly numberSource: 'own' | 'children';
  readonly parent?: PageKey;
  readonly window?: { readonly period: 'daily' | 'weekly' | 'monthly'; readonly timeZone: string };
  readonly deadline?: string;
}

export type PageChange =
  | { readonly kind: 'create' | 'change'; readonly key: PageKey; readonly draft: PageDraft }
  | { readonly kind: 'retire'; readonly key: PageKey };

export type PageOwnerReason =
  | { readonly kind: 'withheld' | 'organization' | 'rules' | 'nobody' }
  | { readonly kind: 'unanswered'; readonly positionId: string }
  | {
      readonly kind: 'limit';
      readonly positionId: string;
      readonly direction: 'raise' | 'lower';
      readonly allowed: number;
      readonly asked: number;
    };

export interface PageDecision {
  readonly decisionId: string;
  readonly itemRevision: number;
  readonly digest: string;
  readonly change: PageChange;
  readonly before?: PageDraft;
  readonly reason: string;
  readonly evidence: readonly { readonly ref: string; readonly copy?: string; readonly withheld?: string }[];
  readonly author: PageAuthor;
  /** Missing from a computer on an older version. */
  readonly ownerReason?: PageOwnerReason;
  readonly askedAt: number;
  readonly state: 'waiting' | 'applied' | 'declined' | 'cancelled';
}

interface Named {
  readonly positions: readonly PagePosition[];
}

export interface DecisionList extends Named {
  readonly decisions: readonly PageDecision[];
}

export interface DecisionReply extends Named {
  readonly decision: PageDecision;
}

export interface PageSummary extends PageAuthor {
  readonly viewId: string;
  readonly title: string;
  readonly createdAt: number;
}

export interface PageList extends Named {
  readonly views: readonly PageSummary[];
}

/** What the owner said is wrong with a page. It stays open until the position's assistant answers. */
export interface PageCorrection {
  readonly correctionId: string;
  readonly version: number;
  readonly text: string;
  readonly writtenAt: number;
  readonly answer?: { readonly text: string; readonly at: number; readonly tenure: number };
}

/** `document` is untrusted HTML. Only a locked frame may draw it. */
export interface PageDocument extends PageSummary, Named {
  readonly document: string;
  /** Missing from a computer on an older version, which takes no corrections. */
  readonly version?: number;
  readonly corrections?: readonly PageCorrection[];
}

/** Something the owner's rules say they want to hear about at once. It is gone once it is no longer true. */
export interface PageAlert {
  readonly alertId: string;
  readonly positionId: string;
  readonly kind: 'missed' | 'falling' | 'blocked';
  readonly since: number;
  /** What a blocked position waits for, in the words of its assistant. */
  readonly action?: string;
  /** What the block holds up, and what would end it. Missing when the assistant did not say. */
  readonly impact?: string;
  readonly decision?: string;
  /** The session that raised the block. Missing when its source does not record one. */
  readonly sessionId?: string;
  readonly number?: PageNumber;
}

export interface PageNumber {
  readonly measure: string;
  readonly unit: string;
  readonly target: number;
  /** Missing while nothing is proven. Never shown as zero. */
  readonly value?: number;
}

export interface PageReportSummary {
  readonly positionId: string;
  readonly start: number;
  readonly end: number;
  readonly timeZone: string;
}

export interface PageReportRow {
  readonly positionId: string;
  readonly title: string;
  readonly health: 'blocked' | 'falling' | 'unknown' | 'steady';
  readonly numbers: readonly PageNumber[];
}

export interface OverviewReply extends Named {
  readonly alerts: readonly PageAlert[];
  readonly reports: readonly PageReportSummary[];
}

export interface ReportReply extends Named {
  readonly report: PageReportSummary;
  readonly rows: readonly PageReportRow[];
}

/** Everything the owner's Objectives list shows. Alerts and reports are missing from an older version. */
export interface ObjectivesList extends Named {
  readonly decisions: readonly PageDecision[];
  readonly views: readonly PageSummary[];
  readonly alerts?: readonly PageAlert[];
  readonly reports?: readonly PageReportSummary[];
}
