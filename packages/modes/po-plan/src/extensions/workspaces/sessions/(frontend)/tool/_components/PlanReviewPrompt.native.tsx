import { useT } from '@agimon-ai/po-core/native';
import type { ToolPromptRenderProps } from '@agimon-ai/po-core/native';
import { Button, ChevronDownIcon, ChevronRightIcon, fontOf, Panel } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';

export function PlanReviewPrompt({
  dialog,
  answer,
  cancel,
  defaultExpanded = true,
}: Pick<ToolPromptRenderProps, 'dialog' | 'answer' | 'cancel'> & { defaultExpanded?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(defaultExpanded);
  return (
    <Panel style={styles.prompt} testID="plan-review-prompt" onAccessibilityEscape={cancel}>
      <Button
        variant="ghost"
        size="card"
        style={styles.header}
        accessibilityLabel={
          open
            ? t('plan.ui.collapsePlanReview', 'Collapse plan review')
            : t('plan.ui.expandPlanReview', 'Expand plan review')
        }
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={() => setOpen(!open)}
      >
        <Text style={styles.label}>{t('plan.ui.planReview', 'Plan review')}</Text>
        {!open ? (
          <Text style={[styles.description, styles.pending]}>{t('plan.ui.awaitingDecision', 'Awaiting decision')}</Text>
        ) : null}
        {open ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
      </Button>
      {open ? (
        <>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            <Text style={styles.title} accessibilityRole="header">
              {dialog.title}
            </Text>
            <Text style={styles.description}>
              {t(
                'plan.ui.reviewThePlanInTheConversationBeforeChoosingWhatHappensNext',
                'Review the plan in the conversation before choosing what happens next.',
              )}
            </Text>
            {dialog.options.map((option, index) => (
              <Button
                key={option}
                variant="outline"
                size="card"
                testID={`plan-review-option-${index}`}
                onPress={() => answer(option)}
              >
                {option}
              </Button>
            ))}
          </ScrollView>
          <View style={styles.footer}>
            <Button variant="ghost" size="card" testID="plan-review-cancel" onPress={cancel}>
              {t('plan.ui.cancel', 'Cancel')}
            </Button>
          </View>
        </>
      ) : null}
    </Panel>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // The host's shared prompt frame owns the edge, radius and surface.
  prompt: { flexShrink: 1, borderWidth: 0, borderRadius: 0, backgroundColor: 'transparent' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderRadius: 0,
  },
  pending: { marginLeft: 'auto' },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.dim,
  },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(3) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  description: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  footer: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    padding: theme.spacing(2),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
}));
