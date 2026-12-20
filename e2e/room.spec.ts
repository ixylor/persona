import { test, expect } from '@playwright/test';

test('fake room supports interrupt, automatic and manual failover, PTT, and end', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await expect(page.getByText('FAKE', { exact: true })).toBeVisible();
  // Session routes need the per-session token, which only the create response carries.
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith('/persona/sessions') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  const grant: unknown = await (await created).json();
  if (typeof grant !== 'object' || grant === null || !('client_token' in grant))
    throw new Error('Session grant has no client_token');
  const token = String(grant.client_token);
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'live');
  // The greeting is still a partial caption while the avatar speaks; partials are shown but
  // kept out of the screen-reader log until final, so wait on the visible transcript area.
  await expect(page.locator('.psdk-turns')).toContainText('Hello!');
  await page.locator('.psdk-controls').getByRole('button', { name: 'Interrupt' }).click();
  await expect(page.getByRole('log', { name: 'Transcript' })).toContainText('(interrupted)');
  await page.getByRole('button', { name: 'Simulate provider failure' }).click();
  await expect(page.getByText('Switching to Tavus…')).toBeVisible();
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'live');
  await expect(page.getByRole('log', { name: 'Transcript' })).toContainText('(interrupted)');
  await page.locator('.psdk-controls').getByRole('button', { name: 'Switch provider' }).click();
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'live');
  await page.locator('.psdk-controls').getByRole('button', { name: 'Use push to talk' }).click();
  await page.getByRole('button', { name: 'Hold to talk' }).dispatchEvent('pointerdown');
  await page.getByRole('button', { name: 'Hold to talk' }).dispatchEvent('pointerup');
  const id = await page.getByTestId('session-id').textContent();
  await page.locator('.psdk-controls').getByRole('button', { name: 'End', exact: true }).click();
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'ended');
  const unauthorized = await request.get(`/persona/sessions/${id}`);
  expect(unauthorized.status()).toBe(401);
  const response = await request.get(`/persona/sessions/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body: unknown = await response.json();
  expect(body).toEqual(expect.objectContaining({ status: 'ended' }));
});

type FakeSpeak = (text: string, options?: { final?: boolean; id?: string }) => void;

test('push to talk holds every word until release, then sends one turn and gets one reply', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByText('FAKE', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'live');
  const log = page.getByRole('log', { name: 'Transcript' });
  await expect(log).toContainText('Hello!');
  // Holds start only once the server confirmed push to talk (the mic stays muted until then).
  const confirmed = page.waitForResponse(
    (response) => response.url().endsWith('/turn') && response.request().method() === 'POST',
  );
  await page.locator('.psdk-controls').getByRole('button', { name: 'Use push to talk' }).click();
  await confirmed;
  // Space must reach the page, not activate the focused toggle button.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  const speak = (text: string) =>
    page.evaluate((said) => {
      const hook = (window as unknown as { __psdkFakeSpeak?: FakeSpeak }).__psdkFakeSpeak;
      if (!hook) throw new Error('Fake speech hook missing');
      hook(said, { final: true });
    }, text);

  await page.keyboard.down('Space');
  await expect(page.getByRole('button', { name: 'Hold to talk' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await speak('Hello there');
  // A pause the provider would treat as the end of the user's turn.
  await page.waitForTimeout(1500);
  await speak('how are you');
  const caption = page.getByRole('status', { name: 'Push to talk' });
  await expect(caption).toContainText('Hello there how are you');
  await page.waitForTimeout(1000);
  await expect(log).not.toContainText('You said');
  await expect(log.locator('p', { hasText: 'You:' })).toHaveCount(0);

  await page.keyboard.up('Space');
  await expect(log.locator('p', { hasText: 'You:' })).toHaveText(['You: Hello there how are you']);
  // The reply comes from the server's brain, admitted only by the push-to-talk commit.
  // The reply streams as a partial caption first (outside the screen-reader log until final).
  const turns = page.locator('.psdk-turns');
  await expect(turns).toContainText('You said: "Hello there how are you". Thanks for sharing', {
    timeout: 15000,
  });
  await page.waitForTimeout(1000);
  await expect(turns.locator('p', { hasText: 'You said' })).toHaveCount(1);
  await expect(log.locator('p', { hasText: 'You:' })).toHaveCount(1);
  await page.locator('.psdk-controls').getByRole('button', { name: 'End', exact: true }).click();
  await expect(page.locator('.psdk-room')).toHaveAttribute('data-state', 'ended');
});
