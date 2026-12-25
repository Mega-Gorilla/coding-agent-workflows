import unittest

from table import table


class TableTest(unittest.TestCase):
    def test_each_item_has_a_row(self):
        self.assertEqual(len(table(["nut,2", "bolt,1"]).splitlines()), 4)


if __name__ == "__main__":
    unittest.main()
