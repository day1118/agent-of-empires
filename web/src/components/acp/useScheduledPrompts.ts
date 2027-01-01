import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export interface ScheduledPrompt {
  id: string;
  text: string;
  due_at: string | null;
  delivery_started?: boolean;
  delivery_attempt?: string;
  automatic_wake_paused?: boolean;
}

type UpdateResult = "saved" | "refused" | "unknown";

type ScheduledPromptAction =
  | { action: "create"; id: string; text: string; due_at: string | null; retry?: boolean }
  | {
      action: "edit";
      id: string;
      text: string;
      due_at: string | null;
      expected_text: string;
      expected_due_at: string | null;
    }
  | { action: "retry_send"; id: string; delivery_attempt?: string }
  | { action: "send_now"; id: string; expected_text: string; expected_due_at: string | null }
  | { action: "cancel"; expected: ScheduledPrompt };

export function matchesCancelTarget(current: ScheduledPrompt | undefined, expected: ScheduledPrompt): boolean {
  return (
    current?.id === expected.id &&
    current.text === expected.text &&
    current.due_at === expected.due_at &&
    Boolean(current.delivery_started) === Boolean(expected.delivery_started) &&
    current.delivery_attempt === expected.delivery_attempt
  );
}

export function useScheduledPrompts(sessionId: string, active: boolean) {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/acp/scheduled-prompts`;
  const [snapshot, setSnapshot] = useState<{ sessionId: string; prompts: ScheduledPrompt[]; readAt: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const version = useRef(0);
  const saving = useRef(false);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const current = version.current;
      try {
        if (!saving.current && document.visibilityState !== "hidden") {
          const response = await fetch(url, { signal: controller.signal });
          if (response.ok) {
            const prompts = (await response.json()) as ScheduledPrompt[];
            if (Array.isArray(prompts) && current === version.current && !controller.signal.aborted) {
              setSnapshot({ sessionId, prompts, readAt: Date.now() });
            }
          }
        }
      } catch {
        // A disconnected view keeps the last known rows until the next refresh.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2500);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, sessionId, url]);

  /** `refused` is a Daemon answer that nothing changed; `unknown` may or may not have landed. */
  async function update(action: ScheduledPromptAction): Promise<UpdateResult> {
    if (saving.current) return "unknown";
    saving.current = true;
    version.current += 1;
    setPending(true);
    setError("");
    try {
      if (action.action === "cancel") {
        // The cancel endpoint takes only an ID. Read again to catch changes since the last list refresh.
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) {
          setError("Could not check the saved message. Try cancelling it again.");
          return "refused";
        }
        const prompts = (await response.json()) as ScheduledPrompt[];
        const current = prompts.find(({ id }) => id === action.expected.id);
        setSnapshot({ sessionId, prompts, readAt: Date.now() });
        if (!matchesCancelTarget(current, action.expected)) {
          setError(current ? "The message changed. Review it before cancelling." : "The message is no longer saved.");
          return "refused";
        }
      }
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action.action === "cancel" ? { action: "cancel", id: action.expected.id } : action),
      });
      if (!response.ok) {
        setError((await response.text()) || "Could not update the saved message.");
        return response.status >= 400 && response.status < 500 ? "refused" : "unknown";
      }
      const prompts = (await response.json()) as ScheduledPrompt[];
      setSnapshot({ sessionId, prompts, readAt: Date.now() });
      return "saved";
    } catch {
      setError("Could not reach the daemon. Check the saved messages and try again.");
      return "unknown";
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  return {
    prompts: snapshot?.sessionId === sessionId ? snapshot.prompts : [],
    readAt: snapshot?.readAt ?? 0,
    pending,
    error,
    update,
  };
}

/** The deadline for a picked local time, or an error when it is not in the future. */
export function futureDeadline(value: string, now: number): { dueAt: string } | { error: string } {
  const time = new Date(value).getTime();
  return time > now ? { dueAt: new Date(time).toISOString() } : { error: "Choose a time in the future." };
}

let clockNow = Date.now();
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | undefined;

/** Advances the shared clock now, so a choice made right after shows and sends the same time. */
export function refreshClock() {
  clockNow = Date.now();
  for (const listener of clockListeners) listener();
}

function subscribeClock(listener: () => void) {
  clockListeners.add(listener);
  if (clockListeners.size === 1) {
    clockNow = Date.now();
    clockTimer = setInterval(refreshClock, 1000);
    document.addEventListener("visibilitychange", refreshClock);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      clearInterval(clockTimer);
      document.removeEventListener("visibilitychange", refreshClock);
    }
  };
}

/** The current time, refreshed each second while a component uses it. */
export function useNow(): number {
  return useSyncExternalStore(subscribeClock, () => clockNow);
}
