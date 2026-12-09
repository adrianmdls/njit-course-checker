import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred, reply } from './component-harness.mjs'
import { readReturnTo } from '../src/authNavigation.js'

test('post-authentication destinations stay on registered application pages', () => {
  assert.equal(readReturnTo('/account?view=profile#settings'), '/account?view=profile#settings')
  assert.equal(readReturnTo('/dashboard/'), '/dashboard/')
  for (const target of ['//example.invalid/account', 'https://example.invalid/account', '/login', '/verify-email', '/account/other', '/account\\evil']) {
    assert.equal(readReturnTo(target), undefined)
  }
})

const user = { id: 1, username: 'watcher', email_verification_required: false }

test('password rotation coordinates the cookie change and keeps the current account mounted', async () => {
  const window = new EventTarget()
  const rolling = deferred()
  const requests = []
  const locks = []
  window.navigator = { locks: { request(key, options, run) { locks.push(options.mode); return run() } } }
  const harness = await componentHarness(async (url, options) => {
    requests.push(url)
    if (url.endsWith('/change-password')) {
      assert.equal(options.headers['X-Expected-User-Id'], String(user.id))
      assert.equal(options.headers['X-Requested-With'], 'NJIT-Course-Checker')
      return rolling.promise
    }
    return reply(200, { user })
  }, undefined, { window })
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  await host.flush()
  const operation = host.tree.props.value.changePassword({ currentPassword: 'fixture original',
    newPassword: 'fixture replacement', confirmNewPassword: 'fixture replacement' })
  window.dispatchEvent(new Event('focus'))
  assert.deepEqual(requests, ['/api/auth/me', '/api/auth/change-password'])
  rolling.resolve(reply(200, { session: 'rotated' }))
  assert.equal((await operation).session, 'rotated')
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(host.tree.props.value.loading, false)
  assert.deepEqual(locks, ['exclusive'])
  host.unmount()
})

test('a wrong deletion password preserves authentication and successful deletion clears it', async () => {
  const storageWrites = []
  const window = Object.assign(new EventTarget(), { localStorage: { setItem: (...args) => storageWrites.push(args) } })
  const harness = await componentHarness(async (url, options) => {
    if (url.endsWith('/me')) return reply(200, { user })
    assert.equal(url, '/api/auth/delete-account')
    assert.equal(options.headers['X-Expected-User-Id'], String(user.id))
    if (JSON.parse(options.body).currentPassword === 'wrong') return reply(400, { fields: { currentPassword: 'Incorrect' } })
    return reply(204)
  }, undefined, { window })
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  await host.flush()
  await assert.rejects(host.tree.props.value.deleteAccount('wrong'), error => error.fields.currentPassword === 'Incorrect')
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  assert.equal(storageWrites.length, 0)
  await host.tree.props.value.deleteAccount('fixture password')
  await host.flush()
  assert.equal(host.tree.props.value.user, null)
  assert.equal(storageWrites.length, 1)
  host.unmount()
})

test('a stale-account deletion rejects after refreshing the actual signed-in account', async () => {
  const next = { ...user, id: 2 }
  let current = user
  const harness = await componentHarness(async (url, options) => {
    if (url.endsWith('/me')) return reply(200, { user: current })
    assert.equal(options.headers['X-Expected-User-Id'], '1')
    current = next
    return reply(409, { code: 'ACCOUNT_CHANGED' })
  })
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  await host.flush()
  await assert.rejects(host.tree.props.value.deleteAccount('fixture password'), { code: 'ACCOUNT_CHANGED' })
  await host.flush()
  assert.equal(host.tree.props.value.user, next)
  host.unmount()
})

