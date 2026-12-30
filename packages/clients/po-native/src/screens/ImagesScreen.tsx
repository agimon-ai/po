import { t } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import type { SettingsImagesView } from '@agimon-ai/po-web-dashboard/types';
import { useCallback, useEffect, useState } from 'react';

import { readImageSettings, writeImageSettings } from '../services/settingsApi';
import { FieldRow, StateRow, SwitchRow } from './SettingsFields';
import { ErrorLine, Group, SectionPage } from './SettingsScreen';

/*
 * How large an image can be when it reaches a model. Pi's own settings.json holds these values, so
 * the phone reads and writes them through the same host route the web page uses.
 */

export interface ImagesScreenProps {
  images?: SettingsImagesView;
  /** The longest edge as typed, until saved. */
  draft: string;
  busy: boolean;
  error?: string;
  onToggle: (autoResize: boolean) => void;
  onDraft: (value: string) => void;
  onSave: () => void;
  onRetry: () => void;
}

export function ImagesScreen({ images, draft, busy, error, onToggle, onDraft, onSave, onRetry }: ImagesScreenProps) {
  const changed = images !== undefined && draft.trim() !== '' && Number(draft) !== images.maxDimension;
  return (
    <SectionPage
      lede={t(
        'native.images.lede',
        "How large an image can be when it reaches a model. This covers images the agent reads and the ones you attach. Pi's own settings screen changes the same values.",
      )}
    >
      <Group label={t('native.images.resizing', 'Resizing')}>
        {images === undefined ? (
          error ? (
            <StateRow
              title={t('native.images.readFailed', "Po couldn't read the image settings just now")}
              description={error}
              onRetry={onRetry}
            />
          ) : (
            <StateRow
              title={t('native.images.reading', 'Reading the image settings')}
              description={t('native.common.takesAMoment', 'This takes a moment.')}
            />
          )
        ) : (
          <>
            <SwitchRow
              title={t('native.images.resize', 'Resize large images')}
              description={t(
                'native.images.resize.detail',
                'When off, images go out at the size they arrived, and some providers then reject the whole conversation.',
              )}
              value={images.autoResize}
              onValueChange={onToggle}
              disabled={busy}
            />
            <FieldRow
              title={t('native.images.longestEdge', 'Longest edge')}
              value={draft}
              onChangeText={onDraft}
              numeric
              detail={t(
                'native.images.longestEdge.detail',
                'In pixels, from {min} to {max}; anything outside is clamped. Tool results are always capped at {max}.',
                { min: String(images.minDimension), max: String(images.maxAllowedDimension) },
              )}
              disabled={busy || !images.autoResize}
              trailing={
                <Button
                  variant={changed ? 'primary' : 'outline'}
                  size="sm"
                  disabled={busy || !changed}
                  onPress={onSave}
                >
                  {t('native.images.save', 'Save')}
                </Button>
              }
              last
            />
          </>
        )}
      </Group>
      <ErrorLine>{images === undefined ? undefined : error}</ErrorLine>
    </SectionPage>
  );
}

export function useImageSettings(hostId?: string): ImagesScreenProps {
  const [images, setImages] = useState<SettingsImagesView>();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const accept = (next: SettingsImagesView) => {
    setImages(next);
    setDraft(String(next.maxDimension));
  };
  const load = useCallback(() => {
    setError(undefined);
    void readImageSettings(hostId).then((read) => ('images' in read ? accept(read.images) : setError(read.error)));
  }, [hostId]);
  useEffect(load, [load]);
  const write = (request: { autoResize?: boolean; maxDimension?: number }) => {
    setBusy(true);
    setError(undefined);
    void writeImageSettings(request, hostId).then((written) => {
      setBusy(false);
      if ('images' in written) accept(written.images);
      else setError(written.error);
    });
  };
  return {
    ...(images ? { images } : {}),
    draft,
    busy,
    ...(error ? { error } : {}),
    onToggle: (autoResize) => write({ autoResize }),
    onDraft: setDraft,
    onSave: () => {
      const value = Number(draft);
      if (Number.isFinite(value)) write({ maxDimension: Math.round(value) });
      else setError(t('native.images.notNumber', 'The longest edge is a number of pixels.'));
    },
    onRetry: load,
  };
}

/** "Resize to 2000 px" or "Sent at full size", for the Settings list. */
export function imagesSummary(images: SettingsImagesView): string {
  return images.autoResize
    ? t('native.images.summary.resize', 'Resize to {size} px', { size: String(images.maxDimension) })
    : t('native.images.summary.full', 'Sent at full size');
}
