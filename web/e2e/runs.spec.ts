// The workflow before a run (decisions.md O21), and the runs rail (O22).
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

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

// Answers that arrive after the person has moved to another run belong to the
// run they were asked for (code review F9 #4, #5).
test.describe('answers that arrive after switching runs', () => {
  /** Start an incubator failure and wait for that run, not the previous one, to block. */
  async function blockedRun(page: Page): Promise<string> {
    const before = new URL(page.url()).searchParams.get('run')
    await page.getByTestId('scenario').selectOption('warm_reagent_plate')
    await page.getByTestId('start-run').click()
    await expect
      .poll(() => new URL(page.url()).searchParams.get('run'))
      .not.toBe(before)
    const id = new URL(page.url()).searchParams.get('run')!
    await expect(page.getByTestId('run-status')).toContainText(
      `${id} — blocked`,
      { timeout: 45_000 },
    )
    return id
  }

  test("a retry's answer stays with the run it was sent for", async ({
    page,
  }) => {
    await page.goto('/?debug')
    const a = await blockedRun(page)
    const b = await blockedRun(page)
    await page.locator(`[data-testid="run-link"][data-run="${a}"]`).click()
    await expect(page.getByTestId('run-status')).toContainText(`${a} — blocked`)

    // Hold the 202 until after the switch.
    await page.route('**/steps/*/retry', async (route) => {
      await new Promise((r) => setTimeout(r, 1_500))
      await route.continue()
    })
    await page.getByTestId('retry-button').click()
    await page.locator(`[data-testid="run-link"][data-run="${b}"]`).click()
    await expect(page.getByTestId('run-status')).toContainText(`${b} — blocked`)
    await page.waitForTimeout(2_500)

    const card = page.locator(
      '[data-testid="failure-card"][data-step="warm_reagent_plate"]',
    )
    await expect(card).toHaveAttribute('data-action', 'retry')
    await expect(card.getByTestId('retry-button')).toBeEnabled()
  })

  test('a late "no such run" does not close the run opened since', async ({
    page,
    request,
  }) => {
    const created = await request.post('http://localhost:5002/runs', {
      data: { fail_step: '' },
    })
    const { id } = (await created.json()) as { id: string }
    await page.route('**/runs/r-99999', async (route) => {
      await new Promise((r) => setTimeout(r, 1_500))
      await route.fulfill({ status: 404, body: '{"error":"no such run"}' })
    })
    await page.goto('/?run=r-99999')
    await page.locator(`[data-testid="run-link"][data-run="${id}"]`).click()
    await page.waitForTimeout(2_500)
    await expect(page).toHaveURL(new RegExp(`run=${id}(&|$)`))
    await expect(page.getByTestId('run-status')).toContainText(id)
  })
})

// Starting a run the simulator refuses (code review F9 #7).
test('a run the simulator will not create says so', async ({ page }) => {
  await page.route('**/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: '{"error":"unknown_step","message":"fail_step must be a step of the workflow."}',
    })
  })
  await page.goto('/')
  await page.getByTestId('start-run').click()
  await expect(page.getByTestId('start-error')).toContainText(
    'Could not start a run',
  )
  await expect(page.getByTestId('run-status')).toHaveText('no run')
})

// Opening a run that has already started shows the snapshot: each step's
// latest attempt. What came before it (a failure that was retried) is not
// replayed, so the screen says so (decisions.md O22).
test.describe('a run opened after it started', () => {
  test('says earlier attempts are not shown', async ({ page }) => {
    await page.goto('/?debug')
    await page.getByTestId('scenario').selectOption('clean')
    await page.getByTestId('start-run').click()
    await expect(page).toHaveURL(/run=r-\d+/)
    await expect(page.getByTestId('joined-note')).toHaveCount(0)
    await page.reload()
    await expect(page.getByTestId('joined-note')).toContainText(
      'latest attempt of each step',
    )
  })

  test('a run started on this page has no note', async ({ page }) => {
    await page.goto('/?run=r-1')
    await page.getByTestId('start-run').click()
    await expect(page.getByTestId('run-status')).not.toContainText('r-1 —')
    await expect(page.getByTestId('joined-note')).toHaveCount(0)
  })
})
