// One question to `codex app-server`: the part of Codex that tells other
// programs about its settings and its chats. A question uses no model and
// starts no chat, so it starts no MCP server either.

import { runCodex, withoutOutsideTools } from "./codex.mjs";

// How long anything that Codex is asked without a model may take.
export const ASK_TIMEOUT_MS = 60_000;

const QUESTION = 2;

const messages = (method, params) =>
  [
    { id: 1, method: "initialize", params: { clientInfo: { name: "coding-agent-bridge", version: "1" } } },
    { method: "initialized" },
    { id: QUESTION, method, params },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join("");

// The message that answers the question in what Codex printed, or null.
function answerIn(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const message = JSON.parse(line);
      if (message?.id === QUESTION && (message.result !== undefined || message.error !== undefined)) {
        return message;
      }
    } catch {
      // not a message
    }
  }
  return null;
}

// Asks `method` with `params`. Returns the result of the run and `answer`:
// the message with the `result` or the `error`, or null when the run did not
// end well, whatever it printed. Throws a CodexError when Codex is not there.
export async function askAppServer(method, params, launch) {
  const run = await runCodex(["app-server", ...withoutOutsideTools()], {
    ...launch,
    input: messages(method, params),
    endInputWhen: (stdout) => answerIn(stdout) !== null,
    timeoutMs: ASK_TIMEOUT_MS,
  });
  const ended = !run.cancelled && !run.timed_out && run.code === 0;
  return { ...run, answer: ended ? answerIn(run.stdout) : null };
}

// Why the run did not end well, in words, or null when it did. Nothing of
// what Codex printed is told: its answers hold the user's own settings.
export function whyNotEnded(run) {
  return run.timed_out ? "Codex did not answer in time" : run.code !== 0 ? `exit code ${run.code}` : null;
}
