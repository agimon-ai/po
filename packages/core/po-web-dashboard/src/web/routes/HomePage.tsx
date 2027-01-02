import { HomePageContent } from '../components/HomePage';
import { HomeOrganizationChart } from '../features/orgChart/HomeOrganizationChart';
import { SessionInventory } from '../features/session/SessionInventory';
import { useOrgRequest } from '../stores/orgAction';

/** Home joins two features, so it is composed here: features never import each other. */
export function HomePage(props: Omit<Parameters<typeof HomePageContent>[0], 'SessionInventory' | 'OrganizationChart'>) {
  const review = useOrgRequest();
  return (
    <HomePageContent
      key={review.nonce}
      {...props}
      {...review.props}
      SessionInventory={SessionInventory}
      OrganizationChart={HomeOrganizationChart}
    />
  );
}
