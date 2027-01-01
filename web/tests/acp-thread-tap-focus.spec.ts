import { test, expect } from "./helpers/mockedTest";
import { openPhoneCompose } from "./helpers/phoneViews";
import { mockStructuredSessionApis, openStructuredViewFor } from "./helpers/structuredSessionMocks";
import { devices, type Page } from "@playwright/test";

test.use({ ...devices["iPhone 13"] });

const SESSION_ID = "sess-acp-tap";
const TITLE = "acp-tap";

async function setup(page: Page) {
  await mockStructuredSessionApis(page, { id: SESSION_ID, title: TITLE, projectPath: "/tmp/acp-tap" });
}

const openStructuredSession = (page: Page) => openStructuredViewFor(page, TITLE);

test.describe("Structured-view transcript tap does not open the keyboard", () => {
  test("tapping the transcript leaves Compose closed; Write a message focuses the input", async ({ page }) => {
    await setup(page);
    await openStructuredSession(page);

    const composer = page.getByPlaceholder(/Send a message/);
    await expect(composer).toBeHidden();

    // Tapping an empty area of the transcript must NOT move focus into the
    // composer (so the soft keyboard stays closed).
    await page.getByTestId("acp-viewport").click({ position: { x: 8, y: 8 } });
    await expect(composer).not.toBeFocused();

    await expect(composer).toBeHidden();
    await openPhoneCompose(page);
    await expect(composer).toBeFocused();
  });
});
