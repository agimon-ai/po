import { t, useT } from '@agimon-ai/po-core/native';
import {
  ArrowUpRightIcon,
  BoxIcon,
  Button,
  EditIcon,
  EraserIcon,
  fontOf,
  HandIcon,
  HighlighterIcon,
  KebabIcon,
  MessageIcon,
  PinIcon,
  RedoIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  TrashIcon,
  UndoIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export const TOOLS = [
  {
    id: 'move',
    get label() {
      return t('author.ui.move', 'Move');
    },
    Icon: HandIcon,
    get hint() {
      return t('author.ui.dragToMovePinchToZoom', 'Drag to move. Pinch to zoom.');
    },
  },
  {
    id: 'pin',
    get label() {
      return t('author.ui.pin', 'Pin');
    },
    Icon: PinIcon,
    get hint() {
      return t('author.ui.tapToMarkKeepGoingExplainLater', 'Tap to mark. Keep going, explain later.');
    },
  },
  {
    id: 'rectangle',
    get label() {
      return t('author.ui.box', 'Box');
    },
    Icon: BoxIcon,
    get hint() {
      return t('author.ui.dragAroundARegionKeepGoingExplainLater', 'Drag around a region. Keep going, explain later.');
    },
  },
  {
    id: 'draw',
    get label() {
      return t('author.ui.draw', 'Draw');
    },
    Icon: EditIcon,
    get hint() {
      return t('author.ui.drawFreelyEachStrokeBecomesAMark', 'Draw freely. Each stroke becomes a mark.');
    },
  },
  {
    id: 'arrow',
    get label() {
      return t('author.ui.arrow', 'Arrow');
    },
    Icon: ArrowUpRightIcon,
    get hint() {
      return t('author.ui.pointTowardWhatShouldChange', 'Point toward what should change');
    },
  },
  {
    id: 'highlight',
    get label() {
      return t('author.ui.highlight', 'Highlight');
    },
    Icon: HighlighterIcon,
    get hint() {
      return t('author.ui.drawOverADetail', 'Draw over a detail');
    },
  },
  {
    id: 'erase',
    get label() {
      return t('author.ui.erase', 'Erase');
    },
    Icon: EraserIcon,
    get hint() {
      return t('author.ui.removeANumberedMark', 'Remove a numbered mark');
    },
  },
] as const;
export type AuthorCanvasTool = (typeof TOOLS)[number]['id'];
const BAR = TOOLS.slice(0, 4);
const MORE = TOOLS.slice(4);

/** The canvas toolbar: the four common tools, undo and redo, and a More sheet for the rest. */
export function AuthorCanvasToolPicker({
  value,
  onValueChange,
  disabled = false,
  canMark = false,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  marks = 0,
  onClearMarks,
  defaultOpen = false,
  onOpenChange,
  onDismiss,
  onOpenConversation,
}: {
  value: AuthorCanvasTool;
  onValueChange: (value: AuthorCanvasTool) => void;
  disabled?: boolean;
  canMark?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  marks?: number;
  onClearMarks?: () => void;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onDismiss?: () => void;
  /** Adds an "Ask Po" slot at the thumb's end that opens the host conversation. */
  onOpenConversation?: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [confirmClear, setConfirmClear] = useState(false);
  const show = (next: boolean) => {
    onOpenChange?.(next);
    setOpen(next);
    setConfirmClear(false);
  };
  const usable = (id: AuthorCanvasTool) => !disabled && (id === 'move' || canMark);
  // An active tool from the sheet takes the More slot, so the bar always shows what the canvas will do.
  const extra = MORE.find((item) => item.id === value);
  const slot = (
    key: string,
    label: string,
    Icon: (typeof TOOLS)[number]['Icon'] | typeof MessageIcon,
    selected: boolean,
    accessibilityLabel: string,
    onPress: () => void,
    inactive: boolean,
    hint?: string,
  ) => (
    <Button
      key={key}
      size="card"
      variant="ghost"
      style={[s.tool, selected && s.selected]}
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={hint}
      accessibilityState={{ selected }}
      disabled={inactive}
      onPress={onPress}
    >
      <Icon size={22} color={selected ? 'green' : undefined} />
      <Text style={[s.toolLabel, selected && s.toolLabelSelected]} numberOfLines={1}>
        {label}
      </Text>
    </Button>
  );
  return (
    <View style={s.bar}>
      {BAR.map((item) =>
        slot(
          item.id,
          item.label,
          item.Icon,
          value === item.id,
          t('author.ui.toolLabel', '{label} tool', { label: item.label }),
          () => onValueChange(item.id),
          !usable(item.id),
          item.hint,
        ),
      )}
      <View style={s.divider} />
      {slot(
        'undo',
        t('author.ui.undo', 'Undo'),
        UndoIcon,
        false,
        t('author.ui.undo', 'Undo'),
        () => onUndo?.(),
        disabled || !canUndo,
      )}
      {slot(
        'redo',
        t('author.ui.redo', 'Redo'),
        RedoIcon,
        false,
        t('author.ui.redo', 'Redo'),
        () => onRedo?.(),
        disabled || !canRedo,
      )}
      {slot(
        'more',
        extra?.label ?? t('author.ui.more', 'More'),
        extra?.Icon ?? KebabIcon,
        !!extra,
        extra
          ? t('author.ui.moreSelected', 'More tools, {label} selected', { label: extra.label })
          : t('author.ui.moreTools', 'More tools'),
        () => show(true),
        disabled,
      )}
      {onOpenConversation ? (
        <>
          <View style={s.divider} />
          {slot(
            'ask-po',
            t('author.ui.askPo', 'Ask Po'),
            MessageIcon,
            false,
            t('author.ui.openTheConversation', 'Open the conversation'),
            onOpenConversation,
            false,
          )}
        </>
      ) : null}
      <Sheet open={open} onOpenChange={show}>
        <SheetContent onDismiss={onDismiss}>
          <SheetHeader closeLabel={t('author.ui.closeMoreTools', 'Close more tools')}>
            <SheetTitle>{t('author.ui.moreTools', 'More tools')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            {MORE.map((item) => (
              <Button
                key={item.id}
                size="card"
                variant="subtle"
                style={value === item.id && s.selected}
                accessibilityLabel={t('author.ui.toolLabel', '{label} tool', { label: item.label })}
                accessibilityState={{ selected: value === item.id }}
                disabled={!usable(item.id)}
                onPress={() => {
                  onValueChange(item.id);
                  show(false);
                }}
              >
                <View style={s.row}>
                  <item.Icon size={22} color={value === item.id ? 'green' : undefined} />
                  <View style={s.grow}>
                    <Text style={[s.label, value === item.id && s.toolLabelSelected]}>{item.label}</Text>
                    <Text style={s.meta}>{item.hint}</Text>
                  </View>
                </View>
              </Button>
            ))}
            <View style={s.hairline} />
            <Button
              size="card"
              variant="subtle"
              accessibilityLabel={
                confirmClear
                  ? t('author.ui.confirmClear', 'Confirm clearing {count} marks', { count: marks })
                  : t('author.ui.clearAllMarks', 'Clear all marks')
              }
              disabled={disabled || !marks || !onClearMarks}
              onPress={() => {
                if (!confirmClear) return setConfirmClear(true);
                onClearMarks?.();
                show(false);
              }}
            >
              <View style={s.row}>
                <TrashIcon size={22} color="red" />
                <Text style={s.danger}>
                  {confirmClear
                    ? marks === 1
                      ? t('author.ui.tapClearOne', 'Tap again to clear {count} mark', { count: marks })
                      : t('author.ui.tapClear', 'Tap again to clear {count} marks', { count: marks })
                    : t('author.ui.clearAllMarks', 'Clear all marks')}
                </Text>
              </View>
            </Button>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </View>
  );
}

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: theme.spacing(1),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  tool: {
    flex: 1,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 0,
    paddingVertical: theme.spacing(1.5),
  },
  selected: { backgroundColor: theme.colors['tint-green'] },
  toolLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
  toolLabelSelected: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
  divider: { width: 1, alignSelf: 'stretch', marginVertical: theme.spacing(2), backgroundColor: theme.colors.border },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  grow: { flex: 1 },
  hairline: { height: 1, backgroundColor: theme.colors.border, marginVertical: theme.spacing(1) },
  label: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  danger: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
  },
}));
