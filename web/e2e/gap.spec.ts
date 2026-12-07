// A reconnect asks for events the buffer no longer holds (decisions.md O3,
// O10). The simulator is running with SOCKET_KILL_MS, SOCKET_REJECT_MS and a
// tiny REPLAY_BUFFER_SIZE. See scripts/check-gap.sh.
import { expect, test } from '@playwright/test'

test('a resume the buffer cannot serve is admitted, then repaired from the snapshot', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('clean')
  await page.getByTestId('start-run').click()

  // The server says so with a gap frame, and the screen keeps it (O3).
  await expect(page.getByTestId('gap-line').first()).toBeVisible({
    timeout: 60_000,
  })
  const banner = page.getByTestId('connection-banner')
  await expect(banner).toHaveAttribute('data-status', 'gap')

  // The snapshot refetch draws the ends the gap hid (O10).
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 90_000,
  })
  const drawn = await page
    .getByTestId('bar')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-status')))
  expect(drawn, 'a step the gap hid was never drawn').toHaveLength(7)
  expect(
    drawn.every((s) => s === 'done'),
    'a bar the gap hid never ended',
  ).toBe(true)

  // The loss is permanent, so the banner still says part of the run is missing.
  await expect(banner).toHaveAttribute('data-status', 'gap')
})
