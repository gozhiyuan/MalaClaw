import unittest

from src.pagination import paginate


class PaginateTest(unittest.TestCase):
    def test_keeps_a_trailing_partial_page(self):
        # BUG-102: seven items at three per page is three pages, not two.
        self.assertEqual(
            paginate([1, 2, 3, 4, 5, 6, 7], 3),
            [[1, 2, 3], [4, 5, 6], [7]],
        )

    def test_exact_multiple_has_no_empty_trailing_page(self):
        self.assertEqual(paginate([1, 2, 3, 4], 2), [[1, 2], [3, 4]])

    def test_empty_input_produces_no_pages(self):
        self.assertEqual(paginate([], 3), [])

    def test_rejects_a_nonpositive_page_size(self):
        with self.assertRaises(ValueError):
            paginate([1, 2, 3], 0)


if __name__ == "__main__":
    unittest.main()
