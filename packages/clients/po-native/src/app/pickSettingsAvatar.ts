import { t } from '@agimon-ai/po-core/native';
import { PROFILE_ICON_MAX_DATA_URL_LENGTH } from '@agimon-ai/po-core/profileIdentity';

/** Device-only selection. The settings panel owns the subsequent host-local upload. */
export async function pickSettingsAvatar(): Promise<string | null> {
  const { launchImageLibraryAsync } = await import('expo-image-picker');
  const result = await launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: false,
    allowsEditing: true,
    aspect: [1, 1],
    base64: true,
    quality: 0.8,
  });
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (!asset?.base64) throw new Error(t('native.avatar.unreadable', 'Could not read the image. Choose another image.'));
  if (asset.base64.length + 'data:image/jpeg;base64,'.length > PROFILE_ICON_MAX_DATA_URL_LENGTH)
    throw new Error(t('native.avatar.tooLarge', 'Choose a smaller image. The encoded avatar must be at most 256 KiB.'));
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(asset.base64))
    throw new Error(t('native.avatar.unreadable', 'Could not read the image. Choose another image.'));
  // Do not trust a filename or declared MIME type. No SVG or remote URI crosses the panel boundary.
  const prefix = atob(asset.base64.slice(0, 32));
  const starts = (...bytes: number[]) => bytes.every((byte, index) => prefix.charCodeAt(index) === byte);
  const mime = starts(137, 80, 78, 71, 13, 10, 26, 10)
    ? 'image/png'
    : starts(255, 216, 255)
      ? 'image/jpeg'
      : prefix.startsWith('GIF8')
        ? 'image/gif'
        : prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP'
          ? 'image/webp'
          : undefined;
  if (!mime) throw new Error(t('native.avatar.type', 'Choose a PNG, JPEG, GIF or WebP image.'));
  const avatar = `data:${mime};base64,${asset.base64}`;
  if (avatar.length > PROFILE_ICON_MAX_DATA_URL_LENGTH)
    throw new Error(t('native.avatar.tooLarge', 'Choose a smaller image. The encoded avatar must be at most 256 KiB.'));
  return avatar;
}
