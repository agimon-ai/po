import { useInsideSheet } from '@agimon-ai/po-native-components/shell';
import { withAlpha } from '@agimon-ai/po-theme';
import { BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { useState, type ComponentRef, type Ref } from 'react';
import { TextInput, type TextInputProps } from 'react-native';
import { StyleSheet, useUnistyles, withUnistyles } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

export type FieldVariant = 'default' | 'bare';
export type FieldSize = 'xs' | 'sm' | 'md' | 'lg';

/** `focus:border-po-green/60`. */
const FOCUS_EDGE_ALPHA_PERCENT = 60;
const DISABLED_OPACITY = 0.5;

// Both fields expose the native input handle; the sheet's gesture-handler declaration names its component instead.
const ThemedSheetTextInput = withUnistyles(BottomSheetTextInput) as unknown as typeof TextInput;
export interface InputProps extends Omit<TextInputProps, 'editable'> {
  ref?: Ref<ComponentRef<typeof TextInput>>;
  variant?: FieldVariant;
  /** The same rungs Button names, so a field and the button beside it line up. */
  size?: FieldSize;
  /** The value is wrong: red edge and red text, as `aria-invalid` on the web. */
  invalid?: boolean;
  disabled?: boolean;
}

/**
 * The one text field: deep well, quiet border, jade edge and cursor on focus,
 * red edge when invalid. Inside a Sheet it becomes the sheet's own input.
 */
export function Input({
  variant = 'default',
  size = 'md',
  invalid = false,
  disabled = false,
  style,
  onFocus,
  onBlur,
  accessibilityState,
  ...props
}: InputProps) {
  const { theme, rt } = useUnistyles();
  const [focused, setFocused] = useState(false);
  // Inside a Sheet the field must be the sheet's own input, so the sheet rises with the keyboard.
  const Field = useInsideSheet() ? ThemedSheetTextInput : TextInput;
  // Unistyles reserves a variant named `default` as the fallback for an unset variant.
  styles.useVariants({ variant: variant === 'bare' ? 'bare' : undefined, size });
  return (
    <Field
      autoCorrect={false}
      // iOS draws the keyboard light by default, a bright slab under a dark screen.
      keyboardAppearance={rt.themeName === 'dark' ? 'dark' : 'light'}
      spellCheck={false}
      placeholderTextColor={theme.colors.faint}
      selectionColor={theme.colors.green}
      cursorColor={theme.colors.green}
      editable={!disabled}
      accessibilityState={{ ...accessibilityState, disabled }}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        onBlur?.(event);
      }}
      style={[
        styles.field,
        // Alpha mixes are computed in render from useUnistyles(), not in StyleSheet.create: on web Unistyles hands
        // the stylesheet CSS variables, which withAlpha cannot read.
        focused && variant === 'default' && { borderColor: withAlpha(theme.colors.green, FOCUS_EDGE_ALPHA_PERCENT) },
        invalid && styles.invalid,
        disabled && styles.disabled,
        style,
      ]}
      {...props}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  field: {
    minWidth: 0,
    minHeight: 44,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    variants: {
      variant: {
        default: {
          borderRadius: theme.borderRadius.DEFAULT,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.deep,
        },
        /** No well: a composer or a search that draws its own surface keeps the type and drops the box. */
        bare: { borderWidth: 0, backgroundColor: 'transparent', padding: 0 },
      },
      size: {
        xs: {
          paddingHorizontal: theme.spacing(1.5),
          paddingVertical: theme.spacing(0.5),
          fontSize: theme.fontSize.sm,
        },
        sm: {
          paddingHorizontal: theme.spacing(2),
          paddingVertical: theme.spacing(1),
          fontSize: theme.fontSize.sm,
        },
        md: {
          paddingHorizontal: theme.spacing(2.5),
          paddingVertical: theme.spacing(1.5),
          fontSize: theme.fontSize.base,
        },
        lg: {
          paddingHorizontal: theme.spacing(3),
          paddingVertical: theme.spacing(1.5),
          fontSize: theme.fontSize.base,
        },
      },
    },
    compoundVariants: [{ variant: 'bare', styles: { padding: 0, paddingHorizontal: 0, paddingVertical: 0 } }],
  },
  invalid: { borderColor: theme.colors['edge-red'], color: theme.colors.red },
  disabled: { opacity: DISABLED_OPACITY },
}));
