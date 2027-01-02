import { useT } from '@agimon-ai/po-core/native';
import { AgentAvatar, Badge, CountBadge, fontOf } from '@agimon-ai/po-native-components';
import type { OrgPositionResult } from '@agimon-ai/po-web-dashboard/core';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type OrgTreeHost, type OrgTreeRow, progressRequests, seatName } from './orgTreeModel';

/** Presentational indented hierarchy with connector rails, driven by orgTreeRows(orgChartGraph()). */
export function OrgChartTree({
  host,
  selectedId,
  highlighted,
  dimmed = false,
  onSelect,
}: {
  host: OrgTreeHost;
  selectedId?: string;
  /** The selected row's reporting path to Home. */
  highlighted?: ReadonlySet<string>;
  /** Last confirmed graph while the host is offline. */
  dimmed?: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  return (
    <View style={[styles.tree, dimmed && styles.dimmed]}>
      {host.rows.map((row) => (
        <TreeRow
          key={row.id}
          row={row}
          selected={row.id === selectedId}
          onPath={highlighted?.has(row.id) === true}
          onSelect={onSelect}
        />
      ))}
      {host.lane.length > 0 && (
        <View style={styles.lane}>
          <Text accessibilityRole="header" style={styles.laneLabel}>
            {host.explicit
              ? t('native.orgChart.unplaced', 'Not on the chart')
              : t('native.orgChart.independentLane', 'Independent & Sandboxed')}
          </Text>
          {host.lane.map((row) => (
            <TreeRow key={row.id} row={row} selected={row.id === selectedId} onPath={false} onSelect={onSelect} />
          ))}
        </View>
      )}
    </View>
  );
}

function Rails({ row, onPath }: { row: OrgTreeRow; onPath: boolean }) {
  if (row.depth === 0) return null;
  return (
    <View style={styles.rails}>
      {row.rails.map((running, index) => (
        <View key={index} style={styles.gutter}>
          {running ? <View style={styles.vertical} /> : null}
        </View>
      ))}
      <View style={styles.gutter}>
        <View style={[styles.vertical, row.last && styles.verticalHalf, onPath && styles.pathLine]} />
        <View
          style={[
            styles.elbow,
            (row.edge?.kind === 'suspended' || row.person?.paused) && styles.paused,
            onPath && styles.pathLine,
          ]}
        />
      </View>
    </View>
  );
}

export function resultText(result: OrgPositionResult | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (!result) return undefined;
  const { health, objective, more } = result;
  const healths = {
    blocked: t('native.orgChart.healthBlocked', 'Blocked'),
    falling: t('native.orgChart.healthFalling', 'Falling'),
    unknown: t('native.orgChart.healthUnknown', 'Needs a number'),
    steady: t('native.orgChart.healthSteady', 'On track'),
  };
  if (!objective) return healths[health];
  const { measure, unit, target, value } = objective;
  return [
    healths[health],
    value === undefined
      ? t('native.orgChart.numberUnknown', '{measure}: no proven number, target {target} {unit}', {
          measure,
          target,
          unit,
        })
      : t('native.orgChart.number', '{measure}: {value} of {target} {unit}', { measure, value, target, unit }),
    more === undefined ? undefined : t('native.orgChart.moreObjectives', '+{count} more', { count: more }),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function progressCoverage(coverage: 'partial' | 'unavailable', t: ReturnType<typeof useT>) {
  return coverage === 'partial'
    ? t('native.orgChart.partial', 'Partial progress data')
    : t('native.orgChart.unavailable', 'Progress unavailable');
}

function TreeRow({
  row,
  selected,
  onPath,
  onSelect,
}: {
  row: OrgTreeRow;
  selected: boolean;
  onPath: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  if (row.kind === 'overflow')
    return (
      <View style={styles.row}>
        <Rails row={row} onPath={false} />
        <Text style={styles.meta}>
          {t('native.orgChart.moreMembers', '+{count} more', { count: row.overflow ?? 0 })}
        </Text>
      </View>
    );
  const seat = seatName(row.seat);
  const member = row.kind === 'member';
  const dormant = member ? row.dormant === true : row.seat?.status === 'dormant';
  const held = seat !== undefined || member;
  const title = row.person
    ? row.person.filled
      ? ((member ? row.name : seat) ?? row.role ?? row.name)
      : t('native.orgChart.vacantSeat', 'Vacant')
    : row.kind === 'home'
      ? t('native.orgChart.homeSeat', 'Home coordinator')
      : row.name;
  const who = row.person
    ? held || !row.person.filled
      ? (row.role ?? t('native.orgChart.memberAssistant', 'Assistant'))
      : t('native.orgChart.filled', 'Filled')
    : member
      ? (row.role ?? t('native.orgChart.memberAssistant', 'Assistant'))
      : seat === undefined
        ? t('native.orgChart.unassigned', 'Unassigned')
        : [
            seat,
            row.role,
            row.teamSize === undefined
              ? undefined
              : t('native.orgChart.team', 'team of {count}', { count: row.teamSize }),
          ]
            .filter(Boolean)
            .join(' · ');
  const status = dormant ? t('native.orgChart.dormant', 'Dormant') : t('native.orgChart.live', 'Live');
  const edge =
    row.edge?.kind === 'suspended' || row.person?.paused
      ? t('native.orgChart.edgePaused', 'Paused')
      : row.edge?.kind === 'review'
        ? t('native.orgChart.edgeReview', 'Review needed')
        : undefined;
  const reviews = row.pendingReviewCount ?? 0;
  const result = resultText(row.result, t);
  const { progress } = row;
  const count = progressRequests(progress).filter((ref) => ref.kind !== 'blocker' || ref.canResolve).length;
  const attention =
    count === 1
      ? t('native.orgChart.needsYou', '{count} needs you', { count })
      : count
        ? t('native.orgChart.needYou', '{count} need you', { count })
        : undefined;
  const summary = progress
    ? progress.coverage === 'complete'
      ? t('native.orgChart.completedToday', '{completed} completed today · {waiting} waiting', {
          completed: progress.today.completedTasks,
          waiting: progress.outstanding.awaitingReturn,
        })
      : progressCoverage(progress.coverage, t)
    : undefined;
  return (
    <View style={styles.row}>
      <Rails row={row} onPath={onPath} />
      <Pressable
        // Nobody to open behind a vacant or hidden position.
        disabled={row.kind === 'position'}
        accessibilityRole={row.kind === 'position' ? 'text' : 'button'}
        accessibilityState={{ selected }}
        accessibilityLabel={[title, who, held ? status : undefined, summary, attention, result, edge]
          .filter(Boolean)
          .join(', ')}
        onPress={() => onSelect(row.id)}
        style={({ pressed }) => [
          styles.card,
          member && !row.person && styles.memberCard,
          row.person?.filled === false && styles.vacantCard,
          onPath && styles.pathCard,
          selected && styles.selectedCard,
          progress && styles.progressCard,
          pressed && styles.pressed,
        ]}
      >
        <AgentAvatar
          name={row.person ? title : member ? row.name : (seat ?? row.name)}
          size={member && !row.person ? 'md' : 'lg'}
          assistant={!row.person && (member || seat !== undefined)}
          coordinator={!row.person && !member && seat !== undefined}
          dormant={(member || seat !== undefined) && dormant}
        />
        <View style={styles.text}>
          <View style={styles.progressLabel}>
            <Text numberOfLines={1} style={styles.title}>
              {title}
            </Text>
            {attention && <Badge tone="magenta">{attention}</Badge>}
          </View>
          <Text numberOfLines={summary ? undefined : 1} style={styles.meta}>
            {[who, held && (!progress || dormant) && status, summary].filter(Boolean).join(' · ')}
          </Text>
          {result ? (
            <Text numberOfLines={1} style={styles.meta}>
              {result}
            </Text>
          ) : null}
          {row.vacancies ? (
            <Text numberOfLines={1} style={styles.meta}>
              {t('native.orgChart.vacant', 'Vacant: {titles}', { titles: row.vacancies.join(', ') })}
            </Text>
          ) : null}
          {row.decisionBoundaryPreview ? (
            <Text numberOfLines={1} style={styles.meta}>
              {row.decisionBoundaryPreview}
            </Text>
          ) : null}
        </View>
        <View style={styles.badges}>
          {edge ? (
            <Badge size="xs" tone={row.edge?.kind === 'review' ? 'magenta' : 'yellow'}>
              {edge}
            </Badge>
          ) : null}
          {row.delegationNominee ? (
            <Badge size="xs" tone="blue">
              {t('native.orgChart.delegationShort', 'Delegation')}
            </Badge>
          ) : null}
          {row.lane ? (
            <Badge size="xs" tone="neutral">
              {row.lane === 'sandboxed'
                ? t('native.orgChart.laneSandboxed', 'Sandboxed')
                : row.lane === 'cycle'
                  ? t('native.orgChart.laneCycle', 'Loop')
                  : t('native.orgChart.laneUnavailable', 'Unavailable')}
            </Badge>
          ) : null}
          {reviews > 0 ? <CountBadge count={reviews} /> : null}
        </View>
      </Pressable>
    </View>
  );
}

const GUTTER = 20;

const styles = StyleSheet.create((theme) => ({
  tree: { gap: theme.spacing(1) },
  dimmed: { opacity: 0.6 },
  lane: {
    marginTop: theme.spacing(3),
    paddingTop: theme.spacing(3),
    gap: theme.spacing(1),
    borderTopWidth: 1,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
  },
  laneLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.semibold,
    textTransform: 'uppercase',
  },
  row: { flexDirection: 'row', alignItems: 'stretch', minHeight: 44 },
  rails: { flexDirection: 'row' },
  gutter: { width: GUTTER, position: 'relative' },
  vertical: {
    position: 'absolute',
    left: GUTTER / 2 - 1,
    top: -theme.spacing(1),
    bottom: 0,
    width: 2,
    backgroundColor: theme.colors.border,
  },
  verticalHalf: { bottom: '50%' },
  elbow: {
    position: 'absolute',
    left: GUTTER / 2 - 1,
    right: 0,
    top: '50%',
    height: 2,
    backgroundColor: theme.colors.border,
  },
  paused: { backgroundColor: theme.colors.yellow },
  pathLine: { backgroundColor: theme.colors['edge-green'] },
  card: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minHeight: 44,
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  memberCard: { paddingVertical: theme.spacing(1) },
  vacantCard: { borderStyle: 'dashed', backgroundColor: 'transparent' },
  pathCard: { borderColor: theme.colors['edge-green'] },
  progressLabel: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
  progressCard: {
    backgroundColor: theme.colors['tint-teal'],
    padding: theme.spacing(3),
    borderRadius: theme.spacing(3),
  },
  selectedCard: { borderWidth: 2, borderColor: theme.colors.selected, backgroundColor: theme.colors['tint-green'] },
  pressed: { opacity: 0.8 },
  text: { flex: 1, minWidth: 0 },
  badges: { flexShrink: 0, alignItems: 'flex-end', gap: theme.spacing(1) },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
}));
