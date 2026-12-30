/**
 * Reads what the Artifacts section shows from the names po-browse gives files
 * in `screenshots/` (see `captureInput` and `captureReviewContext` in
 * services/browserNamespace).
 */

export type ScreenshotFile =
  | { kind: 'review'; review: string; caption: string }
  | { kind: 'recording' }
  | { kind: 'screenshot'; label: string };

const REVIEW_PATTERN = /^form-review-([0-9a-f-]{36})-(visible-area|full-page)\.jpeg$/u;
const UNNAMED_PATTERN = /^screenshot-[0-9a-f-]{36}$/u;
/** Snapshots the person saves from a tab: `snapshot-<stamp>-<host>` (services/snapshotFiles). */
const SNAPSHOT_PATTERN = /^snapshot-\d{8}-\d{6}-\d{3}-(.+)$/u;

/** `checkout-page` reads `Checkout page`. */
export function humanizeSlug(slug: string): string {
  const words = slug.replace(/[-_]+/gu, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : slug;
}

// ponytail: names carry no page host, so screenshots cannot group by site; record the host at capture to group by it.
export function screenshotFile(
  name: string,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): ScreenshotFile {
  const review = REVIEW_PATTERN.exec(name);
  if (review)
    return {
      kind: 'review',
      review: review[1]!,
      caption:
        review[2] === 'full-page' ? t('browse.ui.fullPage', 'Full page') : t('browse.ui.visibleArea', 'Visible area'),
    };
  if (name.endsWith('.webm')) return { kind: 'recording' };
  const stem = name.replace(/\.(png|jpe?g)$/u, '');
  const snapshot = SNAPSHOT_PATTERN.exec(stem);
  if (snapshot) return { kind: 'screenshot', label: `${t('browse.ui.snapshot', 'Snapshot')} · ${snapshot[1]!}` };
  return {
    kind: 'screenshot',
    label: UNNAMED_PATTERN.test(stem) ? t('browse.ui.screenshot', 'Screenshot') : humanizeSlug(stem),
  };
}
