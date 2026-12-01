import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred, reply } from './component-harness.mjs'

const notifyButton = host => host.find(node => node.type === 'button' && node.props.role === 'switch')
const removeButton = (host, course = '') => host.find(node => node.type === 'button' && node.props['aria-label']?.startsWith(`Remove ${course}`))
const button = (host, text) => host.find(node => node.type === 'button' && node.props.children.includes(text))
const watchlistHeading = host => host.find(node => node.props.id === 'watchlist-heading')
const removalPopover = host => host.find(node => node.props.id === 'watchlist-removal')
const watchedSection = { section_id: 42, course: 'CS 100', term: '202710', section: '001', crn: '01234', status: 'OPEN' }

function summary(host) {
  const list = host.find(node => node.props.id === 'watchlist-summary')
  return Object.fromEntries(list.props.children.filter(node => node?.type === 'div').map(node => {
    const [term, count] = node.props.children
    return [term.props.children[0], count.props.children[0]]
  }))
}

async function mountDashboard(fetch, auth, window) {
  const harness = await componentHarness(fetch, auth, window ? { window } : undefined)
  return harness.mount('../src/pages/Dashboard.jsx', 'default')
}

async function openRemoval(host, trigger = {}, course) {
  const ref = removalPopover(host).props.ref
  ref.current ??= {
    open: false,
    dataset: {},
    style: { setProperty(key, value) { this[key] = value } },
    contains(target) { return target === this },
    getBoundingClientRect() { return { width: 288, height: 118 } },
    matches(selector) { return selector === ':popover-open' && this.open },
    showPopover() { this.open = true },
    hidePopover() { this.open = false },
  }
  trigger.getBoundingClientRect ??= () => ({ left: 720, right: 762, top: 250, bottom: 290 })
  trigger.contains ??= target => target === trigger
  removeButton(host, course).props.onClick({ currentTarget: trigger })
  await host.flush()
  assert.equal(ref.current.open, true)
  return ref.current
}

test('watchlist sorting is deterministic, preserves source order, and shares effective statuses with counts', async () => {
  const fixtures = Object.freeze([
    { section_id: 9, status: 'CANCELLED' },
    { section_id: 12, status: 'OPEN', section: null },
    { section_id: 5, status: 'OPEN', section: 'H10' },
    { section_id: 11, status: 'OPEN', is_active: false, term: '202795' },
    { section_id: 2, status: 'OPEN', course: 'CS 20' },
    { section_id: 7, status: 'OPEN', course: 'CS 100A' },
    { section_id: 8, status: 'CLOSED', term: '202795' },
    { section_id: 4, status: 'OPEN', section: 'H2' },
    { section_id: 10, status: null },
    { section_id: 6, status: 'OPEN', term: '202690' },
    { section_id: 3, status: 'OPEN', section: 'H2' },
    { section_id: 1, status: 'OPEN', term: '202795' },
  ].map(row => Object.freeze({ ...watchedSection, ...row })))
  const inputOrder = fixtures.map(row => row.section_id)
  const host = await mountDashboard(async () => reply(200, { sections: fixtures }))
  await host.flush()
  const rows = host.find(node => node.type === 'tbody').props.children
  assert.deepEqual(rows.map(row => row.props.key), [1, 2, 3, 4, 5, 12, 7, 6, 8, 9, 10, 11])
  assert.deepEqual(rows.map(row => row.props.children[6].props.children[0].props.children[0]),
    [...Array(8).fill('Open'), 'Closed', 'Cancelled', 'Unknown', 'Unavailable'])
  assert.deepEqual(summary(host), { Watched: 12, Open: 8, Closed: 1, Other: 3 })
  assert.deepEqual(fixtures.map(row => row.section_id), inputOrder)
  host.unmount()
})

