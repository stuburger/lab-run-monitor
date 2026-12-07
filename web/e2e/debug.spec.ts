// The debug view (decisions.md O17) and choosing a run's failure from the
// browser (P7). Against a live simulator with default settings.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

async function startScenario(page: Page, scenario: string) {
  await page.goto('/?debug')
  await page.getByTestId('scenario').selectOption(scenario)
  await page.getByTestId('start-run').click()
}

test('without debug, there is no scenario picker and no event log', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByTestId('start-run')).toBeVisible()
  await expect(page.getByTestId('scenario')).toHaveCount(0)
  await expect(page.getByTestId('event-log')).toHaveCount(0)
})

test('the debug toggle shows the event log and remembers the choice', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByTestId('debug-toggle').click()
  await expect(page.getByTestId('event-log')).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('event-log')).toBeVisible()
  await page.getByTestId('debug-toggle').click()
  await expect(page.getByTestId('event-log')).toHaveCount(0)
})

test('a run started as "plate reader fails" fails read_plate and blocks', async ({
  page,
}) => {
  await startScenario(page, 'read_plate')
  await expect(page.getByTestId('run-status')).toContainText('blocked', {
    timeout: 45_000,
  })
  await expect(
    page.locator(
      '[data-testid="bar"][data-step="read_plate"][data-attempt="1"]',
    ),
  ).toHaveAttribute('data-status', 'failed')
})

test('a run started as "clean" completes', async ({ page }) => {
  await startScenario(page, 'clean')
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
})

test('the event log lists every event the run produced, in seq order', async ({
  page,
}) => {
  await startScenario(page, 'clean')
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
  const seqs = await page
    .getByTestId('event-line')
    .evaluateAll((ns) => ns.map((n) => Number(n.getAttribute('data-seq'))))
  expect(seqs.length).toBeGreaterThan(0)
  expect(seqs).toEqual(seqs.map((_, i) => i + 1))
})

test('hovering a bar highlights its log lines, and a line its bar', async ({
  page,
}) => {
  await startScenario(page, 'clean')
  await expect(page.getByTestId('run-status')).toContainText('completed', {
    timeout: 45_000,
  })
  const bar = page.locator(
    '[data-testid="bar"][data-step="combine"][data-attempt="1"]',
  )
  await bar.hover()
  const lit = page.locator(
    '[data-testid="event-line"][data-highlighted="true"]',
  )
  await expect(lit).not.toHaveCount(0)
  for (const k of await lit.evaluateAll((ns) =>
    ns.map((n) => n.getAttribute('data-k')),
  ))
    expect(k).toBe('combine#1')

  await page
    .locator('[data-testid="event-line"][data-k="read_plate#1"]')
    .first()
    .hover()
  await expect(
    page.locator(
      '[data-testid="bar"][data-step="read_plate"][data-attempt="1"]',
    ),
  ).toHaveAttribute('data-highlighted', 'true')
  await expect(bar).toHaveAttribute('data-highlighted', 'false')
})
