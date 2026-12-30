import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CopyButton,
  Input,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  fontOf,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { VIDEO_TITLE_MAX_LENGTH } from '../../../../../../constants/videoSlug';
import { videoProjectSlug } from '../_lib/videoSlug';

export type NewVideoSheetState =
  | { status: 'idle' }
  | { status: 'creating' }
  | {
      status: 'error';
      code: 'project_exists' | 'invalid_title' | 'scaffold_disabled' | 'project_incomplete' | 'other';
      message: string;
    }
  | { status: 'lost_response'; slug: string }
  | { status: 'created_no_opener'; path: string; folder: string };

export interface NewVideoSheetNativeProps {
  open: boolean;
  title: string;
  state: NewVideoSheetState;
  onTitleChange?: (title: string) => void;
  onCreate?: (title: string) => void;
  onRefreshVideos?: () => void;
  onClose?: () => void;
}

export function NewVideoSheetNative(props: NewVideoSheetNativeProps) {
  const t = useT();
  const trimmed = props.title.trim();
  const slug = videoProjectSlug(trimmed);
  const canSubmit =
    props.state.status !== 'creating' &&
    trimmed.length >= 1 &&
    trimmed.length <= VIDEO_TITLE_MAX_LENGTH &&
    slug.length > 0;

  return (
    <Sheet open={props.open} onOpenChange={(open) => (!open ? props.onClose?.() : undefined)}>
      <SheetContent>
        {props.state.status === 'created_no_opener' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.projectCreatedTitle', 'Video project created')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <View style={styles.stack}>
                <SheetDescription>
                  {t(
                    'videoEditor.projectCreatedNative',
                    'The project was created in Session artifacts. Open it from Artifacts > Videos or copy its path.',
                  )}
                </SheetDescription>
                <View style={styles.pathCard}>
                  <Text style={styles.mono}>{props.state.path}</Text>
                  <CopyButton text={props.state.path} label={t('videoEditor.copyPath', 'Copy path')} />
                </View>
              </View>
            </SheetBody>
            <SheetFooter>
              <Button variant="primary" size="md" onPress={props.onClose}>
                {t('videoEditor.done', 'Done')}
              </Button>
            </SheetFooter>
          </>
        ) : props.state.status === 'lost_response' ? (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.createLostTitle', 'Creation response lost')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <SheetDescription>
                {t(
                  'videoEditor.createLostBodyNative',
                  'The project may already have been created at Session artifacts / videos/{slug}/. Refresh Videos to check, or retry creating it.',
                  { slug: props.state.slug },
                )}
              </SheetDescription>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" onPress={props.onRefreshVideos}>
                {t('videoEditor.refreshVideos', 'Refresh Videos')}
              </Button>
              <Button variant="primary" size="md" onPress={() => props.onCreate?.(trimmed)}>
                {t('videoEditor.retryCreate', 'Retry create')}
              </Button>
            </SheetFooter>
          </>
        ) : (
          <>
            <SheetHeader>
              <SheetTitle>{t('videoEditor.newVideoTitle', 'New video project')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <View style={styles.stack}>
                <SheetDescription>
                  {t(
                    'videoEditor.newVideoHint',
                    'Creates a HyperFrames composition and index.html in Session artifacts.',
                  )}
                </SheetDescription>
                <Input
                  value={props.title}
                  maxLength={VIDEO_TITLE_MAX_LENGTH}
                  disabled={props.state.status === 'creating'}
                  placeholder={t('videoEditor.projectTitlePlaceholder', 'Launch teaser')}
                  onChangeText={(next) => props.onTitleChange?.(next)}
                />
                <View style={styles.previewBox}>
                  <Text style={styles.dimLabel}>{t('videoEditor.destination', 'Destination')}</Text>
                  <Text style={styles.mono}>
                    {slug
                      ? t('videoEditor.destinationPreview', 'Session artifacts / videos/{slug}/', { slug })
                      : t('videoEditor.enterTitleForSlug', 'Enter a title to preview folder path')}
                  </Text>
                </View>
                {props.state.status === 'creating' ? (
                  <View style={styles.row}>
                    <Spinner size="small" />
                    <Text style={styles.dimText}>{t('videoEditor.creatingProject', 'Creating video project...')}</Text>
                  </View>
                ) : null}
                {props.state.status === 'error' ? (
                  <View style={styles.errorBox}>
                    <Text style={styles.errorText}>{props.state.message}</Text>
                  </View>
                ) : null}
              </View>
            </SheetBody>
            <SheetFooter>
              <Button variant="outline" size="md" disabled={props.state.status === 'creating'} onPress={props.onClose}>
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button
                variant="primary"
                size="md"
                disabled={!canSubmit}
                onPress={() => (canSubmit ? props.onCreate?.(trimmed) : undefined)}
              >
                {t('videoEditor.createProject', 'Create video')}
              </Button>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  previewBox: {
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
  dimLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
  },
  dimText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  mono: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    color: theme.colors.hi,
  },
  errorBox: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.red,
    padding: theme.spacing(2.5),
  },
  errorText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.red,
  },
}));
