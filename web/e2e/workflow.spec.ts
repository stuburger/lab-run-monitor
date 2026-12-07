// The workflow above the timeline (decisions.md O19): the definition of what
// is running, each step coloured by its latest attempt, linked to its bars.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

async function failRun(page: Page, step: string) {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption(step)
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })
}
const node = (page: Page, id: string) =>
  page.locator(`[data-testid="workflow-step"][data-step="${id}"]`)
const bar = (page: Page, id: string, attempt = 1) =>
  page.locator(
    `[data-testid="bar"][data-step="${id}"][data-attempt="${attempt}"]`,
  )

test('the workflow is drawn above the timeline, one node per step', async ({
  page,
}) => {
  await failRun(page, 'warm_reagent_plate')
  await expect(page.getByTestId('workflow-step')).toHaveCount(7)
  const wf = await page.getByTestId('workflow').boundingBox()
  const tl = await page.getByTestId('timeline').boundingBox()
  expect(wf!.y).toBeLessThan(tl!.y)
  await expect(node(page, 'warm_reagent_plate')).toHaveAttribute(
    'data-status',
    'failed',
  )
  await expect(node(page, 'fill_sample_plate')).toHaveAttribute(
    'data-status',
    'done',
  )
  await expect(node(page, 'combine')).toHaveAttribute('data-status', 'pending')
})

test('hovering a step lights up its bars; hovering a bar lights up its step', async ({
  page,
}) => {
  await failRun(page, 'warm_reagent_plate')
  await node(page, 'incubate_samples').hover()
  await expect(bar(page, 'incubate_samples')).toHaveAttribute(
    'data-highlighted',
    'true',
  )
  await expect(bar(page, 'fill_sample_plate')).toHaveAttribute(
    'data-highlighted',
    'false',
  )

  await bar(page, 'fill_sample_plate').hover()
  await expect(node(page, 'fill_sample_plate')).toHaveAttribute(
    'data-highlighted',
    'true',
  )
  await expect(node(page, 'incubate_samples')).toHaveAttribute(
    'data-highlighted',
    'false',
  )
})

test('hovering works without the debug view', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('start-run').click()
  await expect(bar(page, 'fill_sample_plate')).toBeVisible({ timeout: 20_000 })
  await node(page, 'fill_sample_plate').hover()
  await expect(bar(page, 'fill_sample_plate')).toHaveAttribute(
    'data-highlighted',
    'true',
  )
})

test('a failure card says what it is holding up', async ({ page }) => {
  await failRun(page, 'warm_reagent_plate')
  const card = page.locator(
    '[data-testid="failure-card"][data-step="warm_reagent_plate"]',
  )
  await expect(card.getByTestId('holding-up')).toHaveText(/combine.*read_plate/)
})
