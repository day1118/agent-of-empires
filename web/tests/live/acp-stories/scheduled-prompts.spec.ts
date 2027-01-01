import { randomUUID } from "node:crypto";
import { test, expect } from "../../helpers/liveTest";
import {
  HOLD,
  chunk,
  endTurn,
  openStructuredView,
  postAcp,
  releaseTurn,
  replayFrames,
  replayJson,
  script,
  startAcpSession,
} from "../../helpers/acp";

test("a held message survives restart and waits for the active turn", async ({ page, spawnServe }, testInfo) => {
  const { serve, sessionId } = await startAcpSession(spawnServe, {
    title: "held-follow-up",
    fakeAcpScript: script(endTurn(chunk("Working on first turn"), HOLD), endTurn(chunk("Follow-up done"))),
  });
  const box = await openStructuredView(page, serve, sessionId);
  await box.fill("Held follow-up");
  await page.getByRole("button", { name: "Send options" }).click();
  await page.getByRole("button", { name: "Hold for later" }).click();
  await expect(page.getByText("Held for later", { exact: true })).toBeVisible();
  await expect(box).toHaveValue("");

  await box.fill("Scheduled example");
  await page.getByRole("button", { name: "Send options" }).click();
  await page.getByRole("button", { name: /In 15 min/ }).click();
  const rows = page.getByRole("list", { name: "Held and scheduled messages" }).getByRole("listitem");
  const scheduled = rows.filter({ hasText: "Scheduled example" });
  await expect(scheduled.getByText(/^Scheduled for /)).toBeVisible();
  await expect(rows.first()).toContainText("Scheduled example");
  const preview = scheduled.getByRole("button", { name: "Scheduled example" });
  await preview.press("Enter");
  await expect(preview).toHaveAttribute("aria-expanded", "true");
  await preview.press("Space");
  await expect(preview).toHaveAttribute("aria-expanded", "false");
  const held = rows.getByRole("button", { name: "Held follow-up", exact: true });
  await held.click();
  await box.fill("Unsent draft");
  await scheduled.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox", { name: "Saved message" }).fill("Updated scheduled example");
  await page.getByLabel("Send date and time").fill("");
  await expect(rows.first()).toContainText("Scheduled example");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(box).toHaveValue("Unsent draft");
  await expect(box).toBeFocused();
  await expect(rows.first()).toContainText("Held follow-up");
  await expect(held).toHaveAttribute("aria-expanded", "true");
  const edited = page.getByRole("listitem").filter({ hasText: "Updated scheduled example" });
  await expect(edited).toBeVisible();
  await edited.getByRole("button", { name: "Cancel", exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "Cancel message?" });
  await expect(confirm.getByRole("button", { name: "Keep message" })).toBeFocused();
  await testInfo.attach("Cancel a scheduled message", {
    body: await page.screenshot({ animations: "disabled" }),
    contentType: "image/png",
  });
  await confirm.getByRole("button", { name: "Cancel message", exact: true }).click();
  await expect(edited).toHaveCount(0);

  await page.goto("about:blank");
  await serve.restart();
  await openStructuredView(page, serve, sessionId, "Start first turn");
  await expect(page.getByText("Working on first turn")).toBeVisible();
  await expect(page.getByText("Held for later", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Send now", exact: true }).click();
  await expect(page.getByText("Due · waiting for current turn", { exact: true })).toBeVisible();
  expect(await replayJson(serve.baseUrl, sessionId)).not.toContain("Held follow-up");

  await page.goto("about:blank");
  releaseTurn(serve);
  await expect.poll(() => replayJson(serve.baseUrl, sessionId)).toContain("Follow-up done");
  const frames = (await replayFrames(serve.baseUrl, sessionId)) as { event?: { UserPromptSent?: { text?: string } } }[];
  expect(frames.filter((frame) => frame.event?.UserPromptSent?.text === "Held follow-up")).toHaveLength(1);
});

for (const device of ["desktop", "phone"] as const) {
  test.describe(`saved message editor on ${device}`, () => {
    if (device === "phone") test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

    test("preserves the draft and recovers an interrupted edit", async ({ page, spawnServe }, info) => {
      const { serve, sessionId } = await startAcpSession(spawnServe, {
        title: "Review saved messages",
        fakeAcpScript: {
          ...script(endTurn(chunk("Working on this now"), HOLD)),
          promptCapabilities: { embeddedContext: true },
        },
      });
      const capture = async (name: string) => {
        await info.attach(`${device} - ${name}`, {
          body: await page.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        });
      };
      const id = randomUUID();
      const text = [
        "Review the release notes before publishing.",
        "Check the install instructions and confirm the sample commands still work.",
        "Summarize anything that needs a follow-up.",
        "Leave the draft ready for a final review.",
      ].join("\n\n");
      for (const message of [
        { id, text },
        { id: randomUUID(), text: "Check the documentation links" },
      ]) {
        const saved = await postAcp(serve.baseUrl, sessionId, "/scheduled-prompts", {
          action: "create",
          due_at: null,
          ...message,
        });
        expect(saved.ok).toBe(true);
      }
      await openStructuredView(page, serve, sessionId);
      const box = page.locator("[data-session-composer] textarea");
      const row = page.getByRole("listitem").filter({ hasText: "Review the release notes" });
      const toggle = row.getByRole("button", { name: /Review the release notes/ });
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await capture("collapsed rows");
      await row.getByText(/Review the release notes/).click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await capture("expanded long row");
      await toggle.click();

      await box.fill("Unsent draft");
      const attachment = {
        name: "draft.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Unsent attachment"),
      };
      await page.locator('input[type="file"]').setInputFiles(attachment);
      await expect(page.getByText("draft.txt", { exact: true })).toBeVisible();
      await row.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "Saved message" });
      await expect(editor).toBeFocused();
      await expect(row.getByRole("button")).toHaveCount(0);
      await expect(box).not.toBeInViewport();
      await capture("editing while idle");
      await editor.fill("Edit in progress");
      await editor.press("End");
      await editor.press("Enter");
      await expect(editor).toHaveValue("Edit in progress\n");
      await page.getByRole("button", { name: "Discard changes" }).click();
      await expect(box).toHaveValue("Unsent draft");
      await expect(box).toBeFocused();
      await expect(page.getByText("draft.txt", { exact: true })).toBeVisible();

      const started = await postAcp(serve.baseUrl, sessionId, "/prompt", {
        prompt_id: randomUUID(),
        text: "Start work",
      });
      expect(started.ok).toBe(true);
      await expect(page.getByText("Working on this now")).toBeVisible();
      await row.getByRole("button", { name: "Edit", exact: true }).click();
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      await expect(stop).toHaveCount(1);
      await expect(stop).toBeEnabled();
      await capture("editing while working");
      await stop.click();
      await expect(stop).toBeHidden({ timeout: 15_000 });
      await editor.fill("Keep these edits");
      expect((await postAcp(serve.baseUrl, sessionId, "/scheduled-prompts", { action: "cancel", id })).ok).toBe(true);
      await expect(page.getByText(/This message is no longer saved/)).toBeVisible();
      await expect(editor).toHaveValue("Keep these edits");
      await expect(page.getByRole("button", { name: "Copy edits" })).toBeVisible();
      await expect(box).toHaveValue("Unsent draft");
      await expect(box).toBeInViewport();
    });
  });
}

