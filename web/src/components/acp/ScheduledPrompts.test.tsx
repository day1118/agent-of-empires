// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import { ScheduledPromptRows, SendLaterMenu } from "./ScheduledPrompts";

const START = new Date("2026-03-01T10:00:00Z").getTime();
const MINUTE = 60_000;

type Reset = { resets_at: string; kind: string };

function renderMenu(
  retry?: { dueAt: string | null },
  parkedLimit?: { resets_at: string | null; kind: string },
  quotaResets?: Reset[],
) {
  const save = vi.fn(async (_dueAt: string | null) => true);
  render(
    <SendLaterMenu
      disabled={false}
      pending={false}
      attachments={false}
      save={save}
      retry={retry}
      parkedLimit={parkedLimit && { status: "Usage limit reached", ...parkedLimit }}
      quotaResets={quotaResets}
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

  it.each([
    ["five_hour", "After 5h reset"],
    ["seven_day_sonnet", "After weekly Sonnet reset"],
    ["rate_limit", "After reset"],
  ])("shows the scheduled time for %s and saves it in one click", async (kind, label) => {
    const resets_at = new Date(START + MINUTE + 30_000).toISOString();
    const due = new Date(START + 2 * MINUTE + 30_000);
    const time = due.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const save = renderMenu(undefined, { resets_at, kind });
    const option = screen.getByRole("button", { name: `${label} ${time}` });
    await act(async () => fireEvent.click(option));
    expect(save).toHaveBeenCalledExactlyOnceWith(due.toISOString());
  });

  const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
  const fiveHour = { kind: "five_hour", resets_at: at(60) };
  const weekly = { kind: "seven_day", resets_at: at(6 * 24 * 60) };
  it.each([
    ["not limited", undefined, [fiveHour, weekly], ["After 5h reset", "After weekly reset"]],
    ["a passed window", undefined, [{ ...fiveHour, resets_at: at(-1) }, weekly], ["After weekly reset"]],
    ["no report", undefined, undefined, []],
    ["5h limit", fiveHour, [fiveHour, weekly], ["After 5h reset", "After weekly reset"]],
    ["weekly limit", weekly, [fiveHour, weekly], ["After weekly reset"]],
    ["unnamed limit", { kind: "codex", resets_at: at(60.5) }, [fiveHour], ["After 5h reset"]],
    ["unknown limit", { kind: "codex", resets_at: at(90) }, [fiveHour, weekly], ["After reset", "After weekly reset"]],
    ["limit without a reset", { kind: "codex", resets_at: null }, [fiveHour, weekly], []],
    ["spend limit", { kind: "billing_error", resets_at: at(60) }, [fiveHour, weekly], []],
  ])("offers the resets worth waiting for: %s", (_case, limit, known, labels) => {
    renderMenu(undefined, limit, known);
    const options = screen.queryAllByRole("button", { name: /^After / });
    expect(options.map((option) => option.firstChild?.textContent)).toEqual(labels);
  });

  it("dates a reset on another day and saves it a minute later", async () => {
    const save = renderMenu(undefined, undefined, [weekly]);
    const due = new Date(Date.parse(weekly.resets_at) + MINUTE);
    const time = due.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: `After weekly reset ${time}` })));
    expect(save).toHaveBeenCalledExactlyOnceWith(due.toISOString());
  });

  it("hides the reset choice as soon as the reported reset passes", () => {
    renderMenu(undefined, { resets_at: new Date(START + MINUTE).toISOString(), kind: "five_hour" });
    expect(screen.getByRole("button", { name: /After 5h reset/ })).toBeTruthy();
    act(() => vi.advanceTimersByTime(MINUTE));
    expect(screen.queryByRole("button", { name: /After 5h reset/ })).toBeNull();
  });

  it("offers only the original save while its outcome is unknown", () => {
    const dueAt = new Date(START - 5 * MINUTE).toISOString();
    const save = renderMenu({ dueAt }, { resets_at: new Date(START + MINUTE).toISOString(), kind: "five_hour" });
    expect(screen.queryByRole("button", { name: /In 15 min/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hold for later" })).toBeNull();
    expect(screen.queryByRole("button", { name: /After 5h reset/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Retry saving/ }));
    expect(save).toHaveBeenCalledWith(dueAt);
  });
});

describe("ScheduledPromptRows", () => {
  afterEach(cleanup);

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