test('summary waits for successful loads, uses refreshed availability, and hides zero Other', async () => {
  const reads = []
  const host = await mountDashboard(() => {
    const response = deferred()
    reads.push(response)
    return response.promise
  })
  assert.throws(() => summary(host), /Element not found/)
  reads[0].resolve(reply(503))
  await host.flush()
  assert.throws(() => summary(host), /Element not found/)
  button(host, 'Retry watchlist').props.onClick()
  await host.flush()
  reads[1].resolve(reply(200, { sections: [] }))
  await host.flush()
  assert.deepEqual(summary(host), { Watched: 0, Open: 0, Closed: 0 })

  button(host, 'Search Courses').props.onClick()
  await host.flush()
  reads[2].resolve(reply(200, { sections: [] }))
  await host.flush()
  const search = host.find(node => node.type?.name === 'SearchCourses')
  const add = search.props.onAdd({ ...watchedSection, id: watchedSection.section_id })
  reads[3].resolve(reply(201))
  await add
  await host.flush()
  assert.equal(host.find(node => node.type?.name === 'SearchCourses').props.courses[0].section_id, watchedSection.section_id)
  button(host, 'Watchlist').props.onClick()
  await host.flush()
  assert.throws(() => summary(host), /Element not found/)
  reads.at(-1).resolve(reply(200, { sections: [watchedSection] }))
  await host.flush()
  assert.deepEqual(summary(host), { Watched: 1, Open: 1, Closed: 0 })

  button(host, 'Search Courses').props.onClick()
  await host.flush()
  button(host, 'Watchlist').props.onClick()
  await host.flush()
  reads.at(-1).resolve(reply(200, { sections: [{ ...watchedSection, status: 'CLOSED' }] }))
  await host.flush()
  assert.deepEqual(summary(host), { Watched: 1, Open: 0, Closed: 1 })
  assert.equal(reads.length, 7, 'summary uses the existing list loads and Add request')
  host.unmount()
})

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
  assert.equal(notify.props['aria-checked'], false)
  const help=host.find(node=>node.props.id===notify.props['aria-describedby'])
  assert.match(help.props.children.join(''), /openings and closings.*verified email address/)
  assert.equal(requests.length, 1)
  assert.ok(host.find(node=>node.type==='colgroup'))
  assert.match(remove.props.title, /Remove CS 100/)
  assert.match(remove.props.className, /focus-visible:outline/)
  assert.ok(host.find(node => node.type === 'h2' && node.props.id === 'watchlist-heading'))
  assert.ok(host.find(node => node.type?.name === 'CourseAvailabilityInfo'))
  await openRemoval(host)
  assert.equal(requests.length, 1)
  await button(host, 'Remove').props.onClick()
  await host.flush()
  assert.equal(requests.at(-1).url, '/api/watchlist/42')
  assert.equal(requests.at(-1).options.method, 'DELETE')
  assert.deepEqual(summary(host), { Watched: 0, Open: 0, Closed: 0 })
  assert.ok(host.find(node => node.type === 'p' && node.props.children.includes('Your watchlist is empty.')))
  host.unmount()
})

test('removal confirms the section, cancels without a request, and restores focus for each outcome', async () => {
  const deletes = []
  const window = Object.assign(new EventTarget(), { innerWidth: 1000, innerHeight: 700 })
  const host = await mountDashboard((url, options) => {
    if (options.method !== 'DELETE') return Promise.resolve(reply(200, { sections: [watchedSection] }))
    const response = deferred()
    deletes.push({ url, options, response })
    return response.promise
  }, undefined, window)
  await host.flush()
  const focused = []
  const trigger = { isConnected: true, focus() { focused.push('trigger') } }
  watchlistHeading(host).props.ref.current = { focus() { focused.push('heading') } }
  const popover = await openRemoval(host, trigger)
  const heading = host.find(node => node.props.id === removalPopover(host).props['aria-labelledby'])
  const description = host.find(node => node.props.id === removalPopover(host).props['aria-describedby'])
  assert.equal(heading.props.children.join(''), 'Remove CS 100 (001)?')
  assert.equal(description.props.children[0].trim(), 'This also stops availability notifications.')
  assert.match(description.props.children[1].props.children.join(''), /Spring 2027, CRN 01234/)
  assert.equal(removalPopover(host).props.popover, 'manual')
  assert.equal(removeButton(host).props['aria-expanded'], true)
  assert.equal(deletes.length, 0)
  button(host, 'Cancel').props.onClick()
  await host.flush()
  assert.equal(popover.open, false)
  assert.equal(removeButton(host).props['aria-expanded'], false)
  assert.equal(deletes.length, 0)
  assert.deepEqual(focused, ['trigger'])

  await openRemoval(host, trigger)
  const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })
  window.dispatchEvent(escape)
  await host.flush()
  assert.equal(escape.defaultPrevented, true)
  assert.equal(popover.open, false)
  assert.equal(deletes.length, 0)
  assert.deepEqual(summary(host), { Watched: 1, Open: 1, Closed: 0 })

  await openRemoval(host, trigger)
  window.dispatchEvent(new Event('pointerdown'))
  await host.flush()
  assert.equal(popover.open, false)
  assert.equal(deletes.length, 0)
  assert.deepEqual(focused, ['trigger', 'trigger'])

  await openRemoval(host, trigger)
  const confirm = button(host, 'Remove').props.onClick
  const failed = confirm()
  await confirm()
  await host.flush()
  assert.equal(popover.open, false)
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].url, '/api/watchlist/42')
  assert.equal(deletes[0].options.headers['X-Expected-User-Id'], '1')
  assert.deepEqual(JSON.parse(deletes[0].options.body), {})
  assert.equal(removeButton(host).props.disabled, true)
  deletes[0].response.resolve(reply(503))
  await failed
  await host.flush()
  assert.match(host.find(node => node.props.role === 'alert').props.children[0], /Unable to remove this section/)
  assert.deepEqual(summary(host), { Watched: 1, Open: 1, Closed: 0 })
  assert.deepEqual(focused, ['trigger', 'trigger', 'trigger'])

  await openRemoval(host, trigger)
  const retry = button(host, 'Remove').props.onClick()
  trigger.isConnected = false
  deletes[1].response.resolve(reply(404))
  await retry
  await host.flush()
  assert.deepEqual(summary(host), { Watched: 0, Open: 0, Closed: 0 })
  assert.deepEqual(focused, ['trigger', 'trigger', 'trigger', 'heading'])
  assert.throws(() => host.find(node => node.props.role === 'alert'), /Element not found/)
  host.unmount()
})

