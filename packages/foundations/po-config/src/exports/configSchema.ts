// Pure validation: importing this subpath never loads the filesystem configuration reader.
export { nonPortableConfigText } from '../services/configPolicy';
export type {
  ConfigAdapterRegistrationOptions,
  PoAdapterSettings,
  PiConfig,
  PiConfigLoadOptions,
  PiConfigPaths,
} from '../types/piConfig';
