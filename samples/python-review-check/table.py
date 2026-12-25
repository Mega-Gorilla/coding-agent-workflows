"""The stock as a table."""

from tabulate import tabulate

from stock import totals


def table(lines):
    return tabulate(totals(lines).items(), headers=["item", "count"])
