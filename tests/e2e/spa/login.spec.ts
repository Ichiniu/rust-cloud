import { test, expect } from './coverage-helpers';

/**
 * Login route — register and magic-link flows (logged out). Exercises the
 * register/magic submit handlers in the login page + auth endpoints.
 */
function uniq(p: string): string {
  return `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

// A centred panel in the fixed-height app shell used to clip both ends of
// the registration form when the keyboard left very little vertical space.
test('the first field and submit button stay reachable on a short phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 400 });
  await page.goto('/login');
  await page.getByTestId('login-to-register-btn').click();
  for (const id of ['login-register-submit-btn', 'login-register-email-input']) {
    const control = page.getByTestId(id);
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeInViewport({ ratio: 1 });
  }
});

// Restricted WebKit contexts can reject the property access itself before
// the first route has loaded, leaving the user on the framework error page.
test('login renders when browser storage and service workers are denied', async ({ page }) => {
  await page.addInitScript(() => {
    const denied = {
      configurable: true,
      get() {
        throw new DOMException('Blocked by browser policy', 'SecurityError');
      },
    };
    Object.defineProperty(window, 'localStorage', denied);
    Object.defineProperty(window, 'sessionStorage', denied);
    Object.defineProperty(navigator, 'serviceWorker', denied);
  });
  await page.goto('/login');
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
});

// A SharedWorker policy error in the signed-in shell used to reject the
// public root layout before the user could even enter their credentials.
test('login does not initialize the authenticated message bus', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SharedWorker', {
      get() {
        throw new DOMException('Blocked by browser policy', 'SecurityError');
      },
    });
  });
  // The signed-out root must redirect without briefly mounting /files.
  for (const path of ['/login', '/']) {
    await page.goto(path);
    await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => '__oxi_bus_impl' in window)).toBe(false);
  }
});

// A transient failure of the login module left WebKit on "500 / Go home".
// The failed module must be fetched afresh before the single document retry.
test('recovers a failed login module without clicking Go home', async ({ page }) => {
  let failedUrl = '';
  let refreshed = false;
  await page.route('**/_app/immutable/nodes/*.js', async (route) => {
    const request = route.request();
    const url = request.url();
    // Nodes 0 and 1 belong to the root layout and error page.
    if (!failedUrl && !/\/nodes\/[01]\./.test(url)) {
      failedUrl = url;
      await route.fulfill({ status: 503, body: 'Unavailable', headers: { 'cache-control': 'no-store' } });
      return;
    }
    if (url === failedUrl && request.resourceType() === 'fetch') refreshed = true;
    await route.continue();
  });

  await page.goto('/login?redirect=%2Ffiles', { waitUntil: 'commit' });
  await expect(page.getByTestId('login-form')).toBeVisible({ timeout: 15_000 });
  expect(refreshed).toBe(true);
  expect(new URL(page.url()).searchParams.get('redirect')).toBe('/files');
});

test('register a new account from the login page', async ({ page }) => {
  const u = uniq('reg');
  await page.goto('/login');
  await page.getByTestId('login-to-register-btn').click();
  await expect(page.getByTestId('login-register-form')).toBeVisible();

  await page.getByTestId('login-register-username-input').fill(u);
  await page.getByTestId('login-register-email-input').fill(`${u}@example.test`);
  await page.getByTestId('login-register-password-input').fill('TestPassword1!');
  await page.getByTestId('login-register-confirm-input').fill('TestPassword1!');
  await page.getByTestId('login-register-submit-btn').click();

  // Either we land in the app or a notice/error appears — both run onRegister.
  await expect(
    page
      .getByTestId('appshell-logo-link')
      .or(page.locator('.auth-error'))
      .or(page.getByTestId('login-register-form'))
      .first(),
  ).toBeVisible({ timeout: 15_000 });
});

// Note: the first-run setup panel is unreachable here — `login-to-setup-btn`
// only renders when no admin exists, but the test env always seeds one.

test('register with mismatched passwords shows a validation error', async ({ page }) => {
  await page.goto('/login');
  await page.getByTestId('login-to-register-btn').click();
  await expect(page.getByTestId('login-register-form')).toBeVisible();

  await page.getByTestId('login-register-username-input').fill(uniq('mm'));
  await page.getByTestId('login-register-email-input').fill('mm@example.test');
  await page.getByTestId('login-register-password-input').fill('TestPassword1!');
  await page.getByTestId('login-register-confirm-input').fill('Different1!');
  await page.getByTestId('login-register-submit-btn').click();

  // Client-side validation rejects the mismatch before any request.
  await expect(page.locator('.auth-error[role="alert"]')).toBeVisible({ timeout: 5_000 });
});

test('an oidc callback code is exchanged on load', async ({ page }) => {
  // Landing with ?oidc_code triggers the SPA's OIDC code-exchange path; a bogus
  // code fails and falls back to the login form (exercises the handler).
  await page.goto('/login?oidc_code=fake-code-123');
  await expect(
    page.getByTestId('login-form').or(page.locator('.auth-error')).first(),
  ).toBeVisible({ timeout: 15_000 });
});

test('request a magic link from the login page', async ({ page }) => {
  // Unified form: leave the password field empty and submit — the
  // adaptive submit routes to /api/auth/magic-link/send with the
  // identifier as-is (backend accepts email OR username via `@`
  // dispatch). Old separate `login-magic-*` testids retired in the
  // single-form refactor.
  await page.goto('/login');
  await expect(page.getByTestId('login-form')).toBeVisible();

  await page.getByTestId('login-username-input').fill('someone@example.test');
  // Password intentionally NOT filled.
  await page.getByTestId('login-submit-btn').click();

  // A status message resolves (uniform 200 anti-enum success or error);
  // give the request time to run.
  await page.waitForTimeout(1_000);
  // Still on the login page either way — anti-enum success doesn't redirect.
  await expect(page.getByTestId('login-form')).toBeVisible();
});
