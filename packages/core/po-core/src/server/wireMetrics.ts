/**
 * Full-denominator in-process wire & logical publish histograms.
 * Keeps two strictly separate series:
 *   1. Logical per-session publishes (snapshot, presentation, live).
 *   2. Aggregate encoded carrier sends (opaque bytes; po-transport batches multiple holds per send).
 */

const RESERVOIR_SIZE = 2048;

interface SeriesAccumulator {
  count: number;
  sum: number;
  max: number;
  samples: number[];
  cursor: number;
}

function createSeries(): SeriesAccumulator {
  return { count: 0, sum: 0, max: 0, samples: [], cursor: 0 };
}

function recordValue(series: SeriesAccumulator, value: number): void {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  series.count += 1;
  series.sum += safe;
  if (safe > series.max) series.max = safe;
  if (series.samples.length < RESERVOIR_SIZE) {
    series.samples.push(safe);
  } else {
    series.samples[series.cursor] = safe;
    series.cursor = (series.cursor + 1) % RESERVOIR_SIZE;
  }
}

export interface SeriesSummary {
  count: number;
  sum: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
}

function summarize(series: SeriesAccumulator): SeriesSummary {
  if (series.count === 0 || series.samples.length === 0) {
    return { count: 0, sum: 0, max: 0, p50: 0, p95: 0, p99: 0 };
  }
  const sorted = [...series.samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] ?? 0;
  return {
    count: series.count,
    sum: series.sum,
    max: series.max,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
  };
}

function resetSeries(series: SeriesAccumulator): void {
  series.count = 0;
  series.sum = 0;
  series.max = 0;
  series.samples.length = 0;
  series.cursor = 0;
}

const logicalTotalBytes = createSeries();
const logicalSnapshotBytes = createSeries();
const logicalPresentationBytes = createSeries();
const logicalLiveBytes = createSeries();
const logicalPublishDurationMs = createSeries();

const carrierFrameBytes = createSeries();
const carrierSendDurationMs = createSeries();

/** Record one logical per-session publish (present / updateLive). */
export function recordLogicalSessionPublish(sample: {
  snapshotBytes: number;
  presentationBytes: number;
  liveBytes: number;
  durationMs: number;
}): void {
  recordValue(logicalSnapshotBytes, sample.snapshotBytes);
  recordValue(logicalPresentationBytes, sample.presentationBytes);
  recordValue(logicalLiveBytes, sample.liveBytes);
  recordValue(logicalTotalBytes, sample.snapshotBytes + sample.presentationBytes + sample.liveBytes);
  recordValue(logicalPublishDurationMs, sample.durationMs);
}

/** Record one actual encoded carrier frame send (opaque bytes; may batch multiple holds). */
export function recordCarrierFrameSend(frameBytes: number, durationMs: number): void {
  recordValue(carrierFrameBytes, frameBytes);
  recordValue(carrierSendDurationMs, durationMs);
}

export interface WireMetricsSnapshot {
  logical: {
    totalBytes: SeriesSummary;
    snapshotBytes: SeriesSummary;
    presentationBytes: SeriesSummary;
    liveBytes: SeriesSummary;
    publishDurationMs: SeriesSummary;
  };
  carrier: {
    frameBytes: SeriesSummary;
    sendDurationMs: SeriesSummary;
  };
}

export function snapshotWireMetrics(reset = false): WireMetricsSnapshot {
  const result: WireMetricsSnapshot = {
    logical: {
      totalBytes: summarize(logicalTotalBytes),
      snapshotBytes: summarize(logicalSnapshotBytes),
      presentationBytes: summarize(logicalPresentationBytes),
      liveBytes: summarize(logicalLiveBytes),
      publishDurationMs: summarize(logicalPublishDurationMs),
    },
    carrier: {
      frameBytes: summarize(carrierFrameBytes),
      sendDurationMs: summarize(carrierSendDurationMs),
    },
  };
  if (reset) resetWireMetrics();
  return result;
}

export function resetWireMetrics(): void {
  resetSeries(logicalTotalBytes);
  resetSeries(logicalSnapshotBytes);
  resetSeries(logicalPresentationBytes);
  resetSeries(logicalLiveBytes);
  resetSeries(logicalPublishDurationMs);
  resetSeries(carrierFrameBytes);
  resetSeries(carrierSendDurationMs);
}

/** Compact allowlisted numeric telemetry attributes for periodic resource snapshots. */
export function wireMetricAttributes(reset = true): Record<string, number> {
  const s = snapshotWireMetrics(reset);
  return {
    logical_publish_count: s.logical.totalBytes.count,
    logical_publish_p99_bytes: Math.round(s.logical.totalBytes.p99),
    logical_publish_max_bytes: Math.round(s.logical.totalBytes.max),
    logical_presentation_max_bytes: Math.round(s.logical.presentationBytes.max),
    logical_live_max_bytes: Math.round(s.logical.liveBytes.max),
    logical_snapshot_max_bytes: Math.round(s.logical.snapshotBytes.max),
    logical_publish_p99_duration_ms: Math.round(s.logical.publishDurationMs.p99 * 100) / 100,
    carrier_frame_count: s.carrier.frameBytes.count,
    carrier_frame_p99_bytes: Math.round(s.carrier.frameBytes.p99),
    carrier_frame_max_bytes: Math.round(s.carrier.frameBytes.max),
    carrier_send_p99_duration_ms: Math.round(s.carrier.sendDurationMs.p99 * 100) / 100,
  };
}
