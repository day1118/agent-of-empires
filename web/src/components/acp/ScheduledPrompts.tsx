import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { QuotaReset, RateLimitInfo } from "../../lib/acpTypes";
import { BUTTON_GHOST_SM, BUTTON_PRIMARY_SM, INPUT, MENU, MENU_ITEM } from "../../lib/surfaces";

import { useOutsideDismiss } from "../useOutsideDismiss";
import { futureDeadline, refreshClock, useNow, type useScheduledPrompts } from "./useScheduledPrompts";
import { TRANSCRIPT_COLUMN } from "./transcriptColumn";

const presets = [
  { minutes: 15, label: "15 min" },
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1 hour" },
  { minutes: 120, label: "2 hours" },
];

const RESET_MARGIN_MS = 60_000;
/** Two reports of one reset can be some seconds apart. */
const SAME_RESET_MS = 60_000;
const windowNames = new Map([
  ["five_hour", "5h"],
  ["seven_day", "weekly"],
  ["seven_day_opus", "weekly Opus"],
  ["seven_day_sonnet", "weekly Sonnet"],
]);

/** The resets worth waiting for: a window that resets before the blocking limit does is no use. */
function upcomingResets(known: QuotaReset[], limit: RateLimitInfo | null | undefined, now: number) {
  let resets = known.map(({ kind, resets_at }) => ({ kind, at: Date.parse(resets_at) }));
  if (limit) {
    const at = Date.parse(limit.resets_at ?? "");
    if (limit.kind === "billing_error" || Number.isNaN(at)) return [];
    const same = resets.find((reset) => Math.abs(reset.at - at) < SAME_RESET_MS);
    const kind = windowNames.has(limit.kind) ? limit.kind : (same?.kind ?? limit.kind);
    const later = resets.filter((reset) => reset.kind !== kind && reset.at - at >= SAME_RESET_MS);
    resets = [{ kind, at }, ...later];
  }
  return resets
    .filter(({ at }) => at > now)
    .map(({ kind, at }) => {
      const name = windowNames.get(kind);
      return { label: name ? `After ${name} reset` : "After reset", at, due: new Date(at + RESET_MARGIN_MS) };
    });
}

function localDateTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatTime(date: Date): string {
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatResetTime(date: Date, now: number): string {
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : formatTime(date);
}

export function SendLaterMenu({
  disabled,
  pending,
  save,
  attachments,
  retry,
  parkedLimit,
  quotaResets,
}: {
  disabled: boolean;
  pending: boolean;
  save: (dueAt: string | null) => Promise<boolean>;
  attachments: boolean;
  /** An earlier save whose outcome is unknown; only it can be retried. */
  retry?: { dueAt: string | null };
  parkedLimit?: RateLimitInfo | null;
  quotaResets?: QuotaReset[];
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const [when, setWhen] = useState("");
  const [invalid, setInvalid] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  function dismiss() {
    setOpen(false);
    setCustom(false);
    setInvalid("");
  }
  function close() {
    dismiss();
    trigger.current?.focus();
  }
  // Safari on iPhone does not focus a tapped button, so there may be no blur to close on.
  useOutsideDismiss(open, [box], (event) => {
    if (event.type !== "keydown") dismiss();
    // A dialog opened over the menu takes Escape for itself.
    else if (!(event.target as Element).closest('[aria-modal="true"]')) close();
  });
  // Or it would be back with the next text.
  if (open && disabled) dismiss();

  async function submit(dueAt: string | null) {
    if (await save(dueAt)) close();
  }

  function scheduleCustom() {
    const deadline = futureDeadline(when, Date.now());
    if ("error" in deadline) {
      refreshClock();
      setInvalid(deadline.error);
      return;
    }
    void submit(deadline.dueAt);
  }

  return (
    <div
      ref={box}
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) dismiss();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`${BUTTON_GHOST_SM} min-w-8 !px-1.5 max-md:min-w-11`}
        disabled={disabled || pending}
        aria-label="Send options"
        aria-expanded={open}
        title={attachments ? "Send later is available for text messages" : "Send options"}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <ChevronDown className="size-4" />
      </button>
      {open && (
        <div
          className={`${MENU} absolute bottom-full right-0 z-30 mb-2 w-72 max-w-[calc(100vw-2rem)]`}
          role="group"
          aria-label="Send later"
          onPointerEnter={refreshClock}
        >
          {retry ? (
            <>
              <p className="px-3 py-2 text-xs text-text-dim">
                The last save may not have finished. Retry it before choosing another time.
              </p>
              <button type="button" className={MENU_ITEM} disabled={pending} onClick={() => void submit(retry.dueAt)}>
                <span>Retry saving</span>
                <span className="ml-auto text-xs text-text-dim">
                  {retry.dueAt ? formatTime(new Date(retry.dueAt)) : "Held"}
                </span>
              </button>
            </>
          ) : (
            <SendLaterChoices
              pending={pending}
              submit={submit}
              custom={custom}
              toggleCustom={() => setCustom(!custom)}
              when={when}
              setWhen={(value) => {
                setWhen(value);
                setInvalid("");
              }}
              parkedLimit={parkedLimit}
              quotaResets={quotaResets}
              invalid={invalid}
              scheduleCustom={scheduleCustom}
            />
          )}
        </div>
      )}
    </div>
  );
}

