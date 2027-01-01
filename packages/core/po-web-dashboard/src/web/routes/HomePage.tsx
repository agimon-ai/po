import { HomePageContent } from '../components/HomePage';
import { HomeOrganizationChart } from '../features/orgChart/HomeOrganizationChart';
import { SessionInventory } from '../features/session/SessionInventory';

/** Home joins two features, so it is composed here: features never import each other. */
export function HomePage(props: Omit<Parameters<typeof HomePageContent>[0], 'SessionInventory' | 'OrganizationChart'>) {
  return <HomePageContent {...props} SessionInventory={SessionInventory} OrganizationChart={HomeOrganizationChart} />;
}
