// The workflow before a run (decisions.md O21), and the runs rail (O22).
import { expect, test } from '@playwright/test'

test('with no run, the workflow is still drawn, every step pending', async ({
  page,
}) => {
  await page.goto('/')
  const steps = page.getByTestId('workflow-step')
  await expect(steps).toHaveCount(7)
  for (const s of await steps.all())
    await expect(s).toHaveAttribute('data-status', 'pending')
})

test('the rail lists runs newest first and marks the one on screen', async ({
  page,
}) => {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('clean')
  await page.getByTestId('start-run').click()
  await expect(page).toHaveURL(/run=r-\d+/)
  const first = new URL(page.url()).searchParams.get('run')!
  await page.getByTestId('start-run').click()
  await expect(page).not.toHaveURL(new RegExp(`run=${first}(&|$)`))
  const second = new URL(page.url()).searchParams.get('run')!

  const links = page.getByTestId('run-link')
  await expect(links.first()).toHaveAttribute('data-run', second)
  await expect(
    page.locator(`[data-testid="run-link"][data-run="${second}"]`),
  ).toHaveAttribute('data-current', 'true')
  await expect(
    page.locator(`[data-testid="run-link"][data-run="${first}"]`),
  ).toHaveAttribute('data-current', 'false')
})

test('choosing a run in the rail opens it', async ({ page }) => {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption('read_plate')
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })
  const failed = new URL(page.url()).searchParams.get('run')!
  await page.getByTestId('scenario').selectOption('clean')
  await page.getByTestId('start-run').click()
  await expect(page).not.toHaveURL(new RegExp(`run=${failed}(&|$)`))

  await page.locator(`[data-testid="run-link"][data-run="${failed}"]`).click()
  await expect(page).toHaveURL(new RegExp(`run=${failed}(&|$)`))
  await expect(page.getByTestId('run-status')).toContainText(
    `${failed} — blocked`,
  )
  await expect(
    page.locator('[data-testid="failure-card"][data-step="read_plate"]'),
  ).toBeVisible()
})
