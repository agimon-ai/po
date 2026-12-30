import { currentLocale, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CodeBlock,
  fontOf,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { McpSessionToolDetail } from '../../../../../../types/webMcp';

export interface McpToolSchemaSheetProps {
  /** The tool the sheet is for; null closes it. */
  target: { piName: string; server: string; inContext: boolean } | null;
  /** The loaded detail, undefined while it is read. */
  detail?: McpSessionToolDetail;
  error?: string;
  onClose: () => void;
}

/** The phone's half of the web tool dialog: description, warnings, the full input schema and its token cost. */
export function McpToolSchemaSheet({ target, detail, error, onClose }: McpToolSchemaSheetProps) {
  const t = useT();
  return (
    <Sheet
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <View style={styles.headText}>
            <SheetTitle style={styles.mono}>{target?.piName ?? ''}</SheetTitle>
            <Text style={styles.hint}>
              {target?.server}
              {target?.inContext === false
                ? t('mcp.ui.notInContext', ' · not in context')
                : t('mcp.ui.inContext', ' · in context')}
              {detail
                ? t('mcp.ui.tokens', ' · ~{value1} tokens', { value1: detail.tokens.toLocaleString(currentLocale()) })
                : ''}
            </Text>
          </View>
        </SheetHeader>
        <SheetBody style={styles.body}>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {!detail && !error ? <Spinner label={t('mcp.ui.readingTheTool', 'Reading the tool')} /> : null}
          {detail?.description ? <Text style={styles.text}>{detail.description}</Text> : null}
          {detail?.warnings?.length ? (
            <View style={styles.warnings} accessibilityLabel={t('mcp.ui.toolWarnings', 'Tool warnings')}>
              {detail.warnings.map((warning) => (
                <Text key={`${warning.source}:${warning.path}:${warning.message}`} style={styles.warning}>
                  {warning.source} {warning.path}: {warning.message}
                </Text>
              ))}
            </View>
          ) : null}
          {detail ? (
            <View style={styles.schema}>
              <Text style={styles.label}>{t('mcp.ui.inputSchemaTitle', 'Input schema')}</Text>
              <CodeBlock text={JSON.stringify(detail.inputSchema, null, 2)} language="json" />
            </View>
          ) : null}
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" onPress={onClose}>
            {t('mcp.ui.done', 'Done')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  headText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  mono: { fontFamily: fontOf(theme.fontFamily.mono) },
  body: { gap: theme.spacing(4) },
  text: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base, color: theme.colors.text },
  hint: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
  error: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm, color: theme.colors.red },
  label: {
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.dim,
  },
  warnings: { gap: theme.spacing(1) },
  warning: { fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base, color: theme.colors.yellow },
  schema: { gap: theme.spacing(2) },
}));
