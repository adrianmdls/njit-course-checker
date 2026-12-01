import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred, reply } from './component-harness.mjs'

const notifyButton = host => host.find(node => node.type === 'button' && node.props['aria-label']?.startsWith('Email notifications for'))

test('watchlist reloads auth for verification denial and displays unrelated failures normally', async () => {
  for (const response of [
    reply(403, { code: 'EMAIL_VERIFICATION_REQUIRED' }),
    reply(409, { code: 'ACCOUNT_CHANGED' }),
    reply(403, { error: 'Invalid request origin' }),
    null,
  ]) {
    const refreshes = []
    const harness = await componentHarness(async () => {
      if (!response) throw new TypeError('Network error')
      return response
    }, { user: { id: 1 }, refresh: verificationDenied => refreshes.push(verificationDenied) })
    const host = await harness.mount('../src/pages/Dashboard.jsx', 'default')
    await host.flush()
    if ((await response?.json())?.code) {
      assert.deepEqual(refreshes, [response.status === 403 ? true : undefined])
      assert.throws(() => host.find(node => node.props.role === 'alert'), /Element not found/)
    } else {
      assert.deepEqual(refreshes, [])
      assert.match(host.find(node => node.props.role === 'alert').props.children[0], /Unable to load your watchlist/)
    }
    host.unmount()
  }
})

test('inactive watched sections show Unavailable, last seen, and remain removable', async () => {
  const seen = '2026-11-17T12:00:00.000Z'
  const requests = []
  const harness = await componentHarness((url, options) => {
    requests.push({ url, options })
    return Promise.resolve(options.method === 'DELETE' ? reply(204) : reply(200, { sections: [{
      section_id: 42, course: 'CS 100', term: '202710', crn: '01234', section: '001',
      status: 'OPEN', is_active: false, max: 30, now: 20, last_checked_at: seen,
    }] }))
  })
  const host = await harness.mount('../src/pages/Dashboard.jsx', 'default')
  await host.flush()
  const row = host.find(node => node.type === 'tr' && node.props.key === 42)
  const cells = row.props.children
  assert.equal(cells[4].props.children[0], '—')
  assert.equal(cells[5].props.children[0], '—')
  const badge = host.find(node => node.type === 'span' && node.props.children.includes('Unavailable'))
  assert.ok(!badge.props.className.includes('bg-green'))
  assert.equal(cells[2].props.children[0], 'Spring 2027')
  assert.equal(cells[7].props.children[0].props.timestamp, seen)
  assert.ok(host.find(node => node.type === 'th' && node.props.children.includes('Last Checked')))
  const remove = host.find(node => node.type === 'button' && node.props['aria-label']?.startsWith('Remove CS 100'))
  assert.equal(remove.props.disabled, false)
  assert.match(cells[4].props.className,/text-right/)
  assert.match(cells[5].props.className,/text-right/)
  for (const index of [0,1,2,3]) assert.match(cells[index].props.className,/text-left/)
  for (const index of [6,7,8,9]) assert.match(cells[index].props.className,/text-center/)
  for (const label of ['Status','Last Checked','Notify','Remove']) assert.match(host.find(node=>node.type==='th' && node.props.children.includes(label)).props.className,/text-center/)
  assert.match(remove.props.className,/mx-auto/)
  const notify = notifyButton(host)
  assert.equal(notify.props.disabled, false)
  assert.equal(notify.props['aria-pressed'], false)
  const help=host.find(node=>node.props.id===notify.props['aria-describedby'])
  assert.match(help.props.children.join(''), /openings and closings.*verified email address/)
  assert.equal(requests.length, 1)
  assert.ok(host.find(node=>node.type==='colgroup'))
  assert.match(remove.props.title, /Remove CS 100/)
  assert.match(remove.props.className, /focus-visible:outline/)
  assert.ok(host.find(node => node.type === 'h2' && node.props.id === 'watchlist-heading'))
  assert.ok(host.find(node => node.type?.name === 'CourseAvailabilityInfo'))
  await remove.props.onClick(); await host.flush()
  assert.equal(requests.at(-1).url, '/api/watchlist/42')
  assert.equal(requests.at(-1).options.method, 'DELETE')
  assert.ok(host.find(node => node.type === 'p' && node.props.children.includes('Your watchlist is empty.')))
  host.unmount()
})

