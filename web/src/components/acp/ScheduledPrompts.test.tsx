// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";

import { ScheduledPromptRows, SendLaterMenu } from "./ScheduledPrompts";
import { useScheduledPrompts } from "./useScheduledPrompts";

const START = new Date("2026-03-01T10:00:00Z").getTime();
const MINUTE = 60_000;

function renderMenu(retry?: { dueAt: string | null }, reportedResetAt?: string) {
  const save = vi.fn(async (_dueAt: string | null) => true);
  render(
    <SendLaterMenu
      disabled={false}
      pending={false}
      attachments={false}
      save={save}
      retry={retry}
      reportedResetAt={reportedResetAt}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Send options" }));
  return save;
}

function localInput(time: number): string {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * MINUTE).toISOString().slice(0, 16);
}

describe("SendLaterMenu", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("runs a preset from the click and shows the deadline it sends", () => {
    const save = renderMenu();
    act(() => vi.advanceTimersByTime(10 * MINUTE));
    const preset = screen.getByRole("button", { name: /In 15 min/ });
    const due = new Date(START + 25 * MINUTE);
    expect(preset.textContent).toContain(
      due.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
    );
    fireEvent.click(preset);
    expect(save).toHaveBeenCalledWith(due.toISOString());
  });

  it("refuses a picked time that passed while the menu was open", () => {
    const save = renderMenu();
    fireEvent.click(screen.getByRole("button", { name: "Pick a time…" }));
    fireEvent.change(screen.getByLabelText("Send date and time"), {
      target: { value: localInput(START + 2 * MINUTE) },
    });
    // The clock moves past the picked time before the menu's next refresh.
    vi.setSystemTime(START + 3 * MINUTE);
    fireEvent.click(screen.getByRole("button", { name: "Schedule message" }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("Choose a time in the future.");
  });

  it("prefills the picker and saves the exact reported instant on confirmation", async () => {
    const reset = new Date(START + MINUTE + 30_000);
    const save = renderMenu(undefined, reset.toISOString());
    fireEvent.click(screen.getByRole("button", { name: /Use reported reset time/ }));
    expect((screen.getByLabelText("Send date and time") as HTMLInputElement).value).toBe(localInput(reset.getTime()));
    expect(save).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Schedule message" })));
    expect(save).toHaveBeenCalledWith(reset.toISOString());
  });

  it.each([undefined, "unknown", new Date(START).toISOString()])(
    "hides the reported reset shortcut for %s",
    (reportedResetAt) => {
      renderMenu(undefined, reportedResetAt);
      expect(screen.queryByRole("button", { name: /Use reported reset time/ })).toBeNull();
    },
  );

  it("offers only the original save while its outcome is unknown", () => {
    const dueAt = new Date(START - 5 * MINUTE).toISOString();
    const save = renderMenu({ dueAt });
    expect(screen.queryByRole("button", { name: /In 15 min/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hold for later" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Retry saving/ }));
    expect(save).toHaveBeenCalledWith(dueAt);
  });
});

describe("ScheduledPromptRows", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function reviewRows(overrides: Partial<ComponentProps<typeof ScheduledPromptRows>> = {}) {
    const update = vi.fn(async () => "saved" as const);
    const rows = (changes: Partial<ComponentProps<typeof ScheduledPromptRows>> = {}) => (
      <ScheduledPromptRows
        prompts={[{ id: "p", text: "First line\nSecond line", due_at: null }]}
        readAt={START}
        pending={false}
        error=""
        update={update}
        turnActive={false}
        readOnly={false}
        rateLimitParked={false}
        sendingPaused={false}
        {...overrides}
        {...changes}
      />
    );
    const view = render(rows());
    return { update, change: (changes: Parameters<typeof rows>[0]) => view.rerender(rows(changes)) };
  }

  it("opens and closes the full message in a read-only delivery-unconfirmed row", () => {
    reviewRows({
      readOnly: true,
      prompts: [{ id: "p", text: "First line\nSecond line", due_at: null, delivery_started: true }],
    });
    const preview = screen.getByRole("button", { name: /First line/ });
    const text = document.getElementById(preview.getAttribute("aria-controls")!);
    expect(text?.hidden).toBe(true);
    fireEvent.click(preview);
    expect(preview.getAttribute("aria-expanded")).toBe("true");
    expect(text?.textContent).toBe("First line\nSecond line");
    expect(text?.hidden).toBe(false);
    fireEvent.click(preview);
    expect(text?.hidden).toBe(true);
  });

  it("keeps the message on Escape or Keep message, and cancels only on confirmation", async () => {
    const { update } = reviewRows();
    const cancel = screen.getByRole("button", { name: "Cancel", exact: true });
    fireEvent.click(cancel);
    const keep = screen.getByRole("button", { name: "Keep message" });
    expect(document.activeElement).toBe(keep);
    fireEvent.keyDown(keep, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(cancel);
    fireEvent.click(screen.getByRole("button", { name: "Keep message" }));
    expect(update).not.toHaveBeenCalled();

    fireEvent.click(cancel);
    const dialog = within(screen.getByRole("dialog", { name: "Cancel message?" }));
    expect(dialog.getByText("Held")).toBeTruthy();
    expect(dialog.getByText(/First line Second line/)).toBeTruthy();
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Cancel message" })));
    expect(update).toHaveBeenCalledWith({
      action: "cancel",
      expected: { id: "p", text: "First line\nSecond line", due_at: null },
    });
  });

  it.each([
    ["edited", [{ id: "p", text: "Edited elsewhere", due_at: null }]],
    ["started", [{ id: "p", text: "First line\nSecond line", due_at: null, delivery_started: true }]],
    ["removed", []],
  ] as const)("requires a fresh confirmation if the row is %s", (_change, prompts) => {
    const { update, change } = reviewRows();
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    change({ prompts: [...prompts] });
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("status").textContent).toMatch(/changed|no longer/);
    const confirm = dialog.getByRole<HTMLButtonElement>("button", { name: "Cancel message" });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(update).not.toHaveBeenCalled();
  });

  it("skips the cancel POST if a change is first seen by the confirmation read", async () => {
    const expected = { id: "p", text: "Original", due_at: null };
    const changed = { ...expected, due_at: new Date(START + MINUTE).toISOString() };
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json([changed]));
    const { result } = renderHook(() => useScheduledPrompts("session", false));
    await act(async () => {
      expect(await result.current.update({ action: "cancel", expected })).toBe("refused");
    });
    expect(fetch.mock.calls).toEqual([["/api/sessions/session/acp/scheduled-prompts", { cache: "no-store" }]]);
    expect(result.current.prompts).toEqual([changed]);
  });

  function renderRows(deliveryStarted: boolean, rateLimitParked = false, sendingPaused = false, wakePaused = false) {
    const update = vi.fn(async () => "saved" as const);
    render(
      <ScheduledPromptRows
        prompts={[
          {
            id: "p",
            text: "check",
            due_at: rateLimitParked ? new Date(START).toISOString() : null,
            delivery_started: deliveryStarted,
            delivery_attempt: deliveryStarted ? "attempt-1" : undefined,
            automatic_wake_paused: wakePaused,
          },
        ]}
        readAt={START}
        pending={false}
        error=""
        update={update}
        turnActive={false}
        readOnly={false}
        rateLimitParked={rateLimitParked}
        sendingPaused={sendingPaused}
      />,
    );
    return update;
  }

  it("names the usage limit when an overdue message is parked", () => {
    renderRows(false, true);
    expect(screen.getByText("Due · waiting for usage limit reset")).toBeTruthy();
  });

  it("saves an edit against the row seen when editing began, and after a refusal against the row now listed", async () => {
    const update = vi.fn(async () => "refused" as const);
    const rows = (text: string, due_at: string | null) => (
      <ScheduledPromptRows
        prompts={[{ id: "p", text, due_at }]}
        update={update}
        readAt={START}
        pending={false}
        error=""
        turnActive={false}
        readOnly={false}
        rateLimitParked={false}
        sendingPaused={false}
      />
    );
    const view = render(rows("original", null));
    fireEvent.click(screen.getByRole("button", { name: "Edit or reschedule" }));
    fireEvent.change(screen.getByLabelText("Saved message"), { target: { value: "my edit" } });
    const elsewhere = new Date(START + MINUTE).toISOString();
    view.rerender(rows("edited elsewhere", elsewhere));
    const save = { action: "edit", id: "p", text: "my edit", due_at: null };
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
    expect(update).toHaveBeenLastCalledWith({ ...save, expected_text: "original", expected_due_at: null });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
    expect(update).toHaveBeenLastCalledWith({ ...save, expected_text: "edited elsewhere", expected_due_at: elsewhere });
  });

  it("shows that Start is needed when the automatic wake budget is exhausted", () => {
    renderRows(false, true, false, true);
    expect(screen.getByText("Automatic starts paused. Start the session to send.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send now" }).disabled).toBe(true);
  });

  it("sends the action matching the delivery state it shows", () => {
    for (const [started, label, action] of [
      [false, "Send now", "send_now"],
      [true, "Retry send", "retry_send"],
    ] as const) {
      const update = renderRows(started);
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(update).toHaveBeenCalledWith({
        action,
        id: "p",
        ...(started ? { delivery_attempt: "attempt-1" } : { expected_text: "check", expected_due_at: null }),
      });
      cleanup();
    }
  });

  it.each([
    [false, "Send now"],
    [true, "Retry send"],
  ] as const)("pauses delivery while an ordinary Clear is unconfirmed", (started, label) => {
    const update = renderRows(started, false, true);
    const send = screen.getByRole<HTMLButtonElement>("button", { name: label });
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(false);
  });

  it("refuses an edited time in the past", () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    try {
      const update = renderRows(false);
      fireEvent.click(screen.getByRole("button", { name: "Edit or reschedule" }));
      fireEvent.change(screen.getByLabelText("Send date and time"), {
        target: { value: localInput(START - 5 * MINUTE) },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(update).not.toHaveBeenCalled();
      expect(screen.getByRole("alert").textContent).toBe("Choose a time in the future.");
    } finally {
      vi.useRealTimers();
    }
  });
});
