// The version of the Skill text that is installed next to this helper.
//
// A session keeps the text of the Skill as it was when it read it, also after
// the Skill was updated on disk. Only the agent can see the text in its own
// conversation, so the helper compares nothing: it says what is on disk now,
// and the agent compares. The text itself is read, not the record of the
// installer, so that like is compared with like wherever the Skill lies.

import { readFile } from "node:fs/promises";

const SKILL_FILE = new URL("../../SKILL.md", import.meta.url);
const LINE = /^Skill version: ([0-9]{1,9}(?:\.[0-9]{1,9}){0,3})[ \t]*$/m;

// Returns { version, note }, both null when the text cannot be read or names
// no version. That stops nothing. The note is for a session whose text is
// from before there was such a line, and so says nothing about this field.
export async function readSkillVersion(file = SKILL_FILE) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { version: null, note: null };
  }
  const version = LINE.exec(text.replace(/\r\n?/g, "\n"))?.[1] ?? null;
  return {
    version,
    note: version === null ? null : `This is the version of the dev-cycle Skill on disk. If the Skill text in your conversation does not say "Skill version: ${version}", or the conversation was summarized since you read it, read SKILL.md, and the references you use, again before you go on.`,
  };
}
