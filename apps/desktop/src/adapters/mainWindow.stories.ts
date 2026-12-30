import { startingScreen } from '../services/startupRecovery';
import { startupPreview } from './startupPreview';

export const meta = {
  title: 'Desktop/Startup background',
  tags: ['style-system', 'po-desktop', 'native-html'],
};
export default meta;

const backgroundPreview = () => startupPreview(startingScreen(0));

export const Playground = { render: backgroundPreview };
export const MinimumWindow = {
  parameters: { viewport: { width: 900, height: 600 } },
  render: backgroundPreview,
};
