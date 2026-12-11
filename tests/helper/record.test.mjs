import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildParts, missingParts } from "../../skills/dev-cycle/scripts/lib/diff.mjs";
import { codexHome, readChatRecord } from "../../skills/dev-cycle/scripts/lib/record.mjs";

const CHAT = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
const OTHER = "0199aaaa-bbbb-7ccc-8ddd-ffffffffffff";
const entry = (type, payload) => JSON.stringify({ timestamp: "2026-01-01T00:00:00.000Z", type, payload });

// A synthetic Codex folder. Nothing here reads the real one.
async function withHome(action) {
  const home = await mkdtemp(join(tmpdir(), "bridge-record-test-"));
  try {
    const day = join(home, "sessions", "2026", "01", "01");
    await mkdir(day, { recursive: true });
    return await action(home, (name, lines) => writeFile(join(day, name), `${lines.join("\n")}\n`));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("the Codex folder is the one Codex itself would use", () => {
  assert.equal(codexHome({ CODEX_HOME: "X:\\codex" }), "X:\\codex");
  assert.equal(codexHome({}), join(homedir(), ".codex"));
  assert.equal(codexHome({ CODEX_HOME: "" }), join(homedir(), ".codex"));
});

test("reads what the model was given as tool output, in the forms Codex stores", async () => {
  await withHome(async (home, write) => {
    const items = [
      { type: "input_text", text: "Script completed\nWall time 0.6 seconds\nOutput:\n" },
      { type: "input_text", text: "first line\r\nsecond line\r\n" },
    ];
    await write(`rollout-2026-01-01T00-00-00-${CHAT}.jsonl`, [
      entry("session_meta", { id: CHAT }),
      entry("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "a request, not a tool output" }] }),
      entry("response_item", { type: "custom_tool_call", name: "exec", call_id: "call_1", input: "text(r.output)" }),
      // A list of text items, written as JSON: what codex-cli 0.160.0 stores.
      entry("response_item", { type: "custom_tool_call_output", call_id: "call_1", output: JSON.stringify(items) }),
      // Plain text.
      entry("response_item", { type: "function_call_output", call_id: "call_2", output: "plain output\n" }),
      // Plain text that only looks like JSON stays as it is.
      entry("response_item", { type: "function_call_output", call_id: "call_3", output: "[bridge-diff token full 1/1 begin]\nline\n" }),
      // An object with the text inside.
      entry("response_item", { type: "function_call_output", call_id: "call_4", output: { content: "inside an object" } }),
      "a line that is not JSON",
      entry("event_msg", { type: "task_complete" }),
    ]);
    // Another chat's record is not read.
    await write(`rollout-2026-01-01T00-00-00-${OTHER}.jsonl`, [entry("response_item", { type: "function_call_output", output: "from another chat" })]);

    assert.deepEqual(await readChatRecord(CHAT, { home }), {
      // An output of several items comes whole first, then item by item.
      texts: [items.map((item) => item.text).join(""), ...items.map((item) => item.text), "plain output\n", "[bridge-diff token full 1/1 begin]\nline\n", "inside an object"],
      turns: [],
    });
    assert.deepEqual(await readChatRecord(CHAT.toUpperCase(), { home }), await readChatRecord(CHAT, { home }));
  });
});

test("a diff file is found in one output, however its items divide it, and never across two", async () => {
  const text = Array.from({ length: 200 }, (_, at) => `+line ${at}\n`).join("");
  const parts = buildParts({ name: "full", token: "token", from: "a".repeat(40), head: "b".repeat(40), text });
  assert.equal(parts.length, 2);
  const [first, second] = parts.map((part) => part.text);
  const heading = "Script completed\nOutput:\n";
  const outcome = '{"exit_code":0}';
  const inside = first.indexOf("+line 50") + 3;
  const ended = first.indexOf("+line 50");
  // The outputs of one chat, each a list of items, and the files that are
  // missing from them.
  const cases = [
    ["one item for both files", [[heading, first + second]], []],
    ["one item for each file", [[heading, first, second]], []],
    ["text without a line break before a file", [[heading, first, outcome, second, outcome]], []],
    ["a heading without a line break", [[heading.trimEnd(), first, second]], []],
    ["a line that runs on into the next item", [[heading, first.slice(0, inside), first.slice(inside) + second]], []],
    ["both at once", [[heading, first.slice(0, inside), first.slice(inside), outcome, second]], []],
    ["a list inside an item", [[heading, { type: "output", content: [outcome, first, outcome, second] }]], []],
    ["a line left out", [[heading, first.replace("+line 50\n", ""), outcome, second]], [1]],
    ["a line left out between two items", [[heading, first.slice(0, ended), first.slice(ended + "+line 50\n".length), second]], [1]],
    ["no first line", [[heading, first.slice(first.indexOf("\n") + 1), outcome, second]], [1]],
    ["no last line", [[heading, first, outcome, second.replace(`${parts[1].end}\n`, "")]], [2]],
    ["a file begun in one output and ended in the next", [[heading, first.slice(0, ended)], [first.slice(ended), outcome, second]], [1]],
    ["a file begun in one output and ended as the next one starts", [[first.slice(0, ended)], [first.slice(ended)], [second]], [1]],
  ];
  for (const [what, outputs, missing] of cases) {
    await withHome(async (home, write) => {
      const item = (value) => (typeof value === "string" ? { type: "input_text", text: value } : value);
      const record = outputs.map((output, at) => entry("response_item", { type: "custom_tool_call_output", call_id: `call_${at}`, output: JSON.stringify(output.map(item)) }));
      await write(`rollout-2026-01-01T00-00-00-${CHAT}.jsonl`, record);
      const { texts } = await readChatRecord(CHAT, { home });
      assert.deepEqual(missingParts(texts, parts).map((part) => part.index), missing, what);
    });
  }
});

test("a record that cannot be found or read is reported, not guessed", async () => {
  await withHome(async (home, write) => {
    assert.deepEqual(await readChatRecord(CHAT, { home }), { problem: "record_not_found" });
    assert.deepEqual(await readChatRecord(CHAT, { home: join(home, "missing") }), { problem: "record_not_found" });

    await write(`rollout-2026-01-01T00-00-00-${CHAT}.jsonl`, ["nothing here is a record"]);
    assert.deepEqual(await readChatRecord(CHAT, { home }), { problem: "record_unreadable" });

    // Two files for one chat: there is no telling which one is the record.
    await write(`rollout-2026-01-02T00-00-00-${CHAT}.jsonl`, [entry("session_meta", { id: CHAT })]);
    assert.deepEqual(await readChatRecord(CHAT, { home }), { problem: "record_ambiguous" });

    // A record with no tool output is a readable record that shows nothing.
    assert.deepEqual(await readChatRecord(OTHER, { home }), { problem: "record_not_found" });
    await write(`rollout-2026-01-01T00-00-00-${OTHER}.jsonl`, [entry("session_meta", { id: OTHER })]);
    assert.deepEqual(await readChatRecord(OTHER, { home }), { texts: [], turns: [] });

    await assert.rejects(readChatRecord("../../somewhere", { home }), TypeError);
  });
});

test("reads which model took each turn, and guesses none", async () => {
  await withHome(async (home, write) => {
    const name = `rollout-2026-01-01T00-00-00-${CHAT}.jsonl`;
    const turns = [
      [{ turn_id: "t1", model: "model-a", effort: "low" }, { id: "t1", model: { model: "model-a", reasoning_effort: "low" } }],
      [{ turn_id: "t2", model: "model-b", effort: "xhigh" }, { id: "t2", model: { model: "model-b", reasoning_effort: "xhigh" } }],
      // Codex leaves the effort out when none was chosen.
      [{ turn_id: "t3", model: "model-c" }, { id: "t3", model: { model: "model-c", reasoning_effort: null } }],
      [{ turn_id: "t4", model: "model-d", effort: { level: 3 } }, { id: "t4", model: { model: "model-d", reasoning_effort: null } }],
      // A turn whose model is not told: the one before it is not used.
      [{ turn_id: "t5", effort: "high" }, { id: "t5", model: null }],
      [{ turn_id: "t6", model: "" }, { id: "t6", model: null }],
      // A turn whose id is not told.
      [{ model: "model-e" }, { id: null, model: { model: "model-e", reasoning_effort: null } }],
      [{ turn_id: 8, model: "model-f" }, { id: null, model: { model: "model-f", reasoning_effort: null } }],
      [null, { id: null, model: null }],
    ];
    await write(name, [entry("session_meta", { id: CHAT }), ...turns.map(([payload]) => entry("turn_context", payload))]);
    assert.deepEqual(await readChatRecord(CHAT, { home }), { texts: [], turns: turns.map(([, turn]) => turn) });
    // Text that only talks about a model is not a turn.
    await write(name, [entry("turn_context", { turn_id: "t1", model: "model-a" }), entry("response_item", { type: "function_call_output", call_id: "call_1", output: entry("turn_context", { turn_id: "t2", model: "model-z" }) })]);
    assert.deepEqual((await readChatRecord(CHAT, { home })).turns.map((turn) => turn.model.model), ["model-a"]);
  });
});