test('removal confirmation uses the current row and closes when the row or watchlist view is gone', async () => {
  let request
  const methods = []
  const auth = { user: { id: 1 }, refresh() {} }
  const host = await mountDashboard((url, options) => {
    methods.push(options.method)
    return request?.promise ?? Promise.resolve(reply(200, { sections: [watchedSection] }))
  }, auth)
  await host.flush()
  const popover = await openRemoval(host)
  request = deferred()
  auth.refresh = () => {}
  host.render()
  await host.flush()
  assert.equal(button(host, 'Remove').props.disabled, true)
  request.resolve(reply(200, { sections: [{ ...watchedSection, section: '002' }] }))
  await host.flush()
  assert.ok(host.find(node => node.type === 'h3' && node.props.children.join('').includes('(002)')))

  request = deferred()
  auth.refresh = () => {}
  host.render()
  request.resolve(reply(200, { sections: [] }))
  await host.flush()
  assert.equal(popover.open, false)
  assert.throws(() => button(host, 'Remove'), /Element not found/)

  request = null
  auth.refresh = () => {}
  host.render()
  await host.flush()
  await openRemoval(host)
  button(host, 'Search Courses').props.onClick()
  await host.flush()
  assert.equal(popover.open, false)
  button(host, 'Watchlist').props.onClick()
  await host.flush()
  assert.throws(() => button(host, 'Remove'), /Element not found/)
  assert.ok(methods.every(method => method === undefined))
  host.unmount()
})

test('one removal popover follows the selected trash button and flips above when needed', async () => {
  const window = Object.assign(new EventTarget(), { innerWidth: 1000, innerHeight: 500 })
  const second = { ...watchedSection, section_id: 43, course: 'IT 100', section: 'W01' }
  const host = await mountDashboard(async (url, options) => {
    assert.equal(options.method, undefined)
    return reply(200, { sections: [watchedSection, second] })
  }, undefined, window)
  await host.flush()
  const popover = await openRemoval(host, {}, 'CS 100')
  assert.equal(popover.dataset.placement, 'below')
  assert.equal(popover.style.left, '474px')
  assert.equal(popover.style.top, '299px')
  assert.equal(popover.style['--removal-arrow-left'], '267px')
  const anchor = { left: 940, right: 982, top: 400, bottom: 440 }
  const next = await openRemoval(host, { getBoundingClientRect: () => anchor }, 'IT 100')
  assert.equal(next, popover)
  assert.equal(removeButton(host, 'CS 100').props['aria-expanded'], false)
  assert.equal(removeButton(host, 'IT 100').props['aria-expanded'], true)
  assert.ok(host.find(node => node.type === 'h3' && node.props.children.join('') === 'Remove IT 100 (W01)?'))
  assert.equal(popover.dataset.placement, 'above')
  assert.equal(popover.style.left, '694px')
  assert.equal(popover.style.top, '273px')
  anchor.left = -70
  anchor.right = -28
  window.dispatchEvent(new Event('scroll'))
  await host.flush()
  assert.equal(popover.open, false)
  assert.equal(removeButton(host, 'IT 100').props['aria-expanded'], false)
  host.unmount()
})

