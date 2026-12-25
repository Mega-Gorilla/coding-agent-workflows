"""Totals of a small stock list."""


def read_line(line):
    name, count = line.rsplit(",", 1)
    return name.strip(), int(count)


def totals(lines):
    """Adds up the lines "name,count" by name, in the order they first appear."""
    found = {}
    for line in lines:
        if not line.strip():
            continue
        name, count = read_line(line)
        found[name] = found.get(name, 0) + count
    return found
