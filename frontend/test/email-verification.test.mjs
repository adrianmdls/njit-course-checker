import assert from 'node:assert/strict'
import { test } from 'node:test'
import { componentHarness, deferred, reply } from './component-harness.mjs'

const token = Buffer.alloc(32, 42).toString('base64url')
const user = { id: 1, email: 'watcher@example.invalid', email_verified: false, email_verification_required: true }
const verify = '../src/pages/VerifyEmail.jsx'
const requiredPage = '../src/pages/VerificationRequired.jsx'
const alert = host => host.find(node => node.props.role === 'alert').props.children.join('')
const submit = host => host.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
const resendButton = host => host.find(node => node.type === 'button').props

test('delivery delays show guidance while preserving resend and clear when the worker recovers', async () => {
  let checkDelivery
  const auth = { user: { ...user, email_delivery_delayed: true }, async refresh(denied, options) {
    assert.equal(denied, false)
    assert.equal(options.background, true)
    auth.user = user
  } }
  const harness = await componentHarness(assert.fail, auth, {
    setInterval: (callback, interval) => {
      assert.equal(interval, 15000)
      checkDelivery = callback
    },
    clearInterval: () => { checkDelivery = undefined },
  })
  const host = await harness.mount(requiredPage, 'default')
  assert.equal(resendButton(host).disabled, false)
  assert.match(host.find(node => node.props.role === 'status').props.children.join(''), /Delivery may be delayed\. If your link expires, request a new verification email\./)
  await checkDelivery()
  host.render()
  assert.throws(() => host.find(node => node.props.role === 'status'), /Element not found/)
  assert.equal(checkDelivery, undefined)
})

test('the manual verification check shows pending and still-unverified status', async () => {
  const session = deferred()
  const harness = await componentHarness(assert.fail, { user, refresh: (_denied, options) => {
    assert.equal(options.background, true)
    return session.promise
  } })
  const host = await harness.mount(requiredPage, 'default')
  const check = label => host.find(node => node.type === 'button' && node.props.children.includes(label)).props
  const pending = check('Check verification status').onClick()
  await host.flush()
  assert.equal(check('Checking…').disabled, true)
  session.resolve(user)
  await pending
  await host.flush()
  assert.equal(check('Check verification status').disabled, false)
  assert.equal(host.find(node => node.props.role === 'status').props.children[0], 'Your email is still unverified.')
  host.unmount()
})

async function verification(fetch, { link = { token, id: 'flow', expiresAt: Date.now() + 60000 }, auth = { user }, clearLink = () => {} } = {}) {
  const harness = await componentHarness(fetch, auth, {}, { useOutletContext: () => ({ link, clearLink }) })
  return harness.mount(verify, 'default')
}

test('fragment token must be canonical and the fragment is replaced with only a flow ID in history', async () => {
  for (const [hash, expected] of [
    [`#token=${token}`, token], ['#token=', null], ['#token=short', null],
    [`#token=${token.slice(0, -1)}B`, null], [`#token=${token}&token=${token}`, null],
  ]) {
    let location = { pathname: '/verify-email', hash, key: 'link' }
    const harness = await componentHarness(assert.fail, {}, {}, {
      useLocation: () => location,
      useNavigate: () => (path, options) => {
        assert.equal(path, '/verify-email')
        assert.equal(options.replace, true)
        assert.equal(options.state.verification !== undefined, expected !== null)
        assert.equal(options.state.invalidVerification, expected === null)
        assert.equal(JSON.stringify(options.state).includes(token), false)
        location = { pathname: path, hash: '', key: 'clean-url', state: options.state }
      },
    })
    const host = await harness.mount('../src/layouts/VerificationFlow.jsx', 'default')
    host.render()
    await host.flush()
    assert.equal(host.tree.props.context.link?.token ?? null, expected)
    host.unmount()
  }
})

test('missing or malformed links have an explanation and make no request', async () => {
  const host = await verification(assert.fail, { link: null, auth: { user: null } })
  assert.match(alert(host), /missing its token/)
  assert.equal(host.find(node => node.type === 'Link').props.to, '/login')
})

test('signed-out users with a link are sent to login with the flow ID', async () => {
  const host = await verification(assert.fail, { auth: { user: null } })
  assert.equal(host.tree.type, 'Navigate')
  assert.equal(host.tree.props.to, '/login')
  assert.equal(JSON.stringify(host.tree.props.state), '{"verification":"flow"}')
})