test('tabs re-read the shared session after login, account change, verification and logout', async () => {
  const windows = [new EventTarget(), new EventTarget()]
  let session = null
  const second = { id: 2, username: 'second', email_verification_required: true }
  for (const window of windows) {
    window.localStorage = {
      setItem(key, newValue) {
        assert.match(newValue, /^\d+-0\.\d+$/)
        for (const other of windows.filter(other => other !== window)) {
          other.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
        }
      },
    }
  }
  const hosts = []
  for (const window of windows) {
    const harness = await componentHarness(async (url, options) => {
      if (url.endsWith('/login')) {
        session = JSON.parse(options.body).identifier === user.username ? user : second
      } else if (url.endsWith('/logout')) {
        assert.equal(options.headers['X-Expected-User-Id'], String(session.id))
        session = null
        return reply(204)
      }
      return session ? reply(200, { user: session }) : reply(401)
    }, undefined, { window })
    hosts.push(await harness.mount('../src/auth.jsx', 'AuthProvider'))
  }
  const [first, other] = hosts
  await first.tree.props.value.login(user.username, 'password')
  await other.flush()
  assert.equal(other.tree.props.value.user, user)
  await other.tree.props.value.login(second.username, 'password')
  await first.flush()
  assert.equal(first.tree.props.value.user, second)
  session = { ...second, email_verification_required: false }
  await first.tree.props.value.verificationChanged()
  await other.flush()
  assert.equal(other.tree.props.value.user, session)
  await other.tree.props.value.logout()
  await first.flush()
  assert.equal(first.tree.props.value.user, null)
  hosts.forEach(host => host.unmount())
})

test('returning to a tab revalidates without a broadcast and ignores older session responses', async () => {
  const oldest = deferred()
  const second = { ...user, id: 2, username: 'second' }
  const window = new EventTarget()
  const document = new EventTarget()
  let reads = 0
  const harness = await componentHarness(async () => {
    reads++
    if (reads === 1) return oldest.promise
    return reads < 4 ? reply(200, { user: second }) : reply(401)
  }, undefined, { window, document })
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  window.dispatchEvent(new Event('focus'))
  await host.flush()
  oldest.resolve(reply(200, { user }))
  await host.flush()
  assert.equal(host.tree.props.value.user, second)
  document.visibilityState = 'visible'
  document.dispatchEvent(new Event('visibilitychange'))
  await host.flush()
  assert.equal(host.tree.props.value.user, second)
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  await host.flush()
  assert.equal(host.tree.props.value.user, null)
  host.unmount()
})

test('a failed local login keeps the session established by another tab', async () => {
  const failedLogin = deferred(), oldRead = deferred()
  const window = new EventTarget()
  let reads = 0
  const harness = await componentHarness(async url => {
    if (url.endsWith('/login')) return failedLogin.promise
    if (++reads === 1) return reply(401)
    if (reads === 2) return oldRead.promise
    return reply(200, { user })
  }, undefined, { window })
  const host = await harness.mount('../src/auth.jsx', 'AuthProvider')
  const failure = assert.rejects(host.tree.props.value.login('wrong', 'password'), /Invalid credentials/)
  window.dispatchEvent(Object.assign(new Event('storage'), { key: 'njit:session-change', newValue: 'changed' }))
  failedLogin.resolve(reply(401, { error: 'Invalid credentials' }))
  await failure
  oldRead.resolve(reply(401))
  await host.flush()
  assert.equal(host.tree.props.value.user, user)
  host.unmount()
})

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
    const harness = await componentHarness(assert.fail, { user: user && { id: 1, ...user } })
    const host = await harness.mount('../src/auth.jsx', 'RequireAuth', { verificationPage })
    assert.equal(host.tree.props.to ?? host.tree.type, expected)
  }
})

test('the protected route outlet changes key when a verified account changes', async () => {
  const auth = { user }
  const harness = await componentHarness(assert.fail, auth)
  const host = await harness.mount('../src/auth.jsx', 'RequireAuth')
  assert.equal(host.tree.type, 'Outlet')
  assert.equal(host.tree.props.key, user.id)
  auth.user = { ...user, id: 2 }
  host.render()
  assert.equal(host.tree.type, 'Outlet')
  assert.equal(host.tree.props.key, 2)
  auth.user = null
  host.render()
  assert.equal(host.tree.props.to, '/login')
  host.unmount()
})

test('login resolves incomplete verification policy through /me and rejects an invalid session response', async () => {
  const restricted = { ...user, email_verification_required: true }
  for (const [loginUser, sessionUser] of [
    [{ id: 1 }, restricted],
    [{ email_verification_required: 'false' }, restricted],
    [{ id: 1 }, { id: 1 }],
    [{ id: 1 }, { email_verification_required: null }],
    [{ email_verification_required: false }, { email_verification_required: false }],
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
