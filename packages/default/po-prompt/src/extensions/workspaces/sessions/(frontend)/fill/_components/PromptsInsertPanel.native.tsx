import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  Input,
  Label,
  ListRow,
  SheetBody,
  SheetDescription,
  SheetFooter,
  ShowMore,
  Spinner,
  Textarea,
} from '@agimon-ai/po-native-components';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SavedPromptView } from '../../../../../../types/webPrompts';
import {
  canSaveDraft,
  commitDraft,
  type DraftState,
  draftOf,
  EMPTY_DRAFT,
  promptSearchIndex,
  searchPromptIndex,
} from '../../_lib/promptsActions';
import { deleteSavedPrompt, fetchSavedPrompts, saveSavedPrompt } from '../_lib/promptsApi.native';

/**
 * The phone's prompt library, drawn from the approved PromptsSheet (native)
 * mockup. It is a page of the composer's Insert sheet: picking a prompt puts
 * its text in the message box for the person to send, managing is secondary,
 * and a rename writes before it deletes.
 *
 * AVOID:
 * - Sending from here. On a phone a mis-tap would send; Send stays the composer's.
 */

const PROMPT_LINES = 6;
/** Approved inline-reading mapping: three matches initially and per reveal. */
const MATCH_PAGE_SIZE = 3;

type Confirmation = { kind: 'remove'; prompt: SavedPromptView } | { kind: 'replace'; name: string };

/** The Insert sheet page: loads the library and hands a picked prompt to the composer. */
export function PromptsInsertPanel({
  sessionId,
  appendComposerDraft,
  initialDraft,
}: WebPluginSlotProps & { initialDraft?: DraftState }) {
  const [prompts, setPrompts] = useState<readonly SavedPromptView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      setLoading(true);
      const result = await fetchSavedPrompts(signal, sessionId);
      if (signal?.aborted) return;
      setLoading(false);
      if ('error' in result) {
        setLoadError(result.error);
        return;
      }
      setLoadError('');
      setPrompts(result.prompts);
    },
    [sessionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  return (
    <PromptsInsertView
      prompts={prompts}
      loading={loading}
      loadError={loadError}
      sessionId={sessionId}
      initialDraft={initialDraft}
      onReload={() => load()}
      onPick={appendComposerDraft}
    />
  );
}

export interface PromptsInsertViewProps {
  prompts: readonly SavedPromptView[];
  loading: boolean;
  loadError: string;
  sessionId: string | null;
  /** The draft to open on: a "Save as prompt" request, or a story's fixture. */
  initialDraft?: DraftState;
  onReload: () => Promise<void>;
  /** Receives the picked prompt's text; the host puts it in the message box. */
  onPick: (text: string) => void;
}

