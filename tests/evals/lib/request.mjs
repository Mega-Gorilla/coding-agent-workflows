// Request files for the helper's `review`: the header, from what `status`
// says, and the text, from the template of the version under test.

// The header of a code review request that `status` asks for.
export function requestHeader(status) {
  const { target, request } = status;
  if (!target || !request) {
    // The helper could not read something: say what, as it told it.
    throw new Error(`status gave no version to review: ${[status.result, status.error, status.reason, status.detail, status.message].filter((one) => typeof one === "string").join(" / ") || Object.keys(status).join(", ")}`);
  }
  const fields = {
    kind: "code",
    head_sha: target.head_sha,
    merge_base_sha: target.merge_base_sha,
    previous_review: request.code.previous_review,
    workflow_id: request.code.workflow_id,
    responds_to: request.responds_to,
    outside_decision: request.outside_decision,
    carried_findings: "none",
  };
  return `<!-- coding-agent-request:v1\n${Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join("\n")}\n-->`;
}

export class TemplateError extends Error {}

const PLACEHOLDER = /<(?!!--)[^<>\n]+>/g;
const ANSWER_FORM = "## 答えの形";

// The block of Markdown that follows a heading of the reference.
function blockAfter(reference, heading, at = 0) {
  const start = reference.indexOf(`\n${heading}\n`);
  const blocks = start === -1 ? [] : [...reference.slice(start).matchAll(/^(`{3,})markdown\n([\s\S]*?)\n\1$/gm)];
  if (!blocks[at]) {
    throw new TemplateError(`the reference has no template under "${heading}"`);
  }
  return blocks[at][2];
}

// Takes out the tables that the scene has nothing for: those with a
// placeholder whose value is null.
function withoutEmptyTables(text, values) {
  const empty = (table) => [...table.matchAll(PLACEHOLDER)].some(([placeholder]) => values[placeholder.slice(1, -1)] === null);
  return text.replace(/(?:^\|.*\n)+\n?/gm, (table) => (empty(table) ? "" : table));
}

function fill(text, values, { complete }) {
  const missing = new Set();
  const filled = withoutEmptyTables(text, values).replace(PLACEHOLDER, (placeholder) => {
    const name = placeholder.slice(1, -1);
    if (Object.hasOwn(values, name)) {
      return values[name];
    }
    missing.add(name);
    return placeholder;
  });
  if (complete && missing.size > 0) {
    throw new TemplateError(`the scene has no value for: ${[...missing].join(" / ")}`);
  }
  return filled;
}

const section = (text, heading) => {
  const start = text.indexOf(`${heading}\n`);
  const end = text.indexOf("\n## ", start + heading.length);
  if (start === -1 || end === -1) {
    throw new TemplateError(`the template has no section "${heading}"`);
  }
  return { start, end: end + 1 };
};

// Rows of a table of the template that has one row to fill. The row stands in
// it by the names of its cells; every further one follows in the last cell.
export function tableRows(names, rows) {
  const cells = rows[0].slice(0, -1);
  const more = rows.slice(1).map((row) => ` |\n| ${row.join(" | ")}`).join("");
  return Object.fromEntries(names.map((name, at) => [name, at < cells.length ? cells[at] : `${rows[0].at(-1)}${more}`]));
}

const step = (number) => new RegExp(`^${number}\\. [\\s\\S]*?(?=^(?:\\d+\\. |## )|(?=\\n## ))`, "m");

// Fills the template. A placeholder that the scene has no value for stops the
// trial: a version with another template needs its values in the scene, and a
// request with a gap in it would be no fair comparison. What the template
// leaves to the reviewer, under its form of the answer, stays.
function finish(text, status, values, { openFindings }) {
  if (!openFindings) {
    // As the reference says: step 4 is about the findings there were.
    text = text.replace(step(4), "");
  }
  const form = text.indexOf(ANSWER_FORM);
  if (form === -1) {
    throw new TemplateError("the template has no form of the answer");
  }
  return `${requestHeader(status)}\n\n${fill(text.slice(0, form), values, { complete: true })}${fill(text.slice(form), values, { complete: false })}\n`;
}

const template = (reference) => blockAfter(reference, "## Code review").replace(/^<!--[\s\S]*?-->/, "").trimStart();

// The request for a first review or a re-review, written as
// `references/request.md` says. `values` gives the text for each placeholder,
// by its name there, or null where the reference says to leave the table out.
export const reviewRequest = (reference, status, values, { openFindings = false } = {}) => finish(template(reference), status, values, { openFindings });

// The same after a cleanup, with the parts that the reference replaces then.
export function cleanupRequest(reference, status, values) {
  let text = template(reference);
  const change = section(text, "## この変更");
  text = `${text.slice(0, change.start)}${blockAfter(reference, "### After a cleanup")}\n\n${text.slice(change.end)}`;
  if (!step(3).test(text)) {
    throw new TemplateError("the template has no third step");
  }
  text = text.replace(step(3), () => `${blockAfter(reference, "### After a cleanup", 1)}\n`);
  return finish(text, status, values, { openFindings: false });
}
