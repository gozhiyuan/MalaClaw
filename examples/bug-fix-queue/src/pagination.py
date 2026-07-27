"""Fixed-size pagination over an ordered result list."""


def paginate(items, page_size):
    """Split `items` into pages of at most `page_size` entries."""
    if page_size < 1:
        raise ValueError("page_size must be >= 1")
    pages = []
    index = 0
    while index + page_size <= len(items):
        pages.append(items[index:index + page_size])
        index += page_size
    return pages
