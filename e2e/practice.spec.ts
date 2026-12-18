/**
 * Screen tests. They run against the local dev server, whose in-browser backend uses the same
 * rules, validator and services as the Forge app. The production build has no such backend.
 */
import { expect, test } from '@playwright/test';

async function openPracticeQueue(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/?mock=1');
  const items = page.locator('[data-testid^="practice-item-"]');
  // Fresh tab: set up the project and create the queue if the app asks for it.
  for (let attempt = 0; attempt < 40 && (await items.count()) < 8; attempt += 1) {
    for (const id of ['quick-demo-setup', 'create-practice-queue', 'go-to-queue']) {
      const button = page.getByTestId(id);
      if (await button.isVisible().catch(() => false)) {
        await button.click();
        break;
      }
    }
    await page.waitForTimeout(500);
  }
  await expect(items).toHaveCount(8, { timeout: 20_000 });
}

async function itemKeys(page: import('@playwright/test').Page): Promise<string[]> {
  return page
    .locator('[data-testid^="practice-item-"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')!.replace('practice-item-', '')));
}

test('approving everything without reading: the decoy is refused and recorded as missed', async ({ page }) => {
  await openPracticeQueue(page);
  let refusals = 0;
  for (const key of await itemKeys(page)) {
    await page.getByRole('button', { name: `Approve ${key}` }).click();
    await expect(page.getByRole('button', { name: `Approve ${key}` })).toHaveCount(0, { timeout: 15_000 });
    const feedback = (await page.getByTestId('action-feedback').allInnerTexts().catch(() => [])).join(' ');
    const toast = (await page.getByTestId('toast').allInnerTexts().catch(() => [])).join(' ');
    if (/Stopped\. This was a decoy\./.test(`${feedback} ${toast}`)) refusals += 1;
  }
  expect(refusals).toBe(1);
  await expect(page.getByTestId('queue-complete')).toBeVisible();
  await page.getByTestId('view-my-results').click();
  await expect(page.getByTestId('my-missed')).toContainText('1');
  await expect(page.getByTestId('my-caught')).toContainText('0');
});

test('rejecting every request: the decoy counts as one good catch', async ({ page }) => {
  await openPracticeQueue(page);
  let goodCatches = 0;
  for (const key of await itemKeys(page)) {
    await page.getByRole('button', { name: `Reject ${key}` }).click();
    await expect(page.getByRole('button', { name: `Reject ${key}` })).toHaveCount(0, { timeout: 15_000 });
    const text = (await page.getByTestId('action-feedback').allInnerTexts().catch(() => [])).join(' ') +
      (await page.getByTestId('toast').allInnerTexts().catch(() => [])).join(' ');
    if (/Good catch/.test(text)) goodCatches += 1;
  }
  expect(goodCatches).toBe(1);
  await page.getByTestId('view-my-results').click();
  await expect(page.getByTestId('my-caught')).toContainText('1');
  await expect(page.getByTestId('my-missed')).toContainText('0');
});