test("an overdue message respects a durable Stop and sends after an explicit start", async ({ spawnServe }) => {
  const { serve, sessionId } = await startAcpSession(spawnServe, {
    title: "stopped-scheduled-follow-up",
    fakeAcpScript: script(
      endTurn(chunk("Working on ordinary follow-up"), HOLD),
      endTurn(chunk("Overdue follow-up done")),
    ),
  });
  const acp = `${serve.baseUrl}/api/sessions/${sessionId}/acp`;
  const id = randomUUID();
  const ordinary = await postAcp(serve.baseUrl, sessionId, "/prompt", { prompt_id: id, text: "Ordinary follow-up" });
  expect(ordinary.ok).toBe(true);
  await expect.poll(() => replayJson(serve.baseUrl, sessionId)).toContain("Working on ordinary follow-up");
  expect((await fetch(acp, { method: "DELETE" })).status).toBe(204);
  releaseTurn(serve);
  const text = "Overdue follow-up";
  const create = {
    action: "create",
    id,
    text,
    due_at: new Date(0).toISOString(),
  };
  const saved = await postAcp(serve.baseUrl, sessionId, "/scheduled-prompts", create);
  expect(saved.ok).toBe(true);
  // A Retry send for a row whose delivery never started is a stale click.
  const retry = await postAcp(serve.baseUrl, sessionId, "/scheduled-prompts", { action: "retry_send", id });
  expect(retry.status).toBe(409);
  expect(retry.headers.get("aoe-error-code")).toBe("stale_target");

  await serve.restart();
  const pending = await fetch(`${acp}/scheduled-prompts`);
  expect(await pending.json()).toMatchObject([{ id, text }]);
  expect(await replayJson(serve.baseUrl, sessionId)).not.toContain(text);

  const start = await fetch(`${serve.baseUrl}/api/sessions/${sessionId}/start`, { method: "POST" });
  expect(start.ok).toBe(true);
  await expect.poll(() => replayJson(serve.baseUrl, sessionId), { timeout: 15_000 }).toContain(text);
  await expect.poll(async () => (await fetch(`${acp}/scheduled-prompts`)).json()).toEqual([]);

  await serve.restart();
  const replayedSave = await postAcp(serve.baseUrl, sessionId, "/scheduled-prompts", { ...create, retry: true });
  expect(replayedSave.ok).toBe(true);
  expect(await replayedSave.json()).toEqual([]);
  const frames = (await replayFrames(serve.baseUrl, sessionId)) as {
    event?: { UserPromptSent?: { text?: string; prompt_id?: string } };
  }[];
  expect(frames.flatMap(({ event }) => (event?.UserPromptSent ? [event.UserPromptSent] : []))).toEqual([
    expect.objectContaining({ text: "Ordinary follow-up", prompt_id: id }),
    expect.objectContaining({ text }),
  ]);
  expect(frames.filter(({ event }) => event?.UserPromptSent?.prompt_id === id)).toHaveLength(1);
});
