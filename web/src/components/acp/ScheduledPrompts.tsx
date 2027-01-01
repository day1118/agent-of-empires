import { useCallback, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { BUTTON_GHOST_SM, BUTTON_PRIMARY_SM, INPUT, MENU, MENU_ITEM } from "../../lib/surfaces";

import { CancelButton, ConfirmButton, Dialog } from "../Dialog";
import { useConfirmKeys, useDialogFocus } from "../dialogHooks";
import { useOutsideDismiss } from "../useOutsideDismiss";
import { fitTextareaFallback } from "./composerInput";
import {
  futureDeadline,
  matchesCancelTarget,
  refreshClock,
  useNow,
  type ScheduledPrompt,
  type useScheduledPrompts,
} from "./useScheduledPrompts";
import { TRANSCRIPT_COLUMN } from "./transcriptColumn";
import { useCopy } from "./useCopy";

const presets = [
  { minutes: 15, label: "15 min" },
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1 hour" },
  { minutes: 120, label: "2 hours" },
];

function localDateTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function formatTime(date: Date): string {
  return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function SendLaterMenu({
  disabled,
  pending,
  save,
  attachments,
  retry,
}: {
  disabled: boolean;
  pending: boolean;
  save: (dueAt: string | null) => Promise<boolean>;
  attachments: boolean;
  /** An earlier save whose outcome is unknown; only it can be retried. */
  retry?: { dueAt: string | null };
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
          className={`${MENU} absolute bottom-full right-0 z-30 mb-2 w-64`}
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
  invalid,
  scheduleCustom,
}: {
  pending: boolean;
  submit: (dueAt: string | null) => Promise<void>;
  custom: boolean;
  toggleCustom: () => void;
  when: string;
  setWhen: (value: string) => void;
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
  editId,
  editOpen,
  onEdit,
}: ReturnType<typeof useScheduledPrompts> & {
  turnActive: boolean;
  readOnly: boolean;
  rateLimitParked: boolean;
  sendingPaused: boolean;
  editId?: string;
  editOpen?: boolean;
  onEdit: (prompt: ScheduledPrompt) => void;
}) {
  const previewPrefix = useId();
  const [preview, setPreview] = useState<string>();
  const [cancelTarget, setCancelTarget] = useState<ScheduledPrompt>();
  const current = cancelTarget && prompts.find(({ id }) => id === cancelTarget.id);
  const cancelRefusal = !current
    ? "This message is no longer saved."
    : readOnly
      ? "You can no longer cancel messages in this session."
      : cancelTarget && !matchesCancelTarget(current, cancelTarget)
        ? "This message changed. Close this dialog and review it before cancelling."
        : undefined;
  if (!error && prompts.length === 0 && !cancelTarget) return null;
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
          tabIndex={preview ? 0 : undefined}
          className="mb-2 max-h-[min(16rem,30dvh)] overflow-y-auto divide-y divide-surface-700 rounded-lg border border-surface-700 bg-surface-850"
        >
          {prompts.map((prompt) => {
            const editing = editId === prompt.id;
            const expanded = !editing && preview === prompt.id;
            const previewId = `${previewPrefix}-${prompt.id}`;
            const labelId = `${previewId}-label`;
            const toggle = () => setPreview(expanded ? undefined : prompt.id);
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
                <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 md:grid-cols-[auto_minmax(0,1fr)_auto_auto]">
                  <span className="text-xs font-medium text-brand-400 max-md:max-w-36">{status}</span>
                  <span
                    id={labelId}
                    className={`truncate text-meta text-text-secondary max-md:leading-11 ${editing ? "" : "cursor-pointer hover:text-text-primary"}`}
                    onClick={editing ? undefined : toggle}
                  >
                    {prompt.text}
                  </span>
                  {!readOnly && !editing && (
                    <div className="flex flex-wrap items-center gap-1 max-md:col-span-3 max-md:row-start-2">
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
                          disabled={pending || editOpen}
                          onClick={() => onEdit(prompt)}
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className={BUTTON_GHOST_SM}
                        disabled={pending}
                        onClick={() => setCancelTarget(prompt)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {!editing && (
                    <button
                      type="button"
                      className={`${BUTTON_GHOST_SM} col-start-3 row-start-1 min-w-8 px-0! md:col-start-4 max-md:min-w-11`}
                      aria-labelledby={labelId}
                      aria-expanded={expanded}
                      aria-controls={previewId}
                      onClick={toggle}
                    >
                      <ChevronDown className={`size-3.5 ${expanded ? "rotate-180" : ""}`} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <p id={previewId} hidden={!expanded} className="mt-2 text-body whitespace-pre-wrap wrap-anywhere">
                  {expanded && prompt.text}
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {cancelTarget && (
        <CancelScheduledMessage
          target={cancelTarget}
          refusal={cancelRefusal}
          pending={pending}
          onKeep={() => setCancelTarget(undefined)}
          onConfirm={() => {
            if (cancelRefusal || pending) return;
            setCancelTarget(undefined);
            void update({ action: "cancel", expected: cancelTarget });
          }}
        />
      )}
    </div>
  );
}

export function ScheduledPromptEditor({
  id,
  original,
  current,
  interruption,
  pending,
  update,
  onClose,
}: {
  id?: string;
  original: ScheduledPrompt;
  current?: ScheduledPrompt;
  interruption?: string;
  pending: boolean;
  update: ReturnType<typeof useScheduledPrompts>["update"];
  onClose: () => void;
}) {
  const [text, setText] = useState(original.text);
  const [when, setWhen] = useState(() => localDateTime(original.due_at));
  const [invalid, setInvalid] = useState("");
  const [refused, setRefused] = useState(false);
  const [copied, copy] = useCopy();
  const focusEditor = useCallback((field: HTMLTextAreaElement | null) => {
    if (!field) return;
    fitTextareaFallback(field);
    field.focus();
  }, []);

  async function save() {
    if (!current || interruption) return;
    const expected = refused ? current : original;
    const deadline: { dueAt: string | null } | { error: string } =
      when === localDateTime(expected.due_at)
        ? { dueAt: expected.due_at }
        : when
          ? futureDeadline(when, Date.now())
          : { dueAt: null };
    if ("error" in deadline) {
      setInvalid(deadline.error);
      return;
    }
    const result = await update({
      action: "edit",
      id: original.id,
      text,
      due_at: deadline.dueAt,
      expected_text: expected.text,
      expected_due_at: expected.due_at,
    });
    if (result === "saved") onClose();
    else if (result === "refused") setRefused(true);
  }

  return (
    <section id={id} aria-label="Saved message editor" className={`${TRANSCRIPT_COLUMN} mb-2 grid gap-2 max-md:px-3`}>
      {interruption && (
        <p role="status" className="text-meta text-status-warning-text">
          {interruption} Your edits are below so you can copy them.
        </p>
      )}
      <textarea
        ref={focusEditor}
        className={`${INPUT} field-sizing-content min-h-20 max-h-[clamp(5rem,22dvh,12rem)] resize-none`}
        rows={3}
        aria-label="Saved message"
        readOnly={Boolean(interruption)}
        disabled={pending && !interruption}
        value={text}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.stopPropagation();
        }}
        onInput={(event) => fitTextareaFallback(event.currentTarget)}
        onChange={(event) => setText(event.target.value)}
      />
      {interruption ? (
        <div className="flex items-center gap-2">
          <button type="button" className={BUTTON_PRIMARY_SM} onClick={() => void copy(text)}>
            {copied ? "Copied" : "Copy edits"}
          </button>
          <button type="button" className={BUTTON_GHOST_SM} onClick={onClose}>
            Dismiss
          </button>
        </div>
      ) : (
        <>
          <input
            type="datetime-local"
            className={INPUT}
            aria-label="Send date and time"
            disabled={pending}
            value={when}
            onChange={(event) => {
              setWhen(event.target.value);
              setInvalid("");
            }}
          />
          {invalid && (
            <p role="alert" className="text-xs text-status-error">
              {invalid}
            </p>
          )}
          <span className="text-xs text-text-dim">Leave the time blank to hold the message.</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={BUTTON_PRIMARY_SM}
              disabled={pending || !text.trim()}
              onClick={() => void save()}
            >
              Save changes
            </button>
            <button type="button" className={BUTTON_GHOST_SM} disabled={pending} onClick={onClose}>
              Discard changes
            </button>
          </div>
        </>
      )}
    </section>
  );
}

const CANCEL_EXCERPT_LENGTH = 180;

function CancelScheduledMessage({
  target,
  refusal,
  pending,
  onKeep,
  onConfirm,
}: {
  target: ScheduledPrompt;
  refusal?: string;
  pending: boolean;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useFocusTrap(() => dialog.current);
  useDialogFocus(keep);
  useConfirmKeys(onKeep, onKeep);
  return createPortal(
    <Dialog
      id="cancel-scheduled-message"
      rootRef={dialog}
      title="Cancel message?"
      onDismiss={onKeep}
      answersEscape
      noBareShortcuts
      footer={
        <>
          <CancelButton buttonRef={keep} onClick={onKeep} label="Keep message" />
          <ConfirmButton onClick={onConfirm} disabled={pending || Boolean(refusal)} tone="danger">
            Cancel message
          </ConfirmButton>
        </>
      }
    >
      <p className="text-meta text-text-secondary">
        {target.due_at ? `Scheduled for ${formatTime(new Date(target.due_at))}` : "Held"}
      </p>
      <p className="mt-2 text-body whitespace-pre-wrap wrap-anywhere">
        {target.text.length > CANCEL_EXCERPT_LENGTH ? `${target.text.slice(0, CANCEL_EXCERPT_LENGTH)}…` : target.text}
      </p>
      {target.delivery_started && (
        <p className="mt-3 text-meta text-text-secondary">
          Delivery was unconfirmed. Cancelling removes the saved message. It may already have reached the agent.
        </p>
      )}
      {refusal && (
        <p role="status" className="mt-3 text-meta text-status-warning-text">
          {refusal}
        </p>
      )}
    </Dialog>,
    document.body,
  );
}
