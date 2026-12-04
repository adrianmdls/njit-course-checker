# Banner Parsing

Banner returns JSON containing HTML section tables. The parser checks the
envelope, the course headings, and their tables before sending sections to
Express. Each data row must have all 13 cells. BeautifulSoup can repair broken
HTML, so the parser also checks for truncated markup and mismatched tables.
If parsing fails, the checker skips the entire response.

An empty JSON array is the one supported empty response. The fixture suite
covers it. The real Banner empty-response format and the completeness of
otherwise valid responses still need confirmation. See
[Section Activity](section-activity.md) for what the app keeps when rows are missing.

## Historical DS Error

An older checker log showed HTTP 400 while saving DS sections for term 202710.
The log did not record the rejected field and the submitted snapshot is
unavailable. The cause is still unknown. The DS fixtures are synthetic.
They help test duplicate CRNs and title handling. See the
[current snapshot format](../../backend/README.md#internal-department-synchronization).

## Department List

`src/departments.json` contains 82 NJIT subject codes. The reviewed list came
from the undergraduate and graduate catalogs, with ET and MNE supported by
program listings. [Department verification](../department-verification.json)
records the sources, exclusions, and unconfirmed codes. The list establishes
catalog membership. Banner offerings can vary by term.