export function PromptsInsertView({
  prompts,
  loading,
  loadError,
  sessionId,
  initialDraft,
  onReload,
  onPick,
}: PromptsInsertViewProps) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const index = useMemo(() => promptSearchIndex(prompts), [prompts]);
  const matches = useMemo(() => searchPromptIndex(index, filter), [index, filter]);
  const [reveal, setReveal] = useState<{ matches: typeof matches; count: number }>();
  const visibleCount = reveal?.matches === matches ? reveal.count : MATCH_PAGE_SIZE;
  const shown = useMemo(() => matches.slice(0, visibleCount), [matches, visibleCount]);
  const [draft, setDraft] = useState<DraftState | undefined>(initialDraft);
  const [confirmation, setConfirmation] = useState<Confirmation | undefined>(undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const runMutation = async (mutation: () => Promise<{ error: string } | undefined>): Promise<void> => {
    setBusy(true);
    setError('');
    const failure = await mutation();
    if (failure) {
      setBusy(false);
      setError(failure.error);
      return;
    }
    await onReload();
    setBusy(false);
    setDraft(undefined);
    setConfirmation(undefined);
  };

  const commit = (next: DraftState): Promise<void> =>
    runMutation(() =>
      commitDraft(
        next,
        {
          save: (name, text) => saveSavedPrompt(name, text, sessionId),
          remove: (name) => deleteSavedPrompt(name, sessionId),
        },
        t,
      ),
    );

  const saveDraft = (): void => {
    if (!draft) return;
    const name = draft.name.trim();
    if (prompts.some((prompt) => prompt.name === name && prompt.name !== draft.original)) {
      setConfirmation({ kind: 'replace', name });
      return;
    }
    void commit(draft);
  };

  const failure = error === '' ? null : <Text style={styles.alert}>{error}</Text>;

  if (confirmation) {
    const remove = confirmation.kind === 'remove';
    const name = remove ? confirmation.prompt.name : confirmation.name;
    return (
      <SheetBody>
        <SheetDescription>
          {t('prompts.ui.manageYourSavedPromptLibrary', 'Manage your saved prompt library')}
        </SheetDescription>
        {failure}
        <Text style={styles.confirm}>
          {remove ? t('prompts.ui.removePrefix', 'Remove ') : null}
          <Text style={styles.strong}>/{name}</Text>
          {remove
            ? t('prompts.ui.thisCannotBeUndone', '? This cannot be undone.')
            : t('prompts.ui.replaceSuffix', ' already exists. Replace its text with this draft?')}
        </Text>
        <View style={styles.actions}>
          <Button variant="outline" disabled={busy} onPress={() => setConfirmation(undefined)}>
            {remove ? t('prompts.ui.cancel', 'Cancel') : t('prompts.ui.goBack', 'Go back')}
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            onPress={() =>
              void (remove ? runMutation(() => deleteSavedPrompt(name, sessionId)) : draft && commit(draft))
            }
          >
            {remove
              ? busy
                ? t('prompts.ui.removing', 'Removing…')
                : t('prompts.ui.removePrompt', 'Remove prompt')
              : busy
                ? t('prompts.ui.replacing', 'Replacing…')
                : t('prompts.ui.replacePrompt', 'Replace prompt')}
          </Button>
        </View>
      </SheetBody>
    );
  }

  if (draft) {
    const editing = draft.original !== '';
    return (
      <SheetBody>
        <SheetDescription>
          {editing
            ? t('prompts.ui.makeThisPromptWorkYourWay', 'Make this prompt work your way')
            : t('prompts.ui.saveAMessageYouSendOften', 'Save a message you send often')}
        </SheetDescription>
        {failure}
        <View style={styles.field}>
          <Label>{t('prompts.ui.promptName', 'Prompt name')}</Label>
          <Input
            accessibilityLabel={t('prompts.ui.promptName', 'Prompt name')}
            autoCapitalize="none"
            value={draft.name}
            onChangeText={(name) => setDraft({ ...draft, name })}
            placeholder={t('prompts.ui.lowercaseLettersDigitsAndDashes', 'Lowercase letters, digits and dashes')}
          />
        </View>
        <View style={styles.field}>
          <Label>{t('prompts.ui.promptText', 'Prompt text')}</Label>
          <Textarea
            accessibilityLabel={t('prompts.ui.promptText', 'Prompt text')}
            numberOfLines={PROMPT_LINES}
            value={draft.text}
            onChangeText={(text) => setDraft({ ...draft, text })}
            placeholder={t('prompts.ui.whatPoShouldDoWhenYouSendIt', 'What Po should do when you send it')}
          />
        </View>
        <View style={styles.actions}>
          <Button variant="outline" disabled={busy} onPress={() => setDraft(undefined)}>
            {t('prompts.ui.cancel', 'Cancel')}
          </Button>
          <Button variant="primary" disabled={busy || !canSaveDraft(draft)} onPress={saveDraft}>
            {busy
              ? t('prompts.ui.saving', 'Saving…')
              : editing
                ? t('prompts.ui.saveChanges', 'Save changes')
                : t('prompts.ui.savePrompt', 'Save prompt')}
          </Button>
        </View>
      </SheetBody>
    );
  }

  const listError = error || loadError;
  return (
    <>
      <SheetBody>
        <SheetDescription>
          {t('prompts.ui.chooseAPromptToAddItToYourMessage', 'Choose a prompt to add it to your message')}
        </SheetDescription>
        <Input
          accessibilityLabel={t('prompts.ui.filterPrompts', 'Filter prompts')}
          placeholder={t('prompts.ui.filterPrompts', 'Filter prompts')}
          value={filter}
          onChangeText={setFilter}
        />
        {listError !== '' ? (
          <View style={styles.error}>
            <Text style={styles.errorText}>
              {loadError !== ''
                ? t('prompts.ui.yourPromptsCouldNotBeLoaded', 'Your prompts could not be loaded. {loadError}', {
                    loadError: loadError,
                  })
                : listError}
            </Text>
            {loadError !== '' ? (
              <Button variant="outline" size="sm" onPress={() => void onReload()}>
                {t('prompts.ui.retry', 'Retry')}
              </Button>
            ) : null}
          </View>
        ) : null}
        {loading && prompts.length === 0 ? (
          <Spinner label={t('prompts.ui.loadingPrompts', 'Loading prompts…')} />
        ) : loadError !== '' ? null : prompts.length === 0 ? (
          <Text style={styles.empty}>
            {t(
              'prompts.ui.noSavedPromptsYetNewPromptSavesOneFor',
              'No saved prompts yet. New prompt saves one for later.',
            )}
          </Text>
        ) : shown.length === 0 ? (
          <Text style={styles.empty}>{t('prompts.ui.nothingMatchesThatFilter', 'Nothing matches that filter')}</Text>
        ) : (
          <View style={styles.rows}>
            {shown.map((prompt, index) => (
              <View key={prompt.name}>
                {index > 0 ? <View style={styles.separator} /> : null}
                <ListRow
                  accessibilityLabel={t('prompts.ui.insert', 'Insert /{name}', { name: prompt.name })}
                  onPress={busy ? undefined : () => onPick(prompt.text)}
                  disclosure={false}
                  style={styles.row}
                  title={
                    <Text numberOfLines={1} style={styles.name}>
                      /{prompt.name}
                    </Text>
                  }
                  description={
                    <Text numberOfLines={1} style={styles.description}>
                      {prompt.description}
                    </Text>
                  }
                  trailing={
                    <View style={styles.rowActions}>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        accessibilityLabel={t('prompts.ui.edit', 'Edit /{name}', { name: prompt.name })}
                        onPress={() => setDraft(draftOf(prompt))}
                      >
                        {t('prompts.ui.editLabel', 'Edit')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        accessibilityLabel={t('prompts.ui.remove', 'Remove /{name}', { name: prompt.name })}
                        onPress={() => setConfirmation({ kind: 'remove', prompt })}
                      >
                        {t('prompts.ui.removeLabel', 'Remove')}
                      </Button>
                    </View>
                  }
                />
              </View>
            ))}
            {shown.length < matches.length ? (
              <ShowMore
                label={t('prompts.ui.showMore', 'Show more')}
                summary={t('prompts.ui.showingOfMatches', 'Showing {length} of {length2} matches', {
                  length: shown.length,
                  length2: matches.length,
                })}
                onPress={() => setReveal({ matches, count: visibleCount + MATCH_PAGE_SIZE })}
              />
            ) : null}
          </View>
        )}
      </SheetBody>
      <SheetFooter>
        <Text style={styles.count}>
          {prompts.length === 0
            ? t('prompts.ui.buildYourReusableLibrary', 'Build your reusable library')
            : t('prompts.ui.saved', '{value1} saved', { value1: String(prompts.length) })}
        </Text>
        <Button variant="outline" size="sm" disabled={busy} onPress={() => setDraft(EMPTY_DRAFT)}>
          {t('prompts.ui.newPrompt', 'New prompt')}
        </Button>
      </SheetFooter>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const small = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  };
  return {
    rows: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
    },
    row: { paddingHorizontal: theme.spacing(1) },
    separator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors['border-soft'] },
    rowActions: { flexDirection: 'row', gap: theme.spacing(1) },
    name: {
      color: theme.colors.hi,
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
    },
    description: { ...small, color: theme.colors.dim },
    empty: { ...small, paddingVertical: theme.spacing(6), textAlign: 'center', color: theme.colors.dim },
    error: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors['edge-red'],
    },
    alert: { ...small, color: theme.colors.red },
    errorText: { ...small, flex: 1, color: theme.colors.red },
    count: { ...small, color: theme.colors.dim },
    confirm: {
      color: theme.colors.dim,
      fontFamily: fontOf(theme.fontFamily.sans),
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
    },
    strong: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    field: { gap: theme.spacing(1.5) },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
  };
});
