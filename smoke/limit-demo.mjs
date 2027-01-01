// Prompt-driven replies for the preview's fake agent.
//   "limit 3m"     usage limit with a reset 3 minutes away (rounded up to the minute)
//   "codex limit"  Codex-style usage limit without a reset time
// Until the reset every prompt is refused, as with a real account limit.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const STATE = `${process.env.HOME}/.aoe-preview-limit.json`;
const ZONE = "Australia/Melbourne";

const readState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
const writeState = (state) => writeFileSync(STATE, JSON.stringify(state));

function limitTurn(until) {
  const clock = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: ZONE,
  })
    .format(new Date(until))
    .replace(/\s/g, "")
    .toLowerCase();
  return {
    updates: [],
    rateLimit: { message: `You've hit your session limit · resets ${clock} (${ZONE})` },
  };
}

export function previewTurn(params, now = Date.now()) {
  const text = (params?.prompt ?? [])
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
  const state = readState();
  if (state.until > now) return limitTurn(state.until);

  const isReplay = state.text === text;
  const minutes = /^limit (\d{1,3})m$/im.exec(text)?.[1];
  if (minutes && !isReplay) {
    const until = Math.ceil((now + Number(minutes) * 60_000) / 60_000) * 60_000;
    writeState({ text, until });
    return limitTurn(until);
  }
  if (/^codex limit$/im.test(text) && !isReplay) {
    writeState({ text, until: 0 });
    return {
      updates: [],
      error: {
        code: -32603,
        message: "You've hit your usage limit.",
        data: { codexErrorInfo: "usageLimitExceeded" },
      },
    };
  }
  writeState({});
  return {
    updates: [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Preview agent received: ${text}` },
      },
    ],
    stopReason: "end_turn",
  };
}
