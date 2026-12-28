// What a trial did and left, in a form that is equal for two trials of a scene
// only when both did the same things in the same order.

// Others in each trial: a commit, the ID of a request, which is made from one,
// and a random ID. An ID that a scene gives begins with one sign eight times.
const MADE = /(?<![0-9a-f])(?:[0-9a-f]{40}|[0-9a-f]{32}|(?!(.)\1{7})[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/g;

// A text without the name of the trial, where that stands for its folders.
export const unnamed = (text, name) => text.replace(new RegExp(`((?:trials|apart)[\\\\/]+)${name}(?!\\w)`, "g"), "$1");

// Each value of `MADE` is called by its place among them, so what refers to the
// same one still does. So is each program: a call of `gh` is one, and so is a run
// of the helper, and a number may come back once its program ended. Only the time
// that passed is left out. All else stays as it is, such as the clock of the
// stand-in GitHub and the version of an Issue. No program of a trial makes two
// reads at once, so the order of the reads counts too.
export function steady({ name, operations, ...left }) {
  const programs = new Map();
  let begun = 0;
  const done = operations.map(({ pid, ...operation }) => {
    if (pid === undefined) {
      return operation;
    }
    if (operation.source === "gh" || operation.phase === "start" || !programs.has(pid)) {
      programs.set(pid, begun += 1);
    }
    return { ...operation, program: programs.get(pid) };
  });
  const text = JSON.stringify({ operations: done, ...left }, (key, value) => (key === "time" ? undefined : value));
  const names = new Map();
  return JSON.parse(unnamed(text, name).replace(MADE, (value) => {
    if (!names.has(value)) {
      names.set(value, `<${value.length} signs, ${names.size + 1}>`);
    }
    return names.get(value);
  }));
}
