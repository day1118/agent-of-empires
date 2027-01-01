import { test, expect } from "./helpers/mockedTest";
import {
  agentMessageChunk,
  mockAcpSession,
  openStructuredSession,
  toolCallStarted,
  waitForComposerConnected,
} from "./helpers/acpMock";
import { mockSessionsList } from "./helpers/sessions";
import { openMobileSidebar } from "./helpers/sidebar";
import { iPhone13 } from "./helpers/viewports";

// On phones the composer folds away behind a handle that stays tappable in both states.
test.use(iPhone13);

test.describe("mobile conversation chrome collapse", () => {
  test("opens for reading and keeps the draft when leaving Compose", async ({ page }) => {
    const mock = await mockAcpSession(page, {
      title: "story-collapse",
      initialEvents: [
        toolCallStarted({ id: "read-file", name: "Read src/nav.ts", kind: "read", args_preview: "{}" }),
        agentMessageChunk("hello from the agent"),
      ],
    });
    await openStructuredSession(page, mock);
    const read = page.getByTestId("acp-viewport");
    const write = page.getByRole("button", { name: "Write a message" });
    const draft = page.getByRole("textbox").first();
    await expect(read.getByText("hello from the agent")).toBeVisible();
    await expect(draft).toBeHidden();
    await expect(read.getByText("Read src/nav.ts")).toBeHidden();
    await read.getByText("Activity", { exact: true }).click();
    await expect(read.getByText("Read src/nav.ts")).toBeVisible();

    await write.tap();
    await waitForComposerConnected(page);
    await expect(draft).toBeFocused();
    await expect(read).toBeHidden();

    await draft.fill("half-written prompt");
    await page.getByRole("button", { name: "Conversation", exact: true }).tap();
    await expect(read).toBeVisible();
    await expect(draft).toBeHidden();
    await write.tap();
    await expect(draft).toHaveValue("half-written prompt");
    await page.getByRole("button", { name: "Send message", exact: true }).tap();
    await expect.poll(() => mock.promptBodies.map((b) => b.text)).toContain("half-written prompt");
    await page.getByRole("button", { name: "Conversation", exact: true }).tap();
    await expect(read).toBeVisible();
  });

  test("switching from Compose opens the next session for reading and keeps the first draft", async ({ page }) => {
    const mock = await mockAcpSession(page, {
      sessionId: "read-first-a",
      initialEvents: [agentMessageChunk("Transcript for reading")],
    });
    await mockSessionsList(page, () =>
      ["read-first-a", "read-first-b"].map((id) => ({
        id,
        title: id,
        view: "structured",
        acp_worker_state: "running",
      })),
    );
    await openStructuredSession(page, mock);
    const write = page.getByRole("button", { name: "Write a message" });
    const draft = page.getByRole("textbox").first();
    await write.tap();
    await draft.fill("draft for the first session");

    const selectSession = async (id: string) => {
      await openMobileSidebar(page);
      await page.getByTestId("sidebar-session-row").filter({ hasText: id }).tap();
      await expect(page).toHaveURL(new RegExp(`/session/${id}$`));
      await expect(write).toBeVisible();
      await expect(draft).toBeHidden();
      await expect(page.locator("textarea:focus")).toHaveCount(0);
    };
    await selectSession("read-first-b");
    await selectSession("read-first-a");
    await write.tap();
    await expect(draft).toHaveValue("draft for the first session");
  });

  // #6136: with a long branch the open menu stays inside the viewport (it floats over the composer by design) and its last item is reachable.
  test("the header's ⋯ menu stays on screen and scrolls Sign out into view for a long branch (#6136)", async ({
    page,
  }) => {
    const mock = await mockAcpSession(page, {
      title: "story-menu",
      initialEvents: [agentMessageChunk("hello from the agent")],
      sessionFields: { branch: "feat/lifecycle-primitives-for-background-tasks-workflows-and-wakeups" },
    });
    // Registered after the mock so it wins; "Sign out" renders only when login is required.
    await page.route("**/api/login/status*", (r) =>
      r.fulfill({ json: { required: true, authenticated: true, elevated: true, elevated_until_secs: 600 } }),
    );
    await openStructuredSession(page, mock);

    await page.locator("header").getByRole("button", { name: "More options" }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();

    const viewport = page.viewportSize()!;
    const menuBox = (await menu.boundingBox())!;
    expect
      .soft(menuBox.y + menuBox.height, `menu bottom (viewport ${viewport.height})`)
      .toBeLessThanOrEqual(viewport.height);
    expect.soft(menuBox.x, "menu left edge").toBeGreaterThanOrEqual(0);
    expect
      .soft(menuBox.x + menuBox.width, `menu right edge (viewport ${viewport.width})`)
      .toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const signOut = menu.getByRole("menuitem", { name: "Sign out" });
    await signOut.scrollIntoViewIfNeeded();
    await expect(signOut).toBeVisible();
    const itemBox = (await signOut.boundingBox())!;
    expect.soft(itemBox.y, "Sign out top").toBeGreaterThanOrEqual(0);
    expect
      .soft(itemBox.y + itemBox.height, `Sign out bottom (viewport ${viewport.height})`)
      .toBeLessThanOrEqual(viewport.height);
    expect.soft(itemBox.x + itemBox.width, "Sign out right edge").toBeLessThanOrEqual(viewport.width);
  });
});
