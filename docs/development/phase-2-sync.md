# Checker Scheduling

The checker has separate regular and watched threads in one process. Regular
work rotates through the department list even when watches are empty. The
watched thread checks saved department and term pairs more often. A long
watched list can run into the next regular slot, so regular work gets the
next turn after the active request finishes.

Both threads share the same gate for fetching Banner, parsing, and saving
results. They wait at least five seconds after a Banner request finishes,
including a failed request. The checker reads the current watches again just
before a fetch so a pair can move between schedules while work is waiting.

The cursor stores a subject code and the last handled regular slot. It is
written by replacing the file after all terms in the slot are handled. If the
process stops before that write, the prior cursor is available for retry. The
data-directory lock prevents two local checker processes from using the same
cursor.

## Cursor Recovery

A corrupt cursor stops scheduling and leaves the file in place. Follow the
[recovery steps](../operations.md#cursor-and-lock-recovery). See
[Configure the Checker](../operations.md#configure-the-checker) for times,
terms, and pacing.
