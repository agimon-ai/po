import { runBrowserCallback, t } from '@agimon-ai/po-core/web';

/** Matches the host's encoded avatar bound. Server signature and size validation remain authoritative. */
const MAX_AVATAR_DATA_URL_LENGTH = 262_144;

/** Only a local file, never a fetched URL. Server-side signature validation remains authoritative. */
export function pickWebAvatar(accountBacked = false): Promise<string | null> {
  return runBrowserCallback<string | null>(({ resolve, reject }) => {
    const input = document.createElement('input');
    input.type = 'file';
    const types = accountBacked
      ? ['image/png', 'image/jpeg', 'image/webp']
      : ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    input.accept = types.join(',');
    input.hidden = true;
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onFocus);
      input.remove();
    };
    // Some browsers never fire `cancel`, and a blocked picker fires nothing; focus returning without a
    // file means no choice, so the form is never left locked waiting for one.
    const onFocus = () =>
      setTimeout(() => {
        if (settled || input.files?.length) return;
        cleanup();
        resolve(null);
      }, 1_000);
    input.addEventListener(
      'cancel',
      () => {
        cleanup();
        resolve(null);
      },
      { once: true },
    );
    input.addEventListener(
      'change',
      () => {
        const file = input.files?.[0];
        cleanup();
        if (!file) {
          resolve(null);
          return;
        }
        if (!types.includes(file.type)) {
          reject(
            new Error(
              accountBacked
                ? t('profile.avatar.unsupportedAccountFormat', 'Choose a PNG, JPEG or WebP image.')
                : t(
                    'profile.avatar.unsupportedFormat',
                    'Choose a PNG, JPEG, GIF or WebP image. SVG images are not supported.',
                  ),
            ),
          );
          return;
        }
        if (
          accountBacked
            ? file.size > 262_144
            : Math.ceil(file.size / 3) * 4 + `data:${file.type};base64,`.length > MAX_AVATAR_DATA_URL_LENGTH
        ) {
          reject(
            new Error(
              accountBacked
                ? t(
                    'cloudSettings.profile.sizeError',
                    'This image exceeds the upload size limit. Choose a smaller image.',
                  )
                : t('profile.avatar.tooLarge', 'Choose a smaller image. The encoded avatar must be at most 256 KiB.'),
            ),
          );
          return;
        }
        const reader = new FileReader();
        reader.onerror = () =>
          reject(new Error(t('profile.avatar.readFailedRetry', 'Could not read the image. Choose another image.')));
        reader.onload = () =>
          typeof reader.result === 'string'
            ? resolve(reader.result)
            : reject(new Error(t('profile.avatar.readFailed', 'Could not read the image.')));
        reader.readAsDataURL(file);
      },
      { once: true },
    );
    document.body.append(input);
    window.addEventListener('focus', onFocus);
    input.click();
    return cleanup;
  });
}
