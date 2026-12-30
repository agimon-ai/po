import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, Input, Panel, Textarea } from '@agimon-ai/po-native-components';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface DialogAsk {
  id: string;
  method?: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  body?: string;
  placeholder?: string;
  options: readonly { id: string; label: string }[];
}

export interface DialogSheetProps {
  ask: DialogAsk;
  value?: string;
  onChangeValue?: (value: string) => void;
  onAnswer: (askId: string, value: string) => void;
  onCancel?: (askId: string) => void;
}

/** A question from Po for you: the panel surface with a rose edge. */
export function DialogSheet({ ask, value = '', onChangeValue, onAnswer, onCancel }: DialogSheetProps) {
  const t = useT();
  const method = ask.method ?? 'select';
  const textInput = method === 'input' || method === 'editor';
  const submit = () => onAnswer(ask.id, value);
  return (
    <Panel style={styles.sheet}>
      {/* The question and its options scroll; Cancel and Send stay in reach below. */}
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title} accessibilityRole="header">
          {ask.title}
        </Text>
        {ask.body ? <Text style={styles.body}>{ask.body}</Text> : null}
        {textInput ? (
          method === 'editor' ? (
            <Textarea
              value={value}
              onChangeText={onChangeValue}
              accessibilityLabel={ask.title}
              placeholder={ask.placeholder}
              rows={4}
            />
          ) : (
            <Input
              value={value}
              onChangeText={onChangeValue}
              accessibilityLabel={ask.title}
              placeholder={ask.placeholder}
              onSubmitEditing={submit}
            />
          )
        ) : (
          <View style={styles.options}>
            {ask.options.map((option) => (
              <Button
                key={option.id}
                variant="outline"
                size="card"
                onPress={() => onAnswer(ask.id, option.id)}
                accessibilityLabel={option.label}
              >
                {option.label}
              </Button>
            ))}
          </View>
        )}
      </ScrollView>
      {onCancel || textInput ? (
        <View style={styles.actions}>
          {onCancel ? (
            <Button variant="ghost" onPress={() => onCancel(ask.id)}>
              {t('nativeDashboard.dialog.cancel', 'Cancel')}
            </Button>
          ) : null}
          {textInput ? (
            <Button variant="outline" onPress={submit}>
              {t('nativeDashboard.dialog.sendReply', 'Send reply')}
            </Button>
          ) : null}
        </View>
      ) : null}
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => ({
  sheet: {
    flexShrink: 1,
    margin: theme.spacing(3),
    padding: theme.spacing(4),
    gap: theme.spacing(3),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['edge-magenta'],
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  body: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  scroll: { flexGrow: 0, flexShrink: 1 },
  content: { gap: theme.spacing(3) },
  options: { gap: theme.spacing(2) },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
}));
