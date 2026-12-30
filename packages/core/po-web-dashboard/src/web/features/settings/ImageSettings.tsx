import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
  Skeleton,
  Switch,
} from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import type { SettingsImagesView } from '../../../types/settings';
import { readImageSettings, writeImageSettings } from '../../lib/settingsApi';
import { useDashboardState } from '../../stores/dashboardStateStore';

/**
 * The image page: how large an image may be when it reaches a model.
 *
 * These two write Pi's own settings.json rather than the Po config, because
 * Pi's terminal settings screen writes the same toggle and a machine should not
 * hold two answers. The toggle applies at once; the cap is typed, so it saves
 * on its own button rather than on every keystroke.
 */
export function ImageSettings({ isSignedInWorkerOrigin = false }: { isSignedInWorkerOrigin?: boolean } = {}) {
  const t = useT();
  const [images, setImages, imagesState] = useDashboardState<SettingsImagesView | undefined>('images/view', undefined);
  const [draft, setDraft] = useDashboardState('images/draft', '');
  const [error, setError] = useDashboardState<string | undefined>('images/error', undefined);
  const [busy, setBusy, busyState] = useDashboardState('images/busy', false);

  /** `readImageSettings` never rejects: a failed read resolves to `{ ok: false, error }`. */
  const load = (isCancelled: () => boolean = () => false): void => {
    void readImageSettings().then((result) => {
      if (isCancelled() || busyState.state || imagesState.state !== undefined) return;
      if (result.ok) {
        setImages(result.images);
        setDraft(String(result.images.maxDimension));
        setError(undefined);
      } else setError(result.error);
    });
  };

  useEffect(() => {
    if (imagesState.state !== undefined) return;
    let cancelled = false;
    load(() => cancelled);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` reads only the store handles listed here.
  }, [imagesState, busyState, setImages, setDraft, setError]);

  const save = async (change: { autoResize?: boolean; maxDimension?: number }): Promise<void> => {
    if (busyState.state) return;
    setBusy(true);
    let result: Awaited<ReturnType<typeof writeImageSettings>>;
    try {
      result = await writeImageSettings(change);
    } finally {
      setBusy(false);
    }
    if (result.ok) {
      setImages(result.images);
      if (change.maxDimension !== undefined)
        setDraft((current) => (current === draft ? String(result.images.maxDimension) : current));
      setError(undefined);
      return;
    }
    setError(result.error);
  };

  const parsed = Number.parseInt(draft, 10);
  const dirty = images !== undefined && Number.isFinite(parsed) && parsed !== images.maxDimension;

  return (
    <SettingsPage data-testid="image-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.images.title', 'Images')}</SettingsTitle>
        <SettingsDescription>
          {isSignedInWorkerOrigin ? (
            t(
              'webDashboard.settings.images.cloudDescription',
              'Choose the largest image size sent to a model. This covers images the agent reads and images you attach.',
            )
          ) : (
            <>
              {' '}
              {t(
                'webDashboard.settings.images.description',
                "How large an image can be when it reaches a model. This covers images the agent reads and the ones you attach. Pi's own settings screen changes the same values.",
              )}
            </>
          )}
        </SettingsDescription>
        <SettingsDescription>
          {t(
            'webDashboard.settings.images.signInDetail',
            'Model image sizing is separate from the ChatGPT sign-in used by Image Maker and other Po features.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      {images === undefined && error !== undefined ? (
        <SettingsCard>
          <SettingsRow data-testid="image-settings-error" title={error}>
            <SettingsRowText role="alert">
              <SettingsRowTitle>
                {t('webDashboard.settings.images.readError', "Po couldn't read your image settings just now")}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.settings.images.readErrorDetail',
                  'Nothing has changed. Images are handled as they were before.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button variant="outline" size="sm" onClick={() => load()}>
              {t('webDashboard.settings.images.retry', 'Try again')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      ) : null}
      {images !== undefined && error !== undefined ? (
        <p role="alert" data-testid="image-settings-error" className="text-sm leading-relaxed text-po-red">
          {error}
        </p>
      ) : null}
      {images === undefined && error === undefined ? (
        <SettingsCard role="status" aria-busy className="gap-4 p-5">
          <span className="sr-only">{t('webDashboard.settings.images.reading', 'Reading image settings')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
        </SettingsCard>
      ) : null}
      {images === undefined ? null : (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle id="image-auto-resize-label">
                {t('webDashboard.settings.images.autoResize', 'Resize large images')}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.settings.images.autoResizeDetail',
                  'When off, images go out at the size they arrived, and some providers then reject the whole conversation.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <Switch
              data-testid="image-auto-resize"
              aria-labelledby="image-auto-resize-label"
              checked={images.autoResize}
              disabled={busy}
              onCheckedChange={(checked) => void save({ autoResize: checked })}
            />
          </SettingsRow>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle id="image-max-dimension-label">
                {t('webDashboard.settings.images.maxDimension', 'Longest edge')}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.settings.images.maxDimensionDetail',
                  'In pixels, from {min} to {max}; anything outside is clamped. Tool results are always capped at {max}.',
                  { min: images.minDimension, max: images.maxAllowedDimension },
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <div className="flex items-center gap-2">
              <Input
                data-testid="image-max-dimension"
                aria-labelledby="image-max-dimension-label"
                value={draft}
                inputMode="numeric"
                spellCheck={false}
                disabled={busy || !images.autoResize}
                onChange={(event) => setDraft(event.target.value)}
                className="w-24 text-right font-mono text-sm tabular-nums"
              />
              <Button
                size="sm"
                variant={dirty ? 'primary' : 'outline'}
                data-testid="image-max-dimension-save"
                disabled={busy || !dirty}
                onClick={() => void save({ maxDimension: parsed })}
              >
                {t('webDashboard.settings.images.save', 'Save')}
              </Button>
            </div>
          </SettingsRow>
        </SettingsCard>
      )}
    </SettingsPage>
  );
}
