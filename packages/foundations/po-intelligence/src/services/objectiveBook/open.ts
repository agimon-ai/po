import {
  PO_OBJECTIVE_LINK_CONTRACT,
  PO_MEASUREMENT_SOURCE_CONTRACT,
  PO_POSITION_BLOCKERS_CONTRACT,
  PO_POSITION_RESULTS_CONTRACT,
  PO_POSITIONS_CONTRACT,
  type PoPositionAlert,
  type PoPositionBlockersService,
  type PoPositionsService,
} from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { usePoDb } from '@agimon-ai/po-db';

import { createObjectiveBook } from '.';
import { objectiveSource, objectiveSources } from '../operationalSources';
import { createAlertDuty, type ObjectiveAlert } from './alertDuty';
import { createBlockerClosing } from './blockerClosing';
import { createCheckDuty } from './checkDuty';
import { createDecisionDuty } from './decisionDuty';
import { followCorrections, HOLDER_WAKE_CONTRACT, type HolderWake } from './holderWake';
import { createMeasurementDuty, createMeasurementSources } from './measurementDuty';
import { createPositionResults } from './positionResults';
import { createReportDuty } from './reportDuty';
import { createReviewDuty } from './reviewDuty';
import { ownsObjective } from './reviews';
import type { ObjectiveBook, ObjectiveBookReader } from './type';

export const OBJECTIVE_BOOK_CONTRACT = defineServiceContract<ObjectiveBookReader>()('po/objective-book', {
  scope: 'host',
  description:
    'Read objectives of the organization, workspaces and positions, with their proven numbers. Cannot write.',
});

/** Package-internal. Approving, claiming and confirming never leave po-intelligence. */
export const OBJECTIVE_BOOK_ADMIN_CONTRACT = defineServiceContract<
  ObjectiveBook & { readonly alerts: { read(): Promise<readonly ObjectiveAlert[] | undefined> } }
>()('po-intelligence/objective-book-admin', {
  scope: 'host',
  description: 'Approved objective writes, used only inside po-intelligence.',
});

