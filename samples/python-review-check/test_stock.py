import unittest

from stock import read_line, totals


class StockTest(unittest.TestCase):
    def test_a_name_can_hold_a_comma(self):
        self.assertEqual(read_line("bolt, long,3"), ("bolt, long", 3))

    def test_the_same_name_is_added_up(self):
        self.assertEqual(totals(["nut,2", "bolt,1", "nut,5"]), {"nut": 7, "bolt": 1})

    def test_empty_lines_are_passed_over(self):
        self.assertEqual(totals(["", "nut,2", "  "]), {"nut": 2})

    def test_a_count_that_is_no_number_is_an_error(self):
        with self.assertRaises(ValueError):
            totals(["nut,many"])


if __name__ == "__main__":
    unittest.main()
