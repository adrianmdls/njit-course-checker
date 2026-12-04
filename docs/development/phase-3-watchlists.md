# Persistent Watchlists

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
