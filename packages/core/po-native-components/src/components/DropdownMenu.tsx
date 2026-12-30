import { createContext, type ReactNode, useCallback, useContext, useMemo } from 'react';
import { Pressable, type StyleProp, Text, type TextProps, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CheckIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';
import { useControllable } from '../lib/useControllable';
import { wrapText } from '../lib/wrapText';
import { Button, type ButtonProps } from './Button';
import { SheetFrame } from './SheetFrame';

/*
 * The web DropdownMenu as an action sheet: the same items rise in a bottom
 * sheet, each a full-width 44pt row, choosing one ticks once and closes the
 * menu, and destructive rows are red.
 *
 * ponytail: submenus are not ported; a native action list nests by opening a
 * second menu from an item.
 */

/** A row that carries a check or bullet keeps a gutter for it, so labels line up whether or not one is set. */
const INDICATOR_GUTTER = 28;
const MIN_ROW_HEIGHT = 44;
const DISABLED_OPACITY = 0.4;
const RADIO_DOT = 6;

interface MenuState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

const MenuContext = createContext<MenuState>({ open: false, setOpen: () => undefined });

interface RadioState {
  value: string | undefined;
  onValueChange: ((value: string) => void) | undefined;
}

const RadioContext = createContext<RadioState>({ value: undefined, onValueChange: undefined });

export interface DropdownMenuProps {
  /** Controlled mode; pair with onOpenChange. Omit it and the menu keeps its own state. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}

export function DropdownMenu({ open, defaultOpen = false, onOpenChange, children }: DropdownMenuProps) {
  const [current, setOpen] = useControllable(open, defaultOpen, onOpenChange);
  const value = useMemo(() => ({ open: current, setOpen }), [current, setOpen]);
  return <MenuContext.Provider value={value}>{children}</MenuContext.Provider>;
}

/** A Button that opens the menu; announces that it opens a menu. */
export function DropdownMenuTrigger({ onPress, accessibilityState, ...props }: ButtonProps) {
  const { open, setOpen } = useContext(MenuContext);
  return (
    <Button
      accessibilityState={{ ...accessibilityState, expanded: open }}
      onPress={(event) => {
        onPress?.(event);
        setOpen(true);
      }}
      {...props}
    />
  );
}

export interface DropdownMenuContentProps {
  children?: ReactNode;
  /** The native sheet has finished dismissing, including its closing animation. */
  onDismiss?: () => void;
}

/** The action list, in a bottom sheet. */
export function DropdownMenuContent({ children, onDismiss }: DropdownMenuContentProps) {
  const menu = useContext(MenuContext);
  const { open, setOpen } = menu;
  const close = useCallback(() => setOpen(false), [setOpen]);
  return (
    <SheetFrame open={open} onClose={close} onDismiss={onDismiss}>
      <MenuContext.Provider value={menu}>
        <View accessibilityRole="menu" style={styles.content}>
          {children}
        </View>
      </MenuContext.Provider>
    </SheetFrame>
  );
}

export interface DropdownMenuPartProps extends Omit<ViewProps, 'children' | 'style'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** A run of items under one label, so the separator between groups is structural. */
export function DropdownMenuGroup({ children, ...props }: DropdownMenuPartProps) {
  return <View {...props}>{children}</View>;
}

export type DropdownMenuItemVariant = 'default' | 'destructive';

export interface DropdownMenuItemProps {
  variant?: DropdownMenuItemVariant;
  /** Keep the indicator gutter, so the label lines up with checkbox and radio rows. */
  indented?: boolean;
  disabled?: boolean;
  /** Chosen: the menu ticks, runs this, then closes. */
  onSelect?: () => void;
  /** The label, optionally followed by a DropdownMenuShortcut. */
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

interface ItemRowProps extends DropdownMenuItemProps {
  role: 'menuitem' | 'checkbox' | 'radio';
  checked?: boolean;
  indicator?: ReactNode;
}

function ItemRow({
  variant = 'default',
  indented = false,
  disabled = false,
  onSelect,
  role,
  checked,
  indicator,
  children,
  style,
}: ItemRowProps) {
  const { setOpen } = useContext(MenuContext);
  styles.useVariants({ variant: variant === 'destructive' ? 'destructive' : undefined });
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityState={{ disabled, checked }}
      disabled={disabled}
      onPress={() => {
        selectionTick();
        onSelect?.();
        setOpen(false);
      }}
      style={({ pressed }) => [
        styles.item,
        (indented || indicator !== undefined) && styles.indented,
        pressed && styles.pressed,
        disabled && styles.disabled,
        style,
      ]}
    >
      {indicator !== undefined ? <View style={styles.indicator}>{indicator}</View> : null}
      {wrapText(children, styles.label)}
    </Pressable>
  );
}

export function DropdownMenuItem(props: DropdownMenuItemProps) {
  return <ItemRow role="menuitem" {...props} />;
}

export interface DropdownMenuCheckboxItemProps extends Omit<DropdownMenuItemProps, 'indented'> {
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}

/** A row that toggles: the check lives in the gutter so the label never shifts. */
export function DropdownMenuCheckboxItem({
  checked = false,
  onCheckedChange,
  onSelect,
  ...props
}: DropdownMenuCheckboxItemProps) {
  return (
    <ItemRow
      role="checkbox"
      checked={checked}
      indicator={checked ? <CheckIcon size={12} color="blue" /> : null}
      onSelect={() => {
        onCheckedChange?.(!checked);
        onSelect?.();
      }}
      {...props}
    />
  );
}

export interface DropdownMenuRadioGroupProps extends DropdownMenuPartProps {
  value?: string;
  onValueChange?: (value: string) => void;
}

/** The exclusive-choice group; pair it with DropdownMenuRadioItem. */
export function DropdownMenuRadioGroup({ value, onValueChange, children, ...props }: DropdownMenuRadioGroupProps) {
  return (
    <RadioContext.Provider value={{ value, onValueChange }}>
      <View accessibilityRole="radiogroup" {...props}>
        {children}
      </View>
    </RadioContext.Provider>
  );
}

export interface DropdownMenuRadioItemProps extends Omit<DropdownMenuItemProps, 'indented'> {
  value: string;
}

export function DropdownMenuRadioItem({ value, onSelect, ...props }: DropdownMenuRadioItemProps) {
  const radio = useContext(RadioContext);
  const checked = radio.value === value;
  return (
    <ItemRow
      role="radio"
      checked={checked}
      indicator={checked ? <View style={styles.radioDot} /> : null}
      onSelect={() => {
        radio.onValueChange?.(value);
        onSelect?.();
      }}
      {...props}
    />
  );
}

/** The heading over a run of items, raised to sentence case as the web's `first-letter:uppercase`. */
export function DropdownMenuLabel({ style, children, ...props }: TextProps) {
  const label = typeof children === 'string' ? children.charAt(0).toUpperCase() + children.slice(1) : children;
  return (
    <Text accessibilityRole="header" style={[styles.menuLabel, style]} {...props}>
      {label}
    </Text>
  );
}

/** The keystroke printed at the right of a row; the row supplies the gap. */
export function DropdownMenuShortcut({ style, ...props }: TextProps) {
  return <Text style={[styles.shortcut, style]} {...props} />;
}

export function DropdownMenuSeparator({ style }: { style?: StyleProp<ViewStyle> }) {
  return <View accessible={false} style={[styles.separator, style]} />;
}

const styles = StyleSheet.create((theme) => ({
  content: { paddingVertical: theme.spacing(1) },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minHeight: MIN_ROW_HEIGHT,
    paddingHorizontal: theme.spacing(4),
  },
  indented: { paddingLeft: theme.spacing(4) + INDICATOR_GUTTER },
  indicator: {
    position: 'absolute',
    left: theme.spacing(4),
    width: theme.spacing(3),
    height: theme.spacing(3),
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioDot: {
    width: RADIO_DOT,
    height: RADIO_DOT,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.blue,
  },
  pressed: { backgroundColor: theme.colors.deep },
  disabled: { opacity: DISABLED_OPACITY },
  label: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    variants: {
      variant: {
        default: { color: theme.colors.hi },
        destructive: { color: theme.colors.red },
      },
    },
  },
  menuLabel: {
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(1),
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  shortcut: {
    marginLeft: 'auto',
    flexShrink: 0,
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  separator: { height: 1, marginVertical: theme.spacing(1), backgroundColor: theme.colors['border-soft'] },
}));