function SendLaterChoices({
  pending,
  submit,
  custom,
  toggleCustom,
  when,
  setWhen,
  parkedLimit,
  quotaResets = [],
  invalid,
  scheduleCustom,
}: {
  pending: boolean;
  submit: (dueAt: string | null) => Promise<void>;
  custom: boolean;
  toggleCustom: () => void;
  when: string;
  setWhen: (value: string) => void;
  parkedLimit?: RateLimitInfo | null;
  quotaResets?: QuotaReset[];
  invalid: string;
  scheduleCustom: () => void;
}) {
  const now = useNow();

  return (
    <>
      <button type="button" className={MENU_ITEM} disabled={pending} onClick={() => void submit(null)}>
        Hold for later
      </button>
      {presets.map(({ minutes, label }) => {
        // The shown time is the deadline sent, so both come from the same refreshed clock.
        const due = new Date(now + minutes * 60_000);
        return (
          <button
            key={minutes}
            className={MENU_ITEM}
            type="button"
            disabled={pending}
            onClick={() => void submit(due.toISOString())}
          >
            <span>In {label}</span>
            <span className="ml-auto text-xs text-text-dim">{formatTime(due)}</span>
          </button>
        );
      })}
      {upcomingResets(quotaResets, parkedLimit, now).map((reset) => (
        <ResetChoice key={reset.label} {...reset} now={now} pending={pending} submit={submit} />
      ))}
      <button type="button" className={MENU_ITEM} disabled={pending} onClick={toggleCustom}>
        Pick a time…
      </button>
      {custom && (
        <div className="grid gap-2 px-3 py-2">
          <input
            type="datetime-local"
            className={INPUT}
            aria-label="Send date and time"
            value={when}
            onChange={(event) => setWhen(event.target.value)}
          />
          <p className="text-meta text-secondary">This time stays fixed. A usage-limit pause may delay sending.</p>
          {invalid && (
            <p role="alert" className="text-xs text-status-error">
              {invalid}
            </p>
          )}
          <button
            type="button"
            className={BUTTON_PRIMARY_SM}
            disabled={pending || !(new Date(when).getTime() > now)}
            onClick={scheduleCustom}
          >
            Schedule message
          </button>
        </div>
      )}
    </>
  );
}

function ResetChoice({
  label,
  at,
  due,
  now,
  pending,
  submit,
}: {
  label: string;
  at: number;
  due: Date;
  now: number;
  pending: boolean;
  submit: (dueAt: string | null) => Promise<void>;
}) {
  const time = formatResetTime(due, now);

  function schedule() {
    if (at > Date.now()) void submit(due.toISOString());
    else refreshClock();
  }

  return (
    <button
      type="button"
      className={`${MENU_ITEM} whitespace-nowrap`}
      aria-label={`${label} ${time}`}
      disabled={pending}
      onClick={schedule}
    >
      <span>{label}</span>
      <span className="ml-auto text-xs text-text-dim">{time}</span>
    </button>
  );
}