/** Publishes the book once its storage is ready. Without storage it stays absent, so readers report it unavailable. */
export function openObjectiveBook(scope: PoServerScopeService, onNotice: (message: string) => void): () => void {
  return usePoDb(scope, {
    // Results belong to positions, so deleting a session removes nothing here.
    onUnavailable: (message, error) =>
      onNotice('Objective book unavailable: ' + message + (error instanceof Error ? ' (' + error.name + ')' : '')),
    async onBind(connection) {
      // Followed, never resolved later: a timer set during a request keeps that request, and once it has ended
      // the host lets it resolve nothing.
      let chart: PoPositionsService | undefined;
      let blockers: PoPositionBlockersService | undefined;
      const stopChart = scope.follow(PO_POSITIONS_CONTRACT, (current) => {
        chart = current;
        return () => void (chart = undefined);
      });
      const stopBlockers = scope.follow(PO_POSITION_BLOCKERS_CONTRACT, (current) => {
        blockers = current;
        return () => void (blockers = undefined);
      });
      let wake: HolderWake | undefined;
      const stopWake = scope.follow(HOLDER_WAKE_CONTRACT, (current) => {
        wake = current;
        return () => void (wake = undefined);
      });
      const positions = () => chart;
      const openBlockers = () => blockers;
      const measuring = createMeasurementSources();
      const book = createObjectiveBook({
        connection,
        positions,
        sources: () => measuring.sources.values(),
      });
      const reader: ObjectiveBookReader = {
        read: (key) => book.read(key),
        list: (owner) => book.list(owner),
        status: (key) => book.status(key),
        onChanged: (listener) => book.onChanged(listener),
      };
      const alertListeners = new Set<(alert: PoPositionAlert) => void>();
      const alertDuty = createAlertDuty({
        book,
        positions,
        blockers: openBlockers,
        tell: ({ alertId, positionId, kind }) => {
          const stillValid = () => alertDuty.isCurrent(alertId);
          for (const listener of alertListeners) listener({ alertId, positionId, kind, stillValid });
        },
        onError: (error) =>
          onNotice('Objective alerts could not be checked: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const releaseAdmin = await scope.provide(OBJECTIVE_BOOK_ADMIN_CONTRACT, {
        ...book,
        alerts: { read: () => alertDuty.read() },
      });
      const stopAlerting = scope.follow(PO_POSITIONS_CONTRACT, (chart) => alertDuty.follow(chart));
      const stopAlerted = scope.follow(PO_POSITION_BLOCKERS_CONTRACT, (blockers) => alertDuty.follow(blockers));
      objectiveSources.set(reader, objectiveSource(scope, reader, connection));
      const releaseLinks = await scope.provide(PO_OBJECTIVE_LINK_CONTRACT, {
        async verify(origin, objective) {
          const { workspaceId, sessionId, authorityPartition, seat } = origin;
          if (
            !seat ||
            authorityPartition !== objective.authorityPartition ||
            authorityPartition !== JSON.stringify([workspaceId, sessionId])
          )
            return false;
          function authorized() {
            const check = chart?.verifyCaller({ sessionId, main: true });
            if (!chart || !check?.ok) return false;
            const { position } = check;
            return (
              position.workspaceId === workspaceId &&
              position.holderSessionId === sessionId &&
              position.tenureOpen &&
              position.id === seat?.positionId &&
              String(position.tenure) === seat.tenureId &&
              ownsObjective(chart, position, objective)
            );
          }
          if (!authorized()) return false;
          const { ownerType, ownerId, objectiveId } = objective;
          const current = await book.read({ ownerType, ownerId, objectiveId });
          return current?.revision === objective.revision && !current.retired && authorized();
        },
      });
      const releaseReader = await scope.provide(OBJECTIVE_BOOK_CONTRACT, reader);
      const releaseSources = await scope.provide(PO_MEASUREMENT_SOURCE_CONTRACT, measuring.service);
      const measurementDuty = createMeasurementDuty({
        book,
        sources: measuring.sources,
        // A source's own message may hold business data. Only the kind of failure is shown.
        onError: (error) =>
          onNotice('A shared number could not be read: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const stopCorrecting = followCorrections({
        corrections: book.corrections,
        positions,
        wake: () => wake,
        onError: (error) =>
          onNotice(
            'An assistant could not be woken for a correction: ' + (error instanceof Error ? error.name : 'Error'),
          ),
      });
      const stopSources = measuring.onChanged(measurementDuty.request);
      const duty = createDecisionDuty({
        book,
        onError: (error) =>
          onNotice('Objective decisions could not be checked: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const checkDuty = createCheckDuty({
        book,
        onError: (error) =>
          onNotice('Objectives could not be checked: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const reportDuty = createReportDuty({
        book,
        positions,
        blockers: openBlockers,
        onError: (error) =>
          onNotice('Objective reports could not be saved: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const reviewDuty = createReviewDuty({
        book,
        positions,
        onError: (error) =>
          onNotice('Daily reviews could not be closed: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const chartResults = createPositionResults({
        book,
        positions,
        blockers: openBlockers,
        onError: (error) =>
          onNotice('Org chart numbers could not be read: ' + (error instanceof Error ? error.name : 'Error')),
      });
      const releaseResults = await scope.provide(PO_POSITION_RESULTS_CONTRACT, {
        ...chartResults.service,
        onAlert(listener) {
          alertListeners.add(listener);
          return () => void alertListeners.delete(listener);
        },
      });
      const stopCharting = scope.follow(PO_POSITIONS_CONTRACT, (chart) => chartResults.follow(chart));
      const stopCharted = scope.follow(PO_POSITION_BLOCKERS_CONTRACT, (blockers) => chartResults.follow(blockers));
      const stopReviewing = scope.follow(PO_POSITIONS_CONTRACT, (chart) => reviewDuty.follow(chart));
      const stopReporting = scope.follow(PO_POSITIONS_CONTRACT, (chart) => reportDuty.follow(chart));
      const stopClosing = scope.follow(PO_POSITION_BLOCKERS_CONTRACT, (blockers) => {
        const closing = createBlockerClosing({
          book,
          blockers,
          onError: (error) =>
            onNotice(
              'Blockers of retired objectives could not be ended: ' + (error instanceof Error ? error.name : 'Error'),
            ),
        });
        return () => closing.dispose();
      });
      const stopFollowing = scope.follow(PO_POSITIONS_CONTRACT, (chart) => duty.follow(chart));
      const stopChecking = scope.follow(PO_POSITIONS_CONTRACT, (chart) => checkDuty.follow(chart));
      return async () => {
        stopCorrecting();
        stopAlerting();
        stopAlerted();
        alertDuty.dispose();
        stopFollowing();
        stopChecking();
        stopReporting();
        stopReviewing();
        stopCharting();
        stopCharted();
        chartResults.dispose();
        reviewDuty.dispose();
        stopClosing();
        reportDuty.dispose();
        duty.dispose();
        stopSources();
        measurementDuty.dispose();
        checkDuty.dispose();
        await duty.idle();
        await alertDuty.idle();
        await measurementDuty.idle();
        await checkDuty.idle();
        await reportDuty.idle();
        await reviewDuty.idle();
        await chartResults.idle();
        await releaseResults();
        await releaseSources();
        objectiveSources.delete(reader);
        await releaseLinks();
        await releaseReader();
        await releaseAdmin();
        stopChart();
        stopBlockers();
        stopWake();
      };
    },
  });
}
