# Application Behavior

## Banner Parsing

Banner returns a JSON array. Each item contains HTML section tables in
`SECTIONS_TABLE`. The parser checks the envelope, course headings, and
their tables before sending sections to Express. Each data row must have all
13 cells. BeautifulSoup can repair broken HTML, so the parser also checks for
truncated markup and mismatched tables.
If parsing fails, the checker skips the entire response.

An empty JSON array is the one supported empty response. The fixture suite
covers it. The live Banner empty-response format remains unconfirmed, and a
valid response can still omit sections. See
[Section Activity](#section-activity) for what the app keeps when rows are missing.

The [department list](../../src/departments.json) contains 82 NJIT subject codes. The reviewed list came
from the undergraduate and graduate catalogs, with ET and MNE supported by
program listings. [Department verification](../department-verification.json)
records the sources, exclusions, and unconfirmed codes. The list establishes
catalog membership. Banner offerings can vary by term.

The synthetic DS fixtures cover duplicate CRNs and title handling. An earlier
DS submission for term 202710 returned HTTP 400. The rejected field and
snapshot are unavailable, so the cause is still unknown. See the
[current snapshot format](../../backend/README.md#internal-department-synchronization).

## Checker Scheduling

The checker has separate regular and watched threads in one process. Regular
work rotates through the department list even when watches are empty. The
watched thread checks saved department and term pairs more often. A long
watched list can run into the next regular slot, so regular work gets the
next turn after the active request finishes.

Both threads share the same gate for fetching Banner, parsing, and saving
results. They wait at least five seconds after a Banner request finishes,
including a failed request. The checker reads the current watches again just
before a fetch so a pair can move between schedules while work is waiting.

The cursor stores the next subject code and the last handled regular slot.
The checker replaces the file after it handles all terms in the slot. If the
process stops before that write, the prior cursor remains. Missed clock slots
are skipped, and the next regular slot uses the saved subject. The
data-directory lock prevents two local checker processes from using the same
cursor.

A corrupt cursor stops scheduling and leaves the file in place. Follow the
[recovery steps](../operations.md#cursor-and-lock-recovery). See
[Configure the Checker](../operations.md#configure-the-checker) for times,
terms, and pacing.

## Persistent Watchlists

A watch belongs to the signed-in user and points to a section ID. Using that
ID keeps watches separate when the same CRN appears in different terms. The
database allows one watch per user and section, even when two requests try to
add it at the same time. Reads and writes are scoped to the session user.

The browser loads the saved list from Express. It keeps the current list if a
request fails and lets the user retry. The current routes and notification
preference are in the [backend guide](../../backend/README.md#authentication-and-watchlists).

The checker gives a department and term priority while at least one user
watches a section in that pair. Removing the last watch returns the pair to
the regular rotation. Watchlist changes update MariaDB. Banner requests run on
the [checker schedule](../operations.md#configure-the-checker).

## Section Activity

A valid Banner response can leave out a section, a course, or an entire group
of sections. The parser can check that a response is well formed. It cannot
tell whether Banner returned everything. The checker updates sections it sees
and keeps the saved values, active flags, and watches for sections it misses.

Seeing an inactive section again makes it active and keeps its ID. An empty
snapshot can update `DepartmentSyncs.last_synced_at` without changing any
section's last-seen time. A successful sync can therefore leave stale
availability in search. Use the section's own last-seen time when checking a
result.

Search shows active sections. The watchlist keeps inactive sections and shows
their last-seen time with an Unavailable label. Those watches still count when
the checker picks priority work, so it can pick up a section if it returns.
Omission or reactivation alone does not queue a
[course email](../../backend/README.md#course-notifications).
