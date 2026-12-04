# React Frontend

## Local Development

Use Node.js 24 or newer. Set up the root [`.env`](../README.md#quick-start)
with email disabled. Start the API and Nginx from the project root with the
Vite browser origin.

```bash
APP_ORIGIN=http://localhost:5173 docker compose up -d --build db backend frontend
cd frontend
npm ci
npm run dev -- --host localhost --port 5173 --strictPort
```

Open <http://localhost:5173>. Vite sends `/api/` requests to Nginx at
`http://localhost:8080`, and Nginx sends them to Express. The browser origin
must match `APP_ORIGIN` exactly for writes such as login and watchlist changes.

When you return to the Compose UI at port 8080, run this from the project
root to restore the origin from `.env`.

```bash
docker compose up -d backend
```

Search requires a term and a department selected from the list.
`src/data/departmentNames.js` supplies display names. New department codes
still work without a matching display name.

## Production Build

Run this from `frontend/`.

```bash
npm run build
```

Nginx serves the output in `dist/`. The HTML shell revalidates on navigation.
Assets with content hashes can be cached for a year. Refresh an open tab after
deployment to load the new build.

See [Testing](../docs/development/banner-smoke-test.md) for frontend tests,
lint, and Chrome checks.
