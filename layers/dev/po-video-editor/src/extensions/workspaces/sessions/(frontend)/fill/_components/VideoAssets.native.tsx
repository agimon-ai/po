import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CopyButton,
  FileIcon,
  InfoStrip,
  Input,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetList,
  SheetTitle,
  Spinner,
  fontOf,
} from '@agimon-ai/po-native-components';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { VideoAssetItem, VideoImportAssetResult } from '../../../../../../types/videoEditor';
import { compositionFolder, formatMegabytes } from '../_lib/videoFailure';
import { filterMediaCandidates, isCrossScopeImport } from '../_lib/videoFilter';

export interface NativeMediaCandidate {
  source: string;
  path: string;
  name: string;
  scope: 'artifact' | 'workspace';
  size?: number;
}

export type NativeVideoAssetImportFlowState =
  | { step: 'closed' }
  | {
      step: 'picker';
      query: string;
      artifactItems: readonly NativeMediaCandidate[];
      workspaceItems: readonly NativeMediaCandidate[];
      artifactError?: string;
      workspaceError?: string;
      workspaceLoading?: boolean;
    }
  | { step: 'confirm'; source: string; targetName: string; size?: number }
  | { step: 'copying'; source: string; targetName: string }
  | { step: 'conflict'; source: string; targetName: string; suggestedName?: string }
  | { step: 'lost_response'; source: string; targetName: string }
  | { step: 'error'; message: string; source?: string }
  | { step: 'receipt'; result: VideoImportAssetResult };

export interface VideoAssetsSheetNativeProps {
  compositionPath: string;
  flow: NativeVideoAssetImportFlowState;
  onQueryChange?: (query: string) => void;
  onSelectCandidate?: (candidate: NativeMediaCandidate) => void;
  onConfirmImport?: (source: string, targetName: string) => void;
  onBackToPicker?: () => void;
  onClose?: () => void;
  onAskPoToPlace?: (asset: Pick<VideoAssetItem, 'href' | 'name'>) => void;
}

