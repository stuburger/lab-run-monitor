// The failure surface (decisions.md O15, O16), one spec per instrument the
// README names. Runs are started from the debug view's scenario picker (P7),
// so no simulator restart is needed between specs.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

async function failRun(page: Page, step: string) {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption(step)
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })
  return page.locator(`[data-testid="failure-card"][data-step="${step}"]`)
}

test('an incubator failure shows why, what the instrument reported, and a retry', async ({
  page,
}) => {
  const card = await failRun(page, 'warm_reagent_plate')
  await expect(card).toHaveAttribute('data-action', 'retry')
  await expect(card.getByTestId('failure-detail')).toContainText(
    'chamber did not reach 37.0C',
  )
  await expect(card.getByTestId('failure-code')).toHaveText(
    'SETPOINT_NOT_REACHED',
  )
  for (const key of ['target_c', 'actual_c', 'door_cycles'])
    await expect(
      card.locator(`[data-testid="context-row"][data-key="${key}"]`),
    ).toBeVisible()
})

test('retrying an incubator failure: requested, then dispatched, then history', async ({
  page,
}) => {
  const card = await failRun(page, 'warm_reagent_plate')
  // The engine can dispatch within one 100 ms tick of the 202, so the window
  // between them is too short to catch here (runState.failures.test.ts covers
  // it). Hold the answer instead: while it is in flight the button is
  // disabled, so a second click cannot send a second request.
  await page.route('**/steps/*/retry', async (route) => {
    await new Promise((r) => setTimeout(r, 1_000))
    await route.continue()
  })
  await card.getByTestId('retry-button').click()
  await expect(card.getByTestId('retry-button')).toBeDisabled()
  await expect(card.getByTestId('retry-button')).toHaveText('Requesting…')
  // Then the stream confirms it: the failure is history, attempt 2 runs.
  const history = page.locator(
    '[data-testid="failure-history"][data-step="warm_reagent_plate"][data-attempt="1"]',
  )
  await expect(history).toContainText('retried', { timeout: 10_000 })
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
  await expect(history).toContainText('attempt 2 done')
})

test('a plate reader failure that cannot be retried offers a fault report, not a button', async ({
  page,
}) => {
  const card = await failRun(page, 'read_plate')
  await expect(card).toHaveAttribute('data-action', 'none')
  await expect(card.getByTestId('retry-button')).toHaveCount(0)
  await expect(card).toContainText('will fail the same way')
  await expect(card.getByTestId('copy-report')).toBeVisible()
  await expect(
    card.locator('[data-testid="context-row"][data-key="service_ticket"]'),
  ).toBeVisible()
})

test('a liquid handler failure shows its own context keys, unannounced', async ({
  page,
}) => {
  const card = await failRun(page, 'fill_buffer_plate')
  for (const key of ['channel', 'tip_box', 'wells_remaining'])
    await expect(
      card.locator(`[data-testid="context-row"][data-key="${key}"]`),
    ).toBeVisible()
})

test('clicking a red bar selects its failure card', async ({ page }) => {
  const card = await failRun(page, 'warm_reagent_plate')
  await page
    .locator(
      '[data-testid="bar"][data-step="warm_reagent_plate"][data-attempt="1"]',
    )
    .click()
  await expect(card).toHaveAttribute('data-selected', 'true')
  await expect(card).toBeInViewport()
})

test('a clean run shows no failure surface', async ({ page }) => {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('clean')
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
  await expect(page.getByTestId('failures-panel')).toHaveCount(0)
})
