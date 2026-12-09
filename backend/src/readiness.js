const { validateApplicationDatabase, validateRuntimeDatabase } = require('./db-readiness');

function cacheCheck(check, ttl) {
  let result, expires = 0, pending;
  return () => {
    if (performance.now() < expires) return result;
    pending ??= check().catch(() => false).then(value => {
      result = value;
      expires = performance.now() + ttl;
      pending = undefined;
      return value;
    });
    return pending;
  };
}

function workerHealthUrl(env) {
  let url;
  try { url = new URL(env.EMAIL_WORKER_HEALTH_URL ?? 'http://127.0.0.1:3001/health'); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Set EMAIL_WORKER_HEALTH_URL to an HTTP(S) health URL without credentials, query or fragment.');
  }
  return url;
}

function createReadiness(pool, env = process.env) {
  const emailEnabled = env.EMAIL_ENABLED === 'true';
  const url = emailEnabled ? workerHealthUrl(env) : null;
  const checkStartupDatabase = () => validateApplicationDatabase(pool, emailEnabled);
  const databaseReady = cacheCheck(async () => {
    await validateRuntimeDatabase(pool);
    return true;
  }, 10000);
  const emailDeliveryReady = emailEnabled ? cacheCheck(async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    return (await response.json()).status === 'ready';
  }, 5000) : async () => true;

  return {
    checkStartupDatabase, emailDeliveryReady,
    async snapshot() {
      const [database, email] = await Promise.all([databaseReady(), emailDeliveryReady()]);
      return {
        status: database && email ? 'ready' : 'unavailable',
        database: database ? 'ready' : 'unavailable',
        email: emailEnabled ? (email ? 'ready' : 'unavailable') : 'disabled',
      };
    },
  };
}

module.exports = createReadiness;
