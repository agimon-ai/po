import { fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
export const calendarStyles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { width: 402, height: 852, backgroundColor: theme.colors.rail },
  scroll: { flex: 1, backgroundColor: theme.colors.rail },
  content: { gap: theme.spacing(4), padding: theme.spacing(4) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    flexWrap: 'wrap',
  },
  stack: { gap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  strong: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  card: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  ask: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
    borderRadius: theme.borderRadius.md,
  },
  rose: { color: theme.colors.magenta },
  red: { color: theme.colors.red },
  days: { flexDirection: 'row', justifyContent: 'space-between', gap: theme.spacing(1) },
  day: { flex: 1, minWidth: 44, minHeight: 44 },
  time: { width: theme.spacing(10) },
  grow: { flex: 1, minWidth: 0 },
  footer: {
    padding: theme.spacing(4),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
}));
