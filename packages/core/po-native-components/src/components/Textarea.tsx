import { StyleSheet } from 'react-native-unistyles';

import { Input, type InputProps } from './Input';

export interface TextareaProps extends Omit<InputProps, 'multiline'> {
  /** Visible lines before the field scrolls; sets the minimum height. */
  rows?: number;
}

const DEFAULT_ROWS = 2;

/** The multi-line field, styled as the Input; `bare` drops the well for a composer that draws its own. */
export function Textarea({ rows = DEFAULT_ROWS, size = 'md', style, ...props }: TextareaProps) {
  return (
    <Input
      multiline
      numberOfLines={rows}
      size={size}
      textAlignVertical="top"
      style={[styles.area(rows, size), style]}
      {...props}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  area: (rows: number, size: NonNullable<InputProps['size']>) => {
    const step = size === 'xs' || size === 'sm' ? 'sm' : 'base';
    return {
      minHeight: Math.max(44, rows * theme.lineHeight[step] + theme.spacing(3)),
      lineHeight: theme.lineHeight[step],
    };
  },
}));
