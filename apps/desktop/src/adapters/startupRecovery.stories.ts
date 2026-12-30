import type { StartupScreen } from '../services/startupPage';
import {
  DEGRADED_RETRYING_SCREEN,
  DEGRADED_SCREEN,
  SAFE_MODE_FAILED_SCREEN,
  SAFE_MODE_OFFER_SCREEN,
  safeModeStartingScreen,
  startingScreen,
} from '../services/startupRecovery';
import { startupPreview } from './startupPreview';

export const meta = {
  title: 'Desktop/Startup recovery',
  tags: ['style-system', 'mockup', 'po-desktop', 'native-html'],
};
export default meta;

const story = (screen: StartupScreen) => ({ render: () => startupPreview(screen) });

export const Playground = story(startingScreen(1));
export const Degraded = story(DEGRADED_SCREEN);
export const DegradedRetrying = story(DEGRADED_RETRYING_SCREEN);
export const SafeModeOffer = story(SAFE_MODE_OFFER_SCREEN);
export const SafeModeStarting = story(safeModeStartingScreen(0));
export const SafeModeFailed = story(SAFE_MODE_FAILED_SCREEN);
/** The tallest state at the smallest window the app allows. */
export const MinimumWindow = {
  parameters: { viewport: { width: 900, height: 600 } },
  ...story(SAFE_MODE_OFFER_SCREEN),
};
