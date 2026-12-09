const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const browserPort = '13000';
const checkerPort = '3002';
const browser = `http://127.0.0.1:${browserPort}`;
const checker = `http://127.0.0.1:${checkerPort}`;
const targets = '/api/internal/sync/targets';
const department = '/api/internal/sync/department';
const bearer = { Authorization: `Bearer ${process.env.CHECKER_API_TOKEN}` };
const forwarded = { 'X-Forwarded-Proto': 'https', Forwarded: 'proto=https' };
const snapshot = { subject: 'CS', term: '202710', sections: [{
  course: 'CS 100', title: 'Roadmap to Computing', crn: '12345', section: '001',
  status: 'OPEN', max_enrollment: 30, current_enrollment: 20,
}] };

function submit(origin, headers, body = JSON.stringify(snapshot)) {
  return fetch(origin + department, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body,
  });
}

async function withBackend(privateCheckerPort, exercise) {
  const env = { ...process.env, PORT: browserPort, APP_ENV: 'production', APP_ORIGIN: 'https://example.invalid' };
  if (privateCheckerPort) env.PRIVATE_CHECKER_PORT = privateCheckerPort;
  else delete env.PRIVATE_CHECKER_PORT;
  const child = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  try {
    for (let attempt = 0; attempt < 100 && child.exitCode === null && !output.includes('Backend listening'); attempt++) {
      await delay(100);
    }
    assert.match(output, /Backend listening/);
    await exercise();
  } finally {
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null], output);
  }
}

async function main() {
  await withBackend(undefined, async () => {
    await assert.rejects(fetch(checker + targets), error => error.cause?.code === 'ECONNREFUSED');
    const response = await fetch(browser + targets, { headers: bearer });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'CHECKER_HTTPS_REQUIRED');
    assert.equal((await fetch(browser + '/api/auth/me')).status, 400);
  });

  await withBackend(checkerPort, async () => {
    for (const headers of [forwarded, { ...forwarded, Authorization: 'Bearer wrong' }]) {
      assert.equal((await fetch(checker + targets, { headers })).status, 401);
      assert.equal((await submit(checker, headers, '{')).status, 401);
    }
    const response = await fetch(checker + targets, { headers: bearer });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { targets: [] });
    assert.equal((await submit(checker, bearer, '{')).status, 400);
    assert.equal((await submit(checker, bearer, '{}')).status, 400);
    const accepted = await submit(checker, bearer);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { courses: 1, sections: 1, status_changes: 0 });

    for (const path of ['/api/auth/me', '/api/auth/register', '/api/courses', '/api/watchlist', '/api/health']) {
      assert.equal((await fetch(checker + path, { headers: { ...bearer, ...forwarded } })).status, 404);
    }
    for (const method of ['HEAD', 'OPTIONS', 'PUT']) {
      assert.equal((await fetch(checker + targets, { method, headers: bearer })).status, 404);
    }
    const headers = { ...bearer, ...forwarded };
    assert.equal((await fetch(browser + targets, { headers })).status, 404);
    assert.equal((await submit(browser, headers)).status, 404);
    assert.equal((await fetch(browser + '/api/auth/me')).status, 400);
  });

  for (const origin of [browser, checker]) {
    await assert.rejects(fetch(origin + targets), error => error.cause?.code === 'ECONNREFUSED');
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
