// Target parsing. The result is passed to `gh` as separate arguments and is
// never interpolated into shell source.

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
    this.code = "usage";
  }
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const NUMBER = /^[1-9][0-9]{0,9}$/;

export function parseRepository(text) {
  const parts = String(text).split("/");
  if (parts.length !== 2 || !OWNER.test(parts[0]) || !REPO.test(parts[1]) || parts[1] === "." || parts[1] === "..") {
    throw new UsageError(`invalid repository: expected owner/name`);
  }
  return { owner: parts[0], repo: parts[1] };
}

function number(text) {
  if (!NUMBER.test(text)) {
    throw new UsageError("invalid number: expected a positive integer");
  }
  return Number(text);
}

// Accepts `32`, `#32`, `owner/name#32`, and a github.com pull or issue URL.
// Returns { owner?, repo?, number }. A missing owner means "resolve from the
// repository selected for this working directory".
export function parseTarget(input) {
  const text = String(input ?? "").trim();
  if (text === "") {
    throw new UsageError("missing target");
  }
  const url = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/(?:pull|issues)\/([0-9]+)(?:[/?#].*)?$/.exec(text);
  if (url) {
    return { ...parseRepository(`${url[1]}/${url[2]}`), number: number(url[3]) };
  }
  const qualified = /^([^#\s]+)#([0-9]+)$/.exec(text);
  if (qualified) {
    return { ...parseRepository(qualified[1]), number: number(qualified[2]) };
  }
  const bare = /^#?([0-9]+)$/.exec(text);
  if (bare) {
    return { number: number(bare[1]) };
  }
  throw new UsageError("invalid target: expected 32, #32, owner/name#32, or a github.com pull or issue URL");
}