test('Notify saves both boolean states, prevents duplicate clicks, and preserves state on failure', async () => {
  const section = { section_id: 42, course: 'CS 100', term: '202710', section: '001', notifications_enabled: false }
  const updates = []
  let authRefreshes = 0
  const harness = await componentHarness((url, options) => {
    if (options.method !== 'PATCH') return Promise.resolve(reply(200, { sections: [section] }))
    const response = deferred()
    updates.push({ url, options, response })
    return response.promise
  }, { user: { id: 5, email_verified: false }, refresh() { authRefreshes++ } })
  const host = await harness.mount('../src/pages/Dashboard.jsx', 'default')
  await host.flush()

  const toggle = () => notifyButton(host)
  const saved = enabled => reply(200, { section_id: 42, notifications_enabled: enabled })
  const initial = toggle()
  const enabling = initial.props.onClick()
  await initial.props.onClick()
  await host.flush()
  assert.equal(updates.length, 1)
  const [{ url, options }] = updates
  assert.equal(url, '/api/watchlist/42')
  assert.equal(options.credentials, 'same-origin')
  assert.equal(options.headers['X-Requested-With'], 'NJIT-Course-Checker')
  assert.equal(options.headers['X-Expected-User-Id'], '5')
  assert.equal(options.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(options.body), { notifications_enabled: true })
  assert.equal(toggle().props['aria-busy'], true)
  assert.equal(toggle().props.disabled, true)
  assert.equal(toggle().props['aria-pressed'], false)
  updates[0].response.resolve(saved(true))
  await enabling
  await host.flush()
  assert.equal(toggle().props['aria-pressed'], true)
  assert.equal(toggle().props['aria-busy'], false)

  for (const fail of [response => response.resolve(reply(503)), response => response.reject(new Error('Network error'))]) {
    const disabling = toggle().props.onClick()
    assert.deepEqual(JSON.parse(updates.at(-1).options.body), { notifications_enabled: false })
    fail(updates.at(-1).response)
    await disabling
    await host.flush()
    assert.equal(toggle().props['aria-pressed'], true)
    assert.equal(toggle().props.disabled, false)
    assert.match(host.find(node => node.props.role === 'alert').props.children.join(''), /Unable to save your notification preference/)
  }
  const disabling = toggle().props.onClick()
  updates.at(-1).response.resolve(saved(false))
  await disabling
  await host.flush()
  assert.equal(toggle().props['aria-pressed'], false)
  assert.throws(() => host.find(node => node.props.role === 'alert'), /Element not found/)

  const expired = toggle().props.onClick()
  updates.at(-1).response.resolve(reply(401))
  await expired
  await host.flush()
  assert.equal(authRefreshes, 1)
  assert.equal(toggle().props['aria-pressed'], false)
  const changed = toggle().props.onClick()
  updates.at(-1).response.resolve(reply(409, { code: 'ACCOUNT_CHANGED' }))
  await changed
  await host.flush()
  assert.equal(authRefreshes, 2)
  assert.equal(toggle().props['aria-pressed'], false)

  const oldResponse = toggle().props.onClick()
  host.unmount()
  assert.ok(updates.at(-1).options.signal.aborted)
  updates.at(-1).response.resolve(reply(401))
  await oldResponse
  assert.equal(authRefreshes, 2, 'a response for the old dashboard cannot refresh the new session')
})

test('watchlist preserves varied course codes, terms, statuses and historical observations', async () => {
  const fixtures=[
    {section_id:1,course:'CS 100',term:'202710',status:'OPEN',last_checked_at:'2000-01-01T00:00:00Z'},
    {section_id:2,course:'MATH 333A',term:'202695',status:'CLOSED',last_checked_at:'2026-11-17T01:00:00Z'},
    {section_id:3,course:'LONGCODE 1234567890',term:'202611',status:'CANCELLED',last_checked_at:null},
  ].map(row=>({...row,is_active:true,crn:'01234',section:'H01',max:40,now:30}))
  const host=await (await componentHarness(()=>Promise.resolve(reply(200,{sections:fixtures})))).mount('../src/pages/Dashboard.jsx','default')
  await host.flush()
  for (const [index,term] of ['Spring 2027','Winter 2026–2027','202611'].entries()) {
    const row=host.find(node=>node.type==='tr' && node.props.key===index+1)
    assert.equal(row.props.children[1].props.children[0].props.children[0],fixtures[index].course)
    assert.equal(row.props.children[2].props.children[0],term)
    assert.equal(row.props.children[7].props.children[0].props.timestamp,fixtures[index].last_checked_at)
    assert.equal(row.props.children.length,10)
  }
  host.unmount()
})
