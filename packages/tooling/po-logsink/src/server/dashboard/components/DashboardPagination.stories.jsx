import { dashboardCopy } from '../locale';
import { pageInfo } from './pageInfo';
import * as styles from './styles';
function Pagination({ offset = 0, count = 25, last = false }) {
  const info = pageInfo('en', dashboardCopy.en, offset, count, {
    startTime: '2026-01-15T12:00:00Z',
    endTime: '2026-01-16T12:00:00Z',
  });
  return (
    <>
      <style>{styles.globalStyles}</style>
      <div className={styles.paginationContainer}>
        <button type="button" disabled={!offset} className={styles.paginationButton}>
          Previous
        </button>
        <span className={styles.pageInfo}>
          {info.status}
          <br />
          {info.window}
        </span>
        <button type="button" disabled={last} className={styles.paginationButton}>
          Next
        </button>
      </div>
    </>
  );
}
const meta = { title: 'Logsink/DashboardPagination', component: Pagination, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = {
  render: () => (
    <>
      <Pagination />
      <Pagination offset={25} />
      <Pagination offset={50} count={4} last />
      <Pagination count={0} last />
    </>
  ),
};
export const History = { render: () => <Pagination offset={25} /> };
