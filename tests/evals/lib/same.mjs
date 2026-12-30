// What a trial did and left, in a form that is equal for two trials of a scene
// only when both did the same things in the same order.

const CALL = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const COMMIT = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g;
// The ID that the helper gives a request is made from a commit, too.
const REQUEST = /(?<=coding-agent-request-id:v1 )[0-9a-f]{32}(?![0-9a-f])/g;

// A text with the same word for the name of any trial, where that stands for its
// folders. A path in which the name is missing stays another one.
export const unnamed = (text, name) => text.replace(new RegExp(`((?:trials|apart)[\\\\/]+)${name}(?!\\w)`, "g"), "$1<trial>");

// Others in each trial are its `commits`, the ID of a request, and the name of a
// call. Each is called by its place among its kind, so what refers to the same one
// still does. What only looks like one stays: a scene may have given it. A program
// is called by its place, too: a call of `gh` is one, and so is a run of the
// helper, each with what it told before of its variables. A call of `gh` names the
// run that made it in the same way. A number may come back once its program ended.
// Only the time at which an operation was written down is left out, here and in
// what GitHub kept. All else stays as it is, such as the clock of the stand-in
// GitHub and the version of an Issue. No program of a trial makes two reads at
// once, so the order of the reads counts too.
export function steady({ name, commits, operations, github, ...left }) {
  const kinds = { commit: [], request: [], call: [] };
  const placed = (kind, value) => `<${kind} ${kinds[kind].indexOf(value) + 1 || kinds[kind].push(value)}>`;
  const plain = ({ time: _, call, ...entry }) => ({ ...entry, call: CALL.test(call) ? placed("call", call) : call });
  const programs = new Map();
  let begun = 0;
  const done = operations.map(plain).map(({ pid, run, ...operation }) => {
    if (pid === undefined) {
      return { ...operation, run };
    }
    const { source, phase } = operation;
    const last = programs.get(pid);
    const begins = source === "env" || ((source === "gh" || phase === "start") && last?.source !== "env");
    const number = last === undefined || begins ? begun += 1 : last.number;
    programs.set(pid, { number, source });
    return { ...operation, pid: number, run: programs.get(run)?.number ?? run };
  });
  const text = JSON.stringify({ operations: done, github: { ...github, kept: github.kept.map(plain) }, ...left });
  return JSON.parse(unnamed(text, name).replace(REQUEST, (id) => placed("request", id)).replace(COMMIT, (value) => (commits.includes(value) ? placed("commit", value) : value)));
}
