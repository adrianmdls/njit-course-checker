const express = require('express');
const createAuth = require('./auth');
const createDepartmentSync = require('./department-sync');
const createCourses = require('./courses');
const createWatchlist = require('./watchlist');
const createReadiness = require('./readiness');

async function main() {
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
  app.use('/api/internal/sync', createDepartmentSync(pool));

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

  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((error, req, res, next) => {
    console.error('Request failed:', error.code || 'UNKNOWN');
    const databaseError = /^(ER_|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|PROTOCOL_)/.test(error.code || '') || error.message === 'Queue limit reached.';
    const status = error.type === 'entity.too.large' ? 413 : error.type === 'entity.parse.failed' ? 400 : databaseError ? 503 : 500;
    res.status(status).json({ error: status === 400 ? 'Invalid JSON' : status === 413 ? 'Request too large' : status === 503 ? 'Service temporarily unavailable' : 'Internal server error' });
  });

  const server = app.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => {
    console.log('Backend listening');
  });

  async function shutdown() {
    const deadline = setTimeout(() => process.exit(1), 10000);
    deadline.unref();
    server.close(async () => {
      try {
        await auth.close();
        await pool.end();
        clearTimeout(deadline);
      } catch {
        process.exitCode = 1;
      }
    });
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

}
main().catch(error => {
  console.error('Backend startup failed:', error.code || error.message);
  process.exit(1);
});
