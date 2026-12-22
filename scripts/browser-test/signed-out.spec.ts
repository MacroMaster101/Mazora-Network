import { expect, test } from "@playwright/test";

const PAGES = ["/", "/store", "/players", "/events", "/forums", "/gallery", "/news", "/rules", "/staff", "/vote", "/login", "/register"];

for (const path of PAGES) {
  test(`${path} renders on its own, with its own fonts and no errors`, async ({ page, baseURL }) => {
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // Covers Content-Security-Policy violations and hydration mismatches too.
      if (message.type() === "error") problems.push(`${message.text()} ${message.location().url}`);
    });
    const fontHosts = new Set<string>();
    page.on("request", (request) => {
      if (request.resourceType() === "font" || request.url().includes("fonts.g")) fontHosts.add(new URL(request.url()).origin);
    });

    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-security-policy"]).toContain("script-src");
    await expect(page.locator("h1").first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect([...fontHosts]).toEqual([baseURL]);
    expect(problems).toEqual([]);
  });
}

test("members' and staff pages send a visitor to sign in", async ({ page, request }) => {
  for (const path of ["/dashboard", "/admin", "/admin/users"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(307);
    expect(response.headers().location, path).toMatch(/^\/login\?next=/);
  }
  await page.goto("/admin");
  await expect(page.locator("form.auth-login-form")).toBeVisible();
});

test("the sign-in form names what is missing instead of submitting", async ({ page }) => {
  await page.goto("/login");
  const form = page.locator("form.auth-login-form");
  await form.locator('button[type="submit"]').click();
  await expect(form.locator("#identifier")).toHaveAttribute("aria-invalid", "true");
  await expect(form.locator("#identifier")).toBeFocused();
});

test("a saved cart survives a reload, and a visitor cannot send it as an order", async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem("mz_cart")) {
      localStorage.setItem("mz_cart", JSON.stringify([{ slug: "made-up-rank", name: "Made-up rank", price: 5, accent: "emerald", qty: 2 }]));
    }
  });
  await page.goto("/cart");
  await expect(page).toHaveURL(/\/store/);
  const drawer = page.getByRole("dialog", { name: /cart/i });
  await expect(drawer).toContainText("Made-up rank");
  await page.reload();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("mz_cart")!)[0].qty)).toBe(2);
  await expect(page.locator('form.store-request-form button[type="submit"]:enabled')).toHaveCount(0);
});

test("the cart takes keyboard focus, keeps it, and gives it back", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("mz_cart", JSON.stringify([{ slug: "made-up-rank", name: "Made-up rank", price: 5, accent: "emerald", qty: 2 }]));
  });
  await page.goto("/store");
  const opener = page.getByRole("button", { name: /^Open cart with 2 items/ }).first();
  await opener.focus();
  await page.keyboard.press("Enter");

  const drawer = page.getByRole("dialog", { name: /cart/i });
  const close = drawer.getByRole("button", { name: "Close cart" });
  await expect(close).toBeFocused();
  await expect(drawer.getByRole("link", { name: "Made-up rank" })).toHaveCount(1);

  const focusInside = () => drawer.evaluate((element) => element.contains(document.activeElement));
  await page.keyboard.press("Shift+Tab");
  expect(await focusInside()).toBe(true);
  await expect(close).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press("Tab");
    expect(await focusInside()).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the machine endpoints refuse a caller without credentials", async ({ request }) => {
  for (const name of ["security-alerts", "cleanup-unconfirmed", "cleanup-audit-logs"]) {
    expect((await request.get(`/api/cron/${name}`)).status(), name).toBeGreaterThanOrEqual(401);
  }
  const unsigned = await request.post("/api/discord/interactions", { data: { type: 1 } });
  expect(unsigned.status()).toBeGreaterThanOrEqual(401);
});
