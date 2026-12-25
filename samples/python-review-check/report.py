"""One sentence about the stock."""

import humanize

from stock import totals


def sentence(lines):
    found = totals(lines)
    return f"{len(found)} items, {humanize.intcomma(sum(found.values()))} pieces"
