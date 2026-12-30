import type { HelperElement, HelperFrame } from '../simHelper/type';

/** An element as scripts see it: the helper's element plus a ref that survives re-observation. */
export interface IosElement extends Omit<HelperElement, 'path'> {
  /** `<path>#<4 hex>`: where it was, and a fingerprint of role, label and id to tell it is still the same. */
  readonly ref: string;
}

export interface IosSnapshot {
  /** Changes whenever the visible elements or their frames change; `settle` compares it. */
  readonly snapshotId: string;
  readonly screen: { readonly width: number; readonly height: number };
  readonly elements: readonly IosElement[];
  readonly truncated: boolean;
}

export interface ElementQuery {
  /** Case-insensitive substring of the label, matched literally. */
  readonly label?: string;
  /** Exact role, case-insensitive, such as `Button`. */
  readonly role?: string;
  /** Exact accessibility identifier. */
  readonly id?: string;
}

export type ElementTarget =
  | { readonly ref: string }
  | (ElementQuery & { readonly nth?: number })
  | { readonly x: number; readonly y: number };

export type { HelperFrame };
