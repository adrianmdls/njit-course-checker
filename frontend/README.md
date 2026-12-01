# React frontend

React provides account pages, authenticated course search, and persistent
per-user watchlists. Search reads `/api/courses`; Add and Remove use
`/api/watchlist`, and the dashboard reloads stored watches on mount/tab changes.
Section IDs distinguish matching CRNs in different terms. Loading, retryable
errors and pending controls prevent duplicate clicks. Status comes from the
stored section, including Closed/Cancelled/unknown states. Notify saves one
preference per watch for both section openings and closings. The control shows
the last saved preference while an update is pending and after a failed request.
When email is enabled, unverified users who sign in land on
`/verification-required`. The page shows their registered address and lets
them request a new link, correct the email address, or sign out. Correction
sends a new verification link to the updated address and invalidates earlier
links. The verification page updates the address in other signed-in tabs.
Resend and correction immediately start the shared account countdown after a
successful request. The countdown resumes from the server's current state on
refresh and uses `Retry-After` when the server throttles a request.
Verification unlocks the dashboard,
account, course search, and watchlist. Local development with
`EMAIL_ENABLED=false` bypasses this requirement.

Open the link from the verification email and confirm on `/verify-email`. The
page shows the signed-in address and lets you switch accounts. Signed-out users
return to verification after login. The page removes the token from the URL and
keeps it in the tab's session storage for up to 15 minutes so login and
confirmation can survive a refresh. Reopen the latest emailed link if the
continuation expires or you leave the flow. After confirmation the app opens
the requested protected page or the dashboard.

See the [root guide](../README.md) for Compose setup and [backend
guide](../backend/README.md) for the API contract.

Search requires a term and an explicitly selected department. In Compose,
`/api/courses/options` lists the configured terms and any departments with
active, linked sections for each term. Changing terms preserves the department
only when it is available in the new term. Term and department changes clear
results and cancel outdated requests while preserving the other filters.

## Development

Use Node.js 24 or newer, matching the frontend Docker build. After configuring
the root `.env` as described in the root guide, start the API and Nginx proxy
from the repository root with the Vite browser origin:

```sh
APP_ORIGIN=http://localhost:5173 docker compose up -d --build db backend frontend
cd frontend
npm ci
npm run dev -- --host localhost --port 5173 --strictPort
```

Open `http://localhost:5173`. Vite forwards `/api/` to Nginx at
`http://localhost:8080`, which proxies to Express. The backend's `APP_ORIGIN`
must match the browser origin exactly for registration, login, logout, and watchlist changes;
keep the hostname and port consistent. When returning to the normal Compose
UI on port 8080, recreate the backend with the root `.env` origin again:
`docker compose up -d backend` from the repository root.

## Verification and build

From `frontend/`:

```sh
npm test
npm run lint
npm run build
```

The build produces `dist/`; the frontend Dockerfile serves it through Nginx.
The HTML shell revalidates on navigation and content-hashed assets can be cached
for a year. A tab already running a previous frontend build may need a refresh
after deployment to load the new code.
For deterministic search data and real browser/API checks, follow the
[disposable smoke-test guide](../docs/development/banner-smoke-test.md).

From the repository root, run the Chrome and Mailpit verification test with
Docker Compose, Node.js 24 or newer, Python 3, and Chrome or Chromium installed.
Set `CHROME_BIN` if your browser differs from the default macOS Chrome path.
The test runs the root Compose configuration in a separate project with a
tmpfs database, synthetic accounts, and the standalone worker. It checks
the Mailpit preview link in a new Chrome tab, restricted access before
confirmation, normal access afterward, and delivery of an opted-in course
availability notification. It also holds a browser document open across a
frontend rebuild and checks which bundle loads after a refresh.

```sh
python3 -B tests/integration/test_email_verification_browser.py
```

The Department combobox filters by code or catalog name and requires an explicit
option selection. Arrow keys navigate; Enter selects; Escape closes; Tab leaves
without selecting free text. Clear department resets the selection. Availability
still comes exclusively from the API; `src/data/departmentNames.js` supplies display
names from NJIT's catalog, with code-only fallback for new/unknown subjects.
Course Number (Optional) accepts a number/prefix; blank searches the selected
department. Existing full-code API queries remain supported.
