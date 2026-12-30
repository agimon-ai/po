import { HomePageContent } from '../../components/HomePage';
import { SessionInventory } from './SessionInventory';

export function HomePage(props: Omit<Parameters<typeof HomePageContent>[0], 'SessionInventory'>) {
  return <HomePageContent {...props} SessionInventory={SessionInventory} />;
}
