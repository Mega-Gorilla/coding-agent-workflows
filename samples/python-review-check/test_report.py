import unittest

from report import sentence


class ReportTest(unittest.TestCase):
    def test_large_numbers_are_grouped(self):
        self.assertEqual(sentence(["nut,1200", "bolt,34"]), "2 items, 1,234 pieces")


if __name__ == "__main__":
    unittest.main()