export function ScheduledPromptRows({
  prompts,
  readAt,
  pending,
  error,
  update,
  turnActive,
  readOnly,
  rateLimitParked,
  sendingPaused,
}: ReturnType<typeof useScheduledPrompts> & {
  turnActive: boolean;
  readOnly: boolean;
  rateLimitParked: boolean;
  sendingPaused: boolean;
}) {
  const [edit, setEdit] = useState<{
    id: string;
    text: string;
    when: string;
    expectedText: string;
    expectedDueAt: string | null;
    invalid?: string;
    /** A save was refused, so the next one targets the row as now listed. */
    refused?: boolean;
  }>();
  if (!error && prompts.length === 0) return null;
  return (
    <div className={TRANSCRIPT_COLUMN}>
      {error && (
        <p role="alert" className="px-3 py-1 text-xs text-status-error">
          {error}
        </p>
      )}
      {prompts.length > 0 && (
        <ul
          aria-label="Held and scheduled messages"
          className="mb-2 max-h-[min(16rem,30dvh)] overflow-y-auto divide-y divide-surface-700 rounded-lg border border-surface-700 bg-surface-850"
        >
          {prompts.map((prompt) => {
            const date = prompt.due_at ? new Date(prompt.due_at) : null;
            const wakePaused = "Automatic starts paused. Start the session to send.";
            const status = prompt.delivery_started
              ? "Delivery unconfirmed"
              : !date
                ? "Held for later"
                : date.getTime() > readAt
                  ? `Scheduled for ${formatTime(date)}`
                  : prompt.automatic_wake_paused
                    ? wakePaused
                    : rateLimitParked
                      ? "Due · waiting for usage limit reset"
                      : turnActive
                        ? "Due · waiting for current turn"
                        : "Due · waiting for session";
            return (
              <li key={prompt.id} className="px-3 py-2">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-xs font-medium text-brand-400">{status}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-text-secondary" title={prompt.text}>
                    {prompt.text}
                  </span>
                  {!readOnly && (
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        className={BUTTON_GHOST_SM}
                        disabled={pending || sendingPaused || prompt.automatic_wake_paused}
                        title={
                          prompt.automatic_wake_paused
                            ? wakePaused
                            : prompt.delivery_started
                              ? "Check the conversation before retrying delivery"
                              : undefined
                        }
                        onClick={() =>
                          void update(
                            prompt.delivery_started
                              ? { action: "retry_send", id: prompt.id, delivery_attempt: prompt.delivery_attempt }
                              : {
                                  action: "send_now",
                                  id: prompt.id,
                                  expected_text: prompt.text,
                                  expected_due_at: prompt.due_at,
                                },
                          )
                        }
                      >
                        {prompt.delivery_started ? "Retry send" : "Send now"}
                      </button>
                      {!prompt.delivery_started && (
                        <button
                          type="button"
                          className={BUTTON_GHOST_SM}
                          disabled={pending}
                          onClick={() =>
                            setEdit({
                              id: prompt.id,
                              text: prompt.text,
                              when: localDateTime(prompt.due_at),
                              expectedText: prompt.text,
                              expectedDueAt: prompt.due_at,
                            })
                          }
                        >
                          Edit or reschedule
                        </button>
                      )}
                      <button
                        type="button"
                        className={BUTTON_GHOST_SM}
                        disabled={pending}
                        onClick={() => void update({ action: "cancel", id: prompt.id })}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
                {edit?.id === prompt.id && !readOnly && !prompt.delivery_started && (
                  <div className="mt-2 grid gap-2">
                    <textarea
                      className={INPUT}
                      aria-label="Saved message"
                      disabled={pending}
                      value={edit.text}
                      onChange={(event) => setEdit({ ...edit, text: event.target.value })}
                    />
                    <input
                      type="datetime-local"
                      className={INPUT}
                      aria-label="Send date and time"
                      disabled={pending}
                      value={edit.when}
                      onChange={(event) => setEdit({ ...edit, when: event.target.value, invalid: undefined })}
                    />
                    {edit.invalid && (
                      <p role="alert" className="text-xs text-status-error">
                        {edit.invalid}
                      </p>
                    )}
                    <span className="text-xs text-text-dim">Leave the time blank to hold the message.</span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className={BUTTON_PRIMARY_SM}
                        disabled={pending || !edit.text.trim()}
                        onClick={async () => {
                          const expectedText = edit.refused ? prompt.text : edit.expectedText;
                          const expectedDueAt = edit.refused ? prompt.due_at : edit.expectedDueAt;
                          let due_at = expectedDueAt;
                          if (edit.when !== localDateTime(expectedDueAt)) {
                            const deadline = edit.when ? futureDeadline(edit.when, Date.now()) : { dueAt: null };
                            if ("error" in deadline) {
                              setEdit({ ...edit, invalid: deadline.error });
                              return;
                            }
                            due_at = deadline.dueAt;
                          }
                          const result = await update({
                            action: "edit",
                            id: prompt.id,
                            text: edit.text,
                            due_at,
                            expected_text: expectedText,
                            expected_due_at: expectedDueAt,
                          });
                          if (result === "saved") setEdit(undefined);
                          else if (result === "refused")
                            setEdit((open) => (open?.id === prompt.id ? { ...open, refused: true } : open));
                        }}
                      >
                        Save changes
                      </button>
                      <button type="button" className={BUTTON_GHOST_SM} onClick={() => setEdit(undefined)}>
                        Close
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
