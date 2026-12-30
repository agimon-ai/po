import { crewPortrait } from '@agimon-ai/po-web-dashboard/core';
import { Image, type ImageSourcePropType } from 'react-native';

import miraBody from '../../assets/po-avatars/mira-body.png';
import miraFace from '../../assets/po-avatars/mira-face.png';
import mothBody from '../../assets/po-avatars/moth-body.png';
import mothFace from '../../assets/po-avatars/moth-face.png';
import pipBody from '../../assets/po-avatars/pip-body.png';
import pipFace from '../../assets/po-avatars/pip-face.png';
import poBody from '../../assets/po-avatars/po-body.png';
import poFace from '../../assets/po-avatars/po-face.png';
import tuckBody from '../../assets/po-avatars/tuck-body.png';
import tuckFace from '../../assets/po-avatars/tuck-face.png';

const art: Record<string, { face: ImageSourcePropType; body: ImageSourcePropType }> = {
  Po: { face: poFace, body: poBody },
  Moth: { face: mothFace, body: mothBody },
  Tuck: { face: tuckFace, body: tuckBody },
  Pip: { face: pipFace, body: pipBody },
  Mira: { face: miraFace, body: miraBody },
};

export function crewArt(alias?: string) {
  const { name } = crewPortrait(alias, 'face');
  return { name, ...(art[name] ?? art.Po!) };
}

export function crewFace(alias?: string, custom?: string) {
  return custom || Image.resolveAssetSource(crewArt(alias).face)?.uri;
}
