import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred, reply } from './component-harness.mjs'

const user = { id: 1, username: 'watcher', email_verification_required: false }
async function provider(me) {
  const harness = await componentHarness(url => url.endsWith('/me') ? me.promise
    : Promise.resolve(url.endsWith('/logout') ? reply(204) : reply(200, { user })))
  return harness.mount('../src/auth.jsx', 'AuthProvider')
}

test('delayed /me 401 cannot undo successful login or change settled loading', async () => {
  const me = deferred(), host = await provider(me)
  await host.tree.props.value.login('watcher', 'password')
  await host.flush()
  const refresh = host.tree.props.value.refresh
  me.resolve(reply(401, { error: 'Expired' }))
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(host.tree.props.value.loading, false)
  assert.equal(host.tree.props.value.error, '')
  assert.equal(host.tree.props.value.refresh, refresh)
  host.unmount()
})

test('delayed /me success cannot restore the user after logout', async () => {
  const me = deferred(), host = await provider(me)
  await host.tree.props.value.login('watcher', 'password')
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  await host.tree.props.value.logout()
  me.resolve(reply(200, { user }))
  await host.flush()
  assert.equal(host.tree.props.value.user, null)
  assert.equal(host.tree.props.value.loading, false)
  assert.equal(host.tree.props.value.error, '')
  host.unmount()
})

test('only the latest overlapping session check can update authentication', async () => {
  const first = deferred(), second = deferred()
  let calls = 0
  const harness = await componentHarness(() => (++calls === 1 ? first : second).promise)
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  const latest = host.tree.props.value.refresh()
  second.resolve(reply(200, { user }))
  await latest; await host.flush()
  first.resolve(reply(503, { error: 'Old failure' })); await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(host.tree.props.value.error, '')
  assert.equal(host.tree.props.value.loading, false)
  host.unmount()
})

test('/me 503 followed by successful login clears the previous error', async () => {
  const me = deferred(), host = await provider(me)
  me.resolve(reply(503, { error: 'Unavailable' }))
  await host.flush()
  assert.match(host.tree.props.value.error, /Unable to check/)
  await host.tree.props.value.login('watcher', 'password')
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(host.tree.props.value.error, '')
  assert.equal(host.tree.props.value.loading, false)
  host.unmount()
})

test('initial session restoration sets the user and completes loading', async () => {
  const me = deferred(), host = await provider(me)
  assert.equal(host.tree.props.value.loading, true)
  me.resolve(reply(200, { user }))
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(host.tree.props.value.loading, false)
  assert.equal(host.tree.props.value.error, '')
  host.unmount()
})

test('the route guard directs users according to the server verification requirement', async () => {
  for (const [user, verificationPage, expected] of [
    [null, false, '/login'],
    [null, true, '/login'],
    [{ email_verified: false, email_verification_required: true }, false, '/verification-required'],
    [{ email_verified: false, email_verification_required: true }, true, 'Outlet'],
    [{ email_verified: true, email_verification_required: false }, false, 'Outlet'],
    [{ email_verified: false, email_verification_required: false }, false, 'Outlet'],
    [{ email_verified: false, email_verification_required: false }, true, '/dashboard'],
  ]) {
    const harness = await componentHarness(assert.fail, { user })
    const host = await harness.mount('../src/auth.jsx', 'RequireAuth', { verificationPage })
    assert.equal(host.tree.props.to ?? host.tree.type, expected)
  }
})

test('login resolves incomplete verification policy through /me and rejects an invalid session response', async () => {
  const restricted = { ...user, email_verification_required: true }
  for (const [loginUser, sessionUser] of [
    [{ id: 1 }, restricted],
    [{ email_verification_required: 'false' }, restricted],
    [{ id: 1 }, { id: 1 }],
    [{ id: 1 }, { email_verification_required: null }],
  ]) {
    let reads = 0
    const harness = await componentHarness(async url => url.endsWith('/login')
      ? reply(200, { user: loginUser })
      : ++reads === 1 ? reply(401) : reply(200, { user: sessionUser }))
    const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
    await host.flush()
    const login = host.tree.props.value.login('watcher', 'password')
    if (sessionUser === restricted) assert.equal(await login, restricted)
    else await assert.rejects(login, /Unable to check your session/)
    await host.flush()
    assert.equal(reads, 2)
    assert.equal(host.tree.props.value.user, sessionUser === restricted ? restricted : null)
    host.unmount()
  }
})

test('a contradictory access denial leaves a retry screen without reopening protected routes', async () => {
  const me = deferred(), host = await provider(me)
  me.resolve(reply(200, { user }))
  await host.flush()
  await host.tree.props.value.refresh(true)
  await host.flush()
  assert.equal(host.tree.props.value.user, null)
  assert.match(host.tree.props.value.error, /Unable to check/)
})
