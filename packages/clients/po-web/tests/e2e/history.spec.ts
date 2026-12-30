import { expect, test } from '../support/cockpit';

/** One journalled user message in the session transcript. */
const message = (index: number) => ({
  type: 'message',
  id: `j${index}`,
  message: { role: 'user', content: [{ type: 'text', text: `line ${index}` }] },
});

test('pages back through a transcript longer than the attach restores', async ({ page, cockpit }) => {
  // Longer than the hub's restore limit, so the page opens on the tail and the
  // rest exists only in what the hub retained for paging.
  const entries = Array.from({ length: 420 }, (_, index) => message(index));
  cockpit.session.replaceEntries(entries);

  await page.goto(cockpit.sessionUrl);

  const timeline = page.getByTestId('timeline');
  await expect(page.getByText('line 419')).toBeVisible();
  // The virtualized timeline initially renders only the visible end of the restored tail.
  await expect(page.getByText('line 319')).toHaveCount(0);

  // Scrolling to the top asks the hub for the window above, which arrives and
  // is prepended without the reader losing their place at line 320.
  const olderResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/transcript') && response.url().includes('direction=older') && response.status() === 200,
  );
  await timeline.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await olderResponse;
  await expect(page.getByText('line 320')).toBeVisible();

  // Step up across the prepend boundary so the virtualizer mounts line 319 alongside line 320.
  await timeline.evaluate((element) => {
    const step = Math.max(1, Math.min(200, Math.floor(element.clientHeight / 3)));
    element.scrollTop = Math.max(0, element.scrollTop - step);
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await expect(page.getByText('line 319')).toBeVisible();
  await expect(page.getByText('line 320')).toBeVisible();
});

test('stops asking once the transcript has no more above it', async ({ page, cockpit }) => {
  const entries = Array.from({ length: 320 }, (_, index) => message(index));
  cockpit.session.replaceEntries(entries);

  await page.goto(cockpit.sessionUrl);

  const timeline = page.getByTestId('timeline');
  await expect(page.getByText('line 319')).toBeVisible();
  let olderRequests = 0;
  page.on('request', (request) => {
    if (request.url().includes('/transcript') && request.url().includes('direction=older')) {
      olderRequests += 1;
    }
  });

  // Upward wheel input at the top re-arms the edge so each older page is requested in turn.
  await expect(async () => {
    await timeline.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event('scroll', { bubbles: true }));
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
    });
    await expect(page.getByTestId('timeline-history-start')).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  // Scroll back to the top after the final prepend so the virtualizer mounts line 0.
  await timeline.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await expect(page.getByText('line 0')).toBeVisible();

  const requestsAtStart = olderRequests;
  await timeline.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
    element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
  });
  await expect(page.getByTestId('timeline-history-start')).toBeVisible();
  await expect.poll(() => olderRequests).toBe(requestsAtStart);
});