export function VideoAssetsSheetNative(props: VideoAssetsSheetNativeProps) {
  const t = useT();
  const { flow, compositionPath } = props;
  const open = flow.step !== 'closed';
  const folder = compositionFolder(compositionPath);

  if (flow.step === 'picker') {
    const filteredArtifacts = filterMediaCandidates(flow.artifactItems, flow.query, 8);
    const filteredWorkspace = filterMediaCandidates(flow.workspaceItems, flow.query, 8);
    const combined: NativeMediaCandidate[] = [...filteredArtifacts.items, ...filteredWorkspace.items];

    return (
      <Sheet open={open} onOpenChange={(next) => (!next ? props.onClose?.() : undefined)}>
        <SheetContent scrollable={false}>
          <SheetHeader>
            <SheetTitle>{t('videoEditor.addArtifact', 'Add artifact')}</SheetTitle>
          </SheetHeader>
          <View style={styles.pickerHeader}>
            <Input
              value={flow.query}
              placeholder={t('videoEditor.searchMedia', 'Search session artifacts and workspace media...')}
              onChangeText={(next) => props.onQueryChange?.(next)}
            />
            {flow.artifactError ? <InfoStrip message={flow.artifactError} /> : null}
            {flow.workspaceError ? <InfoStrip message={flow.workspaceError} /> : null}
            {flow.workspaceLoading ? (
              <View style={styles.row}>
                <Spinner size="small" />
                <Text style={styles.dimText}>
                  {t('videoEditor.searchingWorkspace', 'Searching workspace media...')}
                </Text>
              </View>
            ) : null}
          </View>
          <SheetList<NativeMediaCandidate>
            embedded
            data={combined}
            keyExtractor={(item) => item.source}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Text style={styles.dimText}>
                  {t(
                    'videoEditor.noMatchingMedia',
                    'No supported media files found (PNG, JPG, WebP, GIF, MP4, WebM, MOV, MP3, WAV, M4A, OGG).',
                  )}
                </Text>
              </View>
            }
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.name}
                style={styles.candidateRow}
                onPress={() => props.onSelectCandidate?.(item)}
              >
                <FileIcon size={16} />
                <View style={styles.candidateText}>
                  <Text style={styles.candidateName} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={styles.monoDim} numberOfLines={1}>
                    {item.scope === 'artifact'
                      ? t('videoEditor.sessionArtifacts', 'Session artifacts')
                      : t('videoEditor.repository', 'Repository')}{' '}
                    / {item.path}
                  </Text>
                </View>
              </Pressable>
            )}
          />
          <SheetFooter>
            <Button variant="outline" size="md" onPress={props.onClose}>
              {t('videoEditor.cancel', 'Cancel')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Sheet open={open} onOpenChange={(next) => (!next ? props.onClose?.() : undefined)}>
      <SheetContent>
        {flow.step === 'confirm' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.copyMediaTitle', 'Copy media into project')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <View style={styles.stack}>
                <SheetDescription>
                  {t(
                    'videoEditor.copyMediaDescription',
                    'The original file stays untouched. Media up to 128 MiB is copied without overwriting existing files.',
                  )}
                </SheetDescription>
                <View style={styles.detailCard}>
                  <Text style={styles.dimLabel}>{t('videoEditor.source', 'Source')}</Text>
                  <Text style={styles.mono}>{flow.source}</Text>
                  <Text style={styles.dimLabel}>{t('videoEditor.destination', 'Destination')}</Text>
                  {/* no-untranslated-jsx: ignore - project asset file path */}
                  <Text style={styles.mono}>{`${folder}/assets/${flow.targetName}`}</Text>
                  <Text style={styles.dimText}>
                    {flow.size !== undefined
                      ? t('videoEditor.importSizeHint', '{mb} MB · Max 128 MiB · Original unchanged', {
                          mb: formatMegabytes(flow.size),
                        })
                      : t('videoEditor.importLimitHint', 'Max 128 MiB · Original unchanged')}
                  </Text>
                </View>
                {isCrossScopeImport(flow.source, compositionPath) ? (
                  <InfoStrip
                    message={t(
                      'videoEditor.crossScopeWarning',
                      'Cross-scope copy: this copies a session artifact into your Repository workspace folder.',
                    )}
                  />
                ) : null}
              </View>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" onPress={props.onBackToPicker ?? props.onClose}>
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button variant="primary" size="md" onPress={() => props.onConfirmImport?.(flow.source, flow.targetName)}>
                {t('videoEditor.copyToProject', 'Copy to project')}
              </Button>
            </SheetFooter>
          </>
        ) : flow.step === 'copying' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.copyingTitle', 'Copying asset...')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <View style={styles.row}>
                <Spinner size="small" />
                <Text style={styles.dimText}>
                  {t('videoEditor.copyingBody', 'Validating and copying {name} into assets/.', {
                    name: flow.targetName,
                  })}
                </Text>
              </View>
            </SheetBody>
          </>
        ) : flow.step === 'conflict' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.conflictTitle', 'Asset name already exists')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>
                {flow.suggestedName
                  ? t(
                      'videoEditor.conflictWithSuggestion',
                      'assets/{name} already exists with different content. Copy as {suggested} instead? The existing file stays untouched.',
                      { name: flow.targetName, suggested: flow.suggestedName },
                    )
                  : t(
                      'videoEditor.conflictExhausted',
                      'assets/{name} and all numbered copies (-2 to -50) already exist. Rename the source file or choose another asset.',
                      { name: flow.targetName },
                    )}
              </SheetDescription>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" onPress={props.onBackToPicker ?? props.onClose}>
                {t('videoEditor.back', 'Back')}
              </Button>
              {flow.suggestedName ? (
                <Button
                  variant="primary"
                  size="md"
                  onPress={() => props.onConfirmImport?.(flow.source, flow.suggestedName!)}
                >
                  {t('videoEditor.copyAsName', 'Copy as {name}', { name: flow.suggestedName })}
                </Button>
              ) : (
                <Button variant="outline" size="md" onPress={props.onClose}>
                  {t('videoEditor.cancel', 'Cancel')}
                </Button>
              )}
            </SheetFooter>
          </>
        ) : flow.step === 'lost_response' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.lostResponseTitle', 'Copy response was lost')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>
                {t(
                  'videoEditor.lostResponseBody',
                  'The connection dropped before the host replied. Retrying is safe: if {name} already landed with identical bytes, it will be reused without duplicating.',
                  { name: flow.targetName },
                )}
              </SheetDescription>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" onPress={props.onClose}>
                {t('videoEditor.close', 'Close')}
              </Button>
              <Button variant="primary" size="md" onPress={() => props.onConfirmImport?.(flow.source, flow.targetName)}>
                {t('videoEditor.retryCopy', 'Retry copy')}
              </Button>
            </SheetFooter>
          </>
        ) : flow.step === 'error' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.importErrorTitle', 'Could not import asset')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>{flow.message}</SheetDescription>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" onPress={props.onClose}>
                {t('videoEditor.close', 'Close')}
              </Button>
            </SheetFooter>
          </>
        ) : flow.step === 'receipt' ? (
          <>
            <SheetHeader>
              <SheetTitle>
                {flow.result.status === 'already_in_project'
                  ? t('videoEditor.alreadyInProjectTitle', 'Already in project assets')
                  : flow.result.status === 'already_present'
                    ? t('videoEditor.alreadyPresentTitle', 'Identical copy already present')
                    : t('videoEditor.assetCopiedTitle', 'Asset copied to project')}
              </SheetTitle>
            </SheetHeader>
            <SheetBody>
              <View style={styles.stack}>
                <View style={styles.pathCard}>
                  <Text style={styles.mono}>{flow.result.href}</Text>
                  <CopyButton text={flow.result.href} label={t('videoEditor.copyPath', 'Copy path')} />
                </View>
                <Text style={styles.dimText}>
                  {t('videoEditor.assetReceiptHint', 'Reference this relative path in your HyperFrames HTML.')}
                </Text>
              </View>
            </SheetBody>
            <SheetFooter>
              {props.onAskPoToPlace ? (
                <Button
                  variant="primary"
                  size="md"
                  onPress={() => props.onAskPoToPlace?.({ href: flow.result.href, name: flow.result.name })}
                >
                  {t('videoEditor.askPoToPlace', 'Ask Po to place')}
                </Button>
              ) : null}
              <Button variant="outline" size="md" onPress={props.onClose}>
                {t('videoEditor.done', 'Done')}
              </Button>
            </SheetFooter>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

const TOUCH_TARGET_MIN = 44;

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  pickerHeader: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2), gap: theme.spacing(2) },
  emptyBox: { padding: theme.spacing(4), alignItems: 'center' },
  candidateRow: {
    minHeight: TOUCH_TARGET_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  candidateText: { flex: 1, gap: 2 },
  candidateName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
  },
  detailCard: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(3),
    gap: theme.spacing(1),
  },
  pathCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(3),
  },
  dimLabel: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  dimText: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  mono: { flex: 1, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.hi },
  monoDim: { fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs, color: theme.colors.dim },
}));
