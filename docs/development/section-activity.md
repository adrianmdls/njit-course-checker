# Section Activity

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