test('verification waits for confirmation, blocks duplicate requests, and clears the token before session refresh', async () => {
  const response = deferred()
  const events = []
  const auth = { user, verificationChanged: () => {
    events.push('refreshed')
    auth.user = { ...user, email_verified: true, email_verification_required: false }
  } }
  const host = await verification((path, request) => {
    assert.equal(path, '/api/auth/verify-email')
    assert.equal(request.method, 'POST')
    assert.equal(request.credentials, 'same-origin')
    assert.equal(request.headers['X-Requested-With'], 'NJIT-Course-Checker')
    assert.equal(request.headers['X-Expected-User-Id'], String(user.id))
    assert.equal(JSON.parse(request.body).token, token)
    events.push('posted')
    return response.promise
  }, { auth, clearLink: () => events.push('cleared') })
  assert.deepEqual(events, [])
  assert.equal(host.find(node => node.type === 'Link').props.to, '/verification-required')
  const pending = submit(host)
  await submit(host)
  await host.flush()
  assert.deepEqual(events, ['posted'])
  assert.equal(host.find(node => node.props.type === 'submit').props.disabled, true)
  response.resolve(reply(204))
  await pending
  await host.flush()
  assert.deepEqual(events, ['posted', 'cleared', 'refreshed'])
  assert.equal(host.tree.type, 'Navigate')
  assert.equal(host.tree.props.to, '/dashboard')
})

test('verification failures use safe copy and allow the account to be switched', async () => {
  for (const [status, message] of [[400, /replaced or already used/], [503, /currently unavailable/], [500, /Unable to verify/], [null, /Unable to verify/]]) {
    let signedOut = false
    const host = await verification(async () => {
      if (status === null) throw new Error(token)
      return reply(status, { error: token })
    }, { auth: { user, logout: () => { signedOut = true } } })
    await submit(host)
    await host.flush()
    assert.match(alert(host), message)
    assert.equal(alert(host).includes(token), false)
    await host.find(node => node.type === 'button' && node.props.children.includes('Use a different account')).props.onClick()
    assert.equal(signedOut, true)
  }
})

test('resend blocks duplicate requests before and after success and keeps queued feedback through expiration', async () => {
  const response = deferred()
  let sent = 0, now = 1000, tick
  const harness = await componentHarness((path, request) => {
    sent++
    assert.equal(path, '/api/auth/resend-verification')
    assert.equal(request.headers['X-Requested-With'], 'NJIT-Course-Checker')
    assert.equal(request.headers['X-Expected-User-Id'], String(user.id))
    assert.equal(request.body, '{}')
    return response.promise
  }, { user, verificationChanged() {}, refresh: async () => user }, {
    Date: class extends Date { static now() { return now } },
    setInterval: callback => { tick = callback },
    clearInterval: () => { tick = undefined },
  })
  const host = await harness.mount(requiredPage, 'default')
  assert.equal(host.find(node => node.type === 'strong').props.children[0], user.email)
  const pending = resendButton(host).onClick()
  await resendButton(host).onClick()
  await host.flush()
  assert.equal(sent, 1)
  assert.equal(resendButton(host).disabled, true)
  response.resolve(reply(202, { verification_cooldown_ms: 2900 }))
  await pending
  await host.flush()
  const queued = () => host.find(node => node.props.role === 'status').props.children.join('')
  assert.match(queued(), /Verification email queued/)
  assert.equal(resendButton(host).children.join(''), 'Resend available in 3s')
  await resendButton(host).onClick()
  assert.equal(sent, 1)
  await host.find(node => node.type === 'button' && node.props.children.includes('Check verification status')).props.onClick()
  now += 2000
  tick()
  await host.flush()
  assert.equal(resendButton(host).children.join(''), 'Resend available in 1s')
  assert.match(queued(), /Verification email queued/)
  now += 1000
  tick()
  await host.flush()
  assert.equal(resendButton(host).disabled, false)
  assert.equal(tick, undefined)
  assert.match(queued(), /Verification email queued/)
})

test('a restored unverified account uses its own remaining cooldown', async () => {
  const now = 1000
  const auth = { user: { ...user, verification_cooldown_ms: 4900, verificationCooldownUntil: now + 4900 } }
  const harness = await componentHarness(assert.fail, auth, {
    Date: class extends Date { static now() { return now } },
    setInterval() {},
    clearInterval() {},
  })
  const restored = await harness.mount(requiredPage, 'default')
  assert.equal(resendButton(restored).children.join(''), 'Resend available in 5s')
  assert.equal(resendButton(restored).disabled, true)
  assert.match(restored.find(node => node.props.role === 'status').props.children.join(''), /Verification email queued/)
  restored.unmount()
  // RequireAuth keys the page outlet by user ID when the account changes.
  auth.user = { ...user, id: 2 }
  const switched = await harness.mount(requiredPage, 'default')
  assert.equal(resendButton(switched).disabled, false)
})

