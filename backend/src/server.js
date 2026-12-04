const express = require('express');
const createAuth = require('./auth');
const createDepartmentSync = require('./department-sync');
const createCourses = require('./courses');
const createWatchlist = require('./watchlist');
const createReadiness = require('./readiness');

function finishRoutes(app) {
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, req, res, next) => {
    console.error('Request failed:', error.code || 'UNKNOWN');
    const databaseError = /^(ER_|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|PROTOCOL_)/.test(error.code || '') || error.message === 'Queue limit reached.';
    const status = error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : databaseError ? 503 : 500;
    res.status(status).json({ error: status === 400 ? 'Invalid JSON' : status === 413 ? 'Request too large' : status === 503 ? 'Service temporarily unavailable' : 'Internal server error' });
  });
}

function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '0.0.0.0', error => error ? reject(error) : resolve(server));
  });
}

async function main() {
  const port = Number(process.env.PORT || 3000);
  const checkerPort = process.env.PRIVATE_CHECKER_PORT;
  if (checkerPort !== undefined && (!/^[1-9]\d{0,4}$/.test(checkerPort) ||
      Number(checkerPort) > 65535 || Number(checkerPort) === port)) {
    throw new Error('PRIVATE_CHECKER_PORT must be a valid TCP port different from PORT.');
  }
  const pool = require('./db');
  const readiness = createReadiness(pool);
  await readiness.checkStartupDatabase();
  const app = express();
  app.disable('x-powered-by');
  // Exactly one trusted hop: Nginx. Backend has no published host port.
  app.set('trust proxy', 1);
  const auth = await createAuth(pool, readiness);
  app.use('/api/auth', auth.router);
  app.use('/api/courses', createCourses(pool, auth));
  app.use('/api/watchlist', createWatchlist(pool, auth));
  const sync = createDepartmentSync(pool);
  let checkerApp;
  if (checkerPort === undefined) {
    app.use('/api/internal/sync', sync);
  } else {
    checkerApp = express();
    checkerApp.disable('x-powered-by');
    checkerApp.disable('trust proxy');
    checkerApp.enable('private checker listener');
    // Express also handles HEAD and OPTIONS for matching routes by default.
    checkerApp.use('/api/internal/sync', (req, res, next) => {
      if (req.method === 'GET' || req.method === 'POST') return next();
      res.status(404).json({ error: 'Not found' });
    }, sync);
    finishRoutes(checkerApp);
  }

  app.get('/api/health', async (req, res) => {
    try {
      await pool.query({ sql: 'SELECT 1', timeout: 5000 });
      res.json({ status: 'ok', database: 'connected' });
    } catch (error) {
      console.error('Database health check failed:', error.code || 'UNKNOWN');
      res.status(503).json({ status: 'error', database: 'unavailable' });
    }
  });
  app.get('/api/ready', async (req, res) => {
    const body = await readiness.snapshot();
    res.set('Cache-Control', 'no-store').status(body.status === 'ready' ? 200 : 503).json(body);
  });

  finishRoutes(app);
  // Report browser health only after any required checker listener is accepting connections.
  const checkerServer = checkerApp ? await listen(checkerApp, Number(checkerPort)) : null;
  const server = await listen(app, port);
  const servers = checkerServer ? [server, checkerServer] : [server];
  console.log('Backend listening');

  async function shutdown() {
    const deadline = setTimeout(() => process.exit(1), 10000);
    deadline.unref();
    try {
      await Promise.all(servers.map(listener => new Promise(resolve => listener.close(resolve))));
      await auth.close();
      await pool.end();
      clearTimeout(deadline);
    } catch {
      process.exitCode = 1;
    }
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
main().catch(error => {
  console.error('Backend startup failed:', error.code || error.message);
  process.exit(1);
});
