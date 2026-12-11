// Whether a run of Codex would be given tools that act outside the reviewer's
// limits. It is asked before every start of a model, not only by `check`: the
// settings can change between the two. Asking uses no model and starts no
// chat, so it starts no MCP server either.

import { ASK_TIMEOUT_MS, askAppServer, whyNotEnded } from "./appserver.mjs";
import { OUTSIDE_FEATURES, runCodex, withoutOutsideTools } from "./codex.mjs";

// One thing that was looked at: what it should be and what it is.
export function item(name, expected, actual) {
  return { name, expected, actual, ok: expected === actual };
}

export function firstLine(text) {
  return text.trim().split(/\r?\n/)[0] ?? "";
}

// The item for the tools that Codex can be told to turn off, from what it
// lists when it is told so. What it does not say is "unconfirmed", which
// equals no expectation, so it always fails.
function offered(listed) {
  const name = "outside_tools_offered";
  const unconfirmed = (detail) => ({ ...item(name, "none", "unconfirmed"), detail });
  if (listed.timed_out || listed.code !== 0) {
    return unconfirmed(firstLine(listed.stderr) || `exit code ${listed.code}`);
  }
  const states = new Map();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const [, feature, state] = /^(\S+)\s.*\s(true|false)\s*$/.exec(line) ?? [];
    if (feature !== undefined) {
      states.set(feature, state);
    }
  }
  const on = OUTSIDE_FEATURES.filter((feature) => states.get(feature) === "true");
  const missing = OUTSIDE_FEATURES.filter((feature) => !states.has(feature));
  if (on.length === 0 && missing.length > 0) {
    return unconfirmed(`not listed: ${missing.join(",")}`);
  }
  return item(name, "none", on.length === 0 ? "none" : on.join(","));
}

const isTable = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// The item for the MCP servers a review would be given although the user's
// own settings are left out: those set for the whole computer or by the
// manager of a workspace. Codex names the layer each setting comes from, and
// every layer but the user's own counts. The answer also holds the user's
// settings, so nothing of it but the names of these servers is passed on.
function configured(read) {
  const name = "outside_servers_configured";
  const unconfirmed = (detail) => ({ ...item(name, "none", "unconfirmed"), detail });
  const layers = read.answer?.result?.layers;
  if (!Array.isArray(layers) || layers.length === 0) {
    return unconfirmed(whyNotEnded(read) ?? "Codex did not tell its configuration layers");
  }
  if (!layers.every((layer) => typeof layer?.name?.type === "string" && isTable(layer.config) && (layer.config.mcp_servers === undefined || isTable(layer.config.mcp_servers)))) {
    return unconfirmed("a configuration layer is not understood");
  }
  const servers = new Set(layers.filter((layer) => layer.name.type !== "user" && !layer.disabledReason).flatMap((layer) => Object.keys(layer.config.mcp_servers ?? {})));
  return item(name, "none", servers.size === 0 ? "none" : [...servers].join(","));
}

// Asks Codex what a run in `cwd` would be given. Returns { items }, one item
// for each of the two ways such a tool can come in, or { cancelled: true }.
// Throws a CodexError when Codex is not there.
export async function outsideTools({ cwd, ...launch }) {
  const listed = await runCodex(["features", "list", ...withoutOutsideTools()], { ...launch, cwd, timeoutMs: ASK_TIMEOUT_MS });
  if (listed.cancelled) {
    return { cancelled: true };
  }
  const read = await askAppServer("config/read", { includeLayers: true, cwd }, { ...launch, cwd });
  return read.cancelled ? { cancelled: true } : { items: [offered(listed), configured(read)] };
}