test('resend respects both forms of Retry-After and releases the button at the deadline', async () => {
  const start = Date.parse('2026-01-01T00:00:00Z')
  for (const header of ['3', new Date(start + 3000).toUTCString()]) {
    let now = start, tick, calls = 0
    const harness = await componentHarness(async () => {
      calls++
      return reply(429, {}, { 'Retry-After': header })
    }, { user }, {
      Date: class extends Date { static now() { return now } },
      setInterval: callback => { tick = callback },
      clearInterval: () => { tick = undefined },
    })
    const host = await harness.mount(requiredPage, 'default')
    await resendButton(host).onClick()
    await host.flush()
    assert.deepEqual([...resendButton(host).children], ['Resend available in 3s'])
    assert.equal(resendButton(host).disabled, true)
    await resendButton(host).onClick()
    assert.equal(calls, 1)
    now += 2000
    tick()
    await host.flush()
    assert.deepEqual([...resendButton(host).children], ['Resend available in 1s'])
    now += 1000
    tick()
    await host.flush()
    assert.equal(resendButton(host).disabled, false)
    assert.equal(tick, undefined)
  }
})

test('a resend conflict refreshes authentication and failures leave the button available', async () => {
  let refreshes = 0
  for (const [status, message] of [[409, null], [429, /Too many requests/], [503, /currently unavailable/],
    [500, /Unable to request/], [null, /Unable to request/]]) {
    const harness = await componentHarness(async () => {
      if (status === null) throw new Error('offline')
      return reply(status, {})
    }, { user, refresh: () => { refreshes++ } })
    const host = await harness.mount(requiredPage, 'default')
    await resendButton(host).onClick()
    await host.flush()
    if (message) assert.match(alert(host), message)
    assert.equal(resendButton(host).disabled, false)
  }
  assert.equal(refreshes, 1)
})

test('email correction uses the expected account, blocks duplicate requests and refreshes the signed-in address', async () => {
  const response = deferred()
  const address = 'corrected+alias@example.invalid'
  const requests = []
  const auth = { user, async verificationChanged(options) {
    assert.equal(options.background, true)
    auth.user = { ...user, email: address }
  } }
  const harness = await componentHarness((path, request) => {
    requests.push(path)
    assert.equal(request.headers['X-Requested-With'], 'NJIT-Course-Checker')
    assert.equal(request.headers['X-Expected-User-Id'], String(user.id))
    assert.equal(JSON.parse(request.body).email, address)
    return response.promise
  }, auth)
  const host = await harness.mount(requiredPage, 'default')
  const field = () => host.find(node => node.props.id === 'correct-email').props
  field().onChange({ target: { value: address } })
  await host.flush()
  const pending = submit(host)
  await submit(host)
  await resendButton(host).onClick()
  await host.flush()
  assert.deepEqual(requests, ['/api/auth/change-email'])
  assert.equal(host.find(node => node.props.type === 'submit').props.disabled, true)
  response.resolve(reply(202, { verification_cooldown_ms: 60000 }))
  await pending
  await host.flush()
  assert.equal(host.find(node => node.type === 'strong').props.children[0], address)
  assert.equal(field().value, '')
  assert.match(host.find(node => node.props.role === 'status').props.children.join(''), /Email address updated/)
  assert.match(resendButton(host).children.join(''), /Resend available in \d+s/)
  assert.equal(host.find(node => node.props.type === 'submit').props.disabled, true)
  host.unmount()
})

test('correction attaches duplicate errors to the email field and refreshes a stale account', async () => {
  let refreshes = 0
  const conflict = 'This email address is already in use.'
  let response = reply(409, { fields: { email: conflict } })
  const harness = await componentHarness(async () => response, { user, refresh: () => { refreshes++ } })
  const host = await harness.mount(requiredPage, 'default')
  await submit(host)
  await host.flush()
  assert.equal(alert(host), conflict)
  const field = host.find(node => node.props.id === 'correct-email').props
  assert.equal(field['aria-invalid'], true)
  assert.equal(field['aria-describedby'], 'correct-email-error')
  assert.equal(refreshes, 0)
  response = reply(409, { code: 'ACCOUNT_CHANGED' })
  await submit(host)
  assert.equal(refreshes, 1)
})
