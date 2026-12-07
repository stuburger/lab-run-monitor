// Someone arrives at a run that is already in trouble: a reload, a second
// tab, a link from a colleague. The run is in the URL, so the failure and its
// retry are still there (decisions.md O20).
import { expect, test } from '@playwright/test'

test('reloading a blocked run keeps its failure and its retry', async ({
  page,
}) => {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('warm_reagent_plate')
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })
  await expect(page).toHaveURL(/[?&]run=r-\d+/)

  await page.reload()
  await expect(page.getByTestId('run-status')).toContainText('blocked')
  const card = page.locator(
    '[data-testid="failure-card"][data-step="warm_reagent_plate"]',
  )
  await expect(card.getByTestId('failure-code')).toHaveText(
    'SETPOINT_NOT_REACHED',
  )
  await card.getByTestId('retry-button').click()
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
})

test('a second tab opened on the run sees the same failure', async ({
  page,
  context,
}) => {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('read_plate')
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })

  const other = await context.newPage()
  await other.goto(
    page
      .url()
      .replace(/[?&]debug(=[^&]*)?/, '')
      .replace(/\/&/, '/?'),
  )
  await expect(
    other.locator('[data-testid="failure-card"][data-step="read_plate"]'),
  ).toContainText('will fail the same way')
})

test('a link to a run this simulator does not have says so, and stops', async ({
  page,
}) => {
  await page.goto('/?run=r-99999')
  await expect(page.getByTestId('run-status')).toContainText('no run r-99999')
  await expect(page.getByTestId('connection-banner')).toHaveCount(0)
})