test('stale watchlist loads cannot restore a confirmed removal', async () => {
  const deletion = deferred()
  let watchlist = Promise.resolve(reply(200, { sections: [watchedSection] }))
  const host = await mountDashboard((url, options) => options.method === 'DELETE' ? deletion.promise : watchlist)
  await host.flush()
  await openRemoval(host)
  const remove = button(host, 'Remove').props.onClick()
  const oldRead = deferred()
  watchlist = oldRead.promise
  button(host, 'Search Courses').props.onClick()
  await host.flush()
  deletion.resolve(reply(204))
  await remove
  oldRead.resolve(reply(200, { sections: [watchedSection] }))
  await host.flush()
  assert.deepEqual(Array.from(host.find(node => node.type?.name === 'SearchCourses').props.courses), [])
  host.unmount()
})

test('a pending removal cannot refresh or change a replacement account dashboard', async () => {
  const deleteResponse = deferred()
  let deleteSignal
  let authRefreshes = 0
  const auth = { user: { id: 1 }, refresh() { authRefreshes++ } }
  const harness = await componentHarness((url, options) => {
    if (options.method === 'DELETE') {
      assert.equal(options.headers['X-Expected-User-Id'], '1')
      deleteSignal = options.signal
      return deleteResponse.promise
    }
    const sections = options.headers['X-Expected-User-Id'] === '1'
      ? [watchedSection] : [{ ...watchedSection, course: 'IT 100', status: 'CLOSED' }]
    return Promise.resolve(reply(200, { sections }))
  }, auth)
  const mount = () => harness.mount('../src/pages/Dashboard.jsx', 'default')
  const old = await mount()
  await old.flush()
  await openRemoval(old)
  const pending = button(old, 'Remove').props.onClick()
  old.unmount()
  assert.equal(deleteSignal.aborted, true)
  auth.user = { id: 2 }
  const replacement = await mount()
  await replacement.flush()
  deleteResponse.resolve(reply(409, { code: 'ACCOUNT_CHANGED' }))
  await pending
  await replacement.flush()
  assert.equal(authRefreshes, 0)
  assert.deepEqual(summary(replacement), { Watched: 1, Open: 0, Closed: 1 })
  assert.throws(() => button(replacement, 'Remove'), /Element not found/)
  assert.throws(() => replacement.find(node => node.props.role === 'alert'), /Element not found/)
  replacement.unmount()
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
  const assertSwitch = (checked, saving = false) => {
    const control = toggle()
    const [track, icon] = control.props.children
    assert.equal(control.props['aria-checked'], checked)
    assert.equal(control.props['aria-busy'], saving)
    assert.equal(control.props.disabled, saving)
    assert.equal(control.props.title, saving ? 'Saving notification preference…'
      : checked ? 'Notifications enabled' : 'Notifications disabled')
    assert.ok(track.props.className.includes(checked ? 'bg-[#D60000]' : 'bg-slate-500'))
    assert.ok(track.props.children[0].props.className.includes(checked ? 'translate-x-5' : 'translate-x-0'))
    assert.equal(icon.props.children[0].type, saving ? 'LoaderCircle' : checked ? 'BellRing' : 'BellOff')
    assert.ok(control.props.children.every(child => typeof child !== 'string'))
    if (saving) assert.ok(host.find(node => node.props.role === 'status'
      && node.props.children.includes('Saving notification preference…')))
  }
  const initial = toggle()
  assertSwitch(false)
  assert.equal(initial.props['aria-label'], 'Email notifications for CS 100 section 001 (202710)')
  assert.match(initial.props.className, /focus-visible:outline/)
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
  assertSwitch(false, true)
  assert.equal(toggle().props['aria-label'], initial.props['aria-label'])
  updates[0].response.resolve(saved(true))
  await enabling
  await host.flush()
  assertSwitch(true)

  for (const fail of [response => response.resolve(reply(503)), response => response.reject(new Error('Network error'))]) {
    const disabling = toggle().props.onClick()
    assert.deepEqual(JSON.parse(updates.at(-1).options.body), { notifications_enabled: false })
    await host.flush()
    assertSwitch(true, true)
    fail(updates.at(-1).response)
    await disabling
    await host.flush()
    assertSwitch(true)
    assert.match(host.find(node => node.props.role === 'alert').props.children.join(''), /Unable to save your notification preference/)
  }
  const disabling = toggle().props.onClick()
  updates.at(-1).response.resolve(saved(false))
  await disabling
  await host.flush()
  assertSwitch(false)
  assert.throws(() => host.find(node => node.props.role === 'alert'), /Element not found/)

  const expired = toggle().props.onClick()
  updates.at(-1).response.resolve(reply(401))
  await expired
  await host.flush()
  assert.equal(authRefreshes, 1)
  assertSwitch(false)
  const changed = toggle().props.onClick()
  updates.at(-1).response.resolve(reply(409, { code: 'ACCOUNT_CHANGED' }))
  await changed
  await host.flush()
  assert.equal(authRefreshes, 2)
  assertSwitch(false)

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
