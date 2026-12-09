import { test } from 'node:test'
import assert from 'node:assert/strict'
import { componentHarness, deferred, reply } from './component-harness.mjs'

const section = { id: 7, course: 'CS 100', crn: '01234', status: 'OPEN' }
const result = { sections: [section], pagination: { limit: 50, offset: 0, total: 75 } }
const catalog = { terms: [
  { code: '202710', departments: ['CS', 'IT', 'MATH', 'ZZZ'] }, { code: '202690', departments: ['IT'] },
] }
const field = (host, id) => host.find(node => node.props.id === id)
const button = (host, text) => host.find(node => node.type === 'button' && node.props.children.includes(text))
const submit = host => host.find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
const message = (host, role, text) => host.find(node => node.props.role === role && node.props.children.join('').includes(text))

function preferenceStorage(entries = []) {
  const values = new Map(entries.map(([id, value]) => [String(id), value]))
  const writes = []
  const userKey = key => {
    assert.match(key, /^njit:course-search:v1:\d+$/)
    return key.split(':').at(-1)
  }
  const window = { localStorage: {
    getItem(key) { return values.get(userKey(key)) ?? null },
    setItem(key, value) {
      const id = userKey(key)
      values.set(id, value)
      writes.push([id, JSON.parse(value)])
    },
  } }
  return { window, writes, values }
}

async function setup({ window, auth, fetchOptions = () => Promise.resolve(reply(200, catalog)) } = {}) {
  const requests = [], added = []
  const harness = await componentHarness((url, options) => {
    if (url.endsWith('/options')) return fetchOptions()
    const request = { url, options, ...deferred() }
    requests.push(request)
    return request.promise
  }, auth, window ? { window } : undefined)
  const mount = () => harness.mount('../src/components/SearchCourses.jsx', 'default', {
    courses: [], watchlistReady: true, pendingId: null, onAdd: row => added.push(row),
  })
  const host = await mount()
  await host.flush()
  return { host, requests, added, mount }
}
async function select(host, id, value) {
  field(host, id).props.onChange({ target: { value } })
  await host.flush()
  if (id === 'search-department') {
    const option = (() => { try { return host.find(node => node.props.id === `department-option-${value}`) } catch { return null } })()
    if (option) { option.props.onClick(); await host.flush() }
  }
}

test('search requires an explicitly selected department from the current catalog', async () => {
  const { host, requests } = await setup()
  assert.equal(field(host, 'search-department').props.placeholder, 'Select department')
  assert.equal(field(host, 'search-department').props['aria-required'], 'true')
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  submit(host)
  assert.equal(requests.length, 0)
  await select(host, 'search-department', 'ECE')
  submit(host)
  assert.equal(requests.length, 0, 'an unavailable department cannot submit even programmatically')
  await select(host, 'search-department', 'CS')
  assert.equal(button(host, 'Search Courses').props.disabled, false)
  submit(host)
  assert.equal(new URL(requests[0].url, 'http://test.invalid').searchParams.get('subject'), 'CS')
  host.unmount()
})

test('preferences restore after options load and follow the authenticated account across mounts', async () => {
  const { window, writes } = preferenceStorage()
  const auth = { user: { id: 1, username: 'watcher' }, refresh() {} }
  const { host, requests, mount } = await setup({ window, auth })
  assert.equal(field(host, 'search-term').props.value, '202710')
  assert.equal(field(host, 'search-department').props.value, '')
  assert.deepEqual(writes, [])
  await select(host, 'search-term', '202690')
  await select(host, 'search-department', 'IT')
  await typeDepartment(host, 'draft department')
  assert.deepEqual(writes, [
    ['1', { term: '202690', department: '' }],
    ['1', { term: '202690', department: 'IT' }],
  ])
  submit(host)
  host.unmount()

  auth.user = { id: 2, username: 'watcher' }
  const other = await mount()
  await other.flush()
  assert.equal(field(other, 'search-term').props.value, '202710')
  assert.equal(field(other, 'search-department').props.value, '')
  await select(other, 'search-department', 'CS')
  assert.deepEqual(writes.at(-1), ['2', { term: '202710', department: 'CS' }])
  other.unmount()

  auth.user = { id: 1, username: 'renamed' }
  const returning = await mount()
  assert.equal(field(returning, 'search-term').props.value, '')
  assert.equal(field(returning, 'search-department').props.value, '')
  await returning.flush()
  assert.equal(field(returning, 'search-term').props.value, '202690')
  assert.equal(field(returning, 'search-department').props.value, 'IT — Information Technology')
  assert.equal(requests.length, 0)
  returning.unmount()
})

test('a valid department is remembered when the user changes to a term that also offers it', async () => {
  const { window, writes } = preferenceStorage()
  const { host } = await setup({ window })
  await select(host, 'search-department', 'IT')
  await select(host, 'search-term', '202690')
  assert.deepEqual(writes.at(-1), ['1', { term: '202690', department: 'IT' }])
  host.unmount()
})

for (const [name, saved, expectedTerm, options] of [
  ['a removed term', '{"term":"202590","department":"CS"}', '202710', catalog],
  ['a removed department', '{"term":"202690","department":"CS"}', '202690', catalog],
  ['malformed JSON', '{', '202710', catalog],
  ['malformed fields', '{"term":202690,"department":["IT"]}', '202710', catalog],
  ['an empty catalog', '{"term":"202690","department":"IT"}', '', { terms: [] }],
]) {
  test(`options validation falls back safely for ${name} without rewriting storage`, async () => {
    const { window, writes, values } = preferenceStorage([[1, saved]])
    const { host, requests } = await setup({ window, fetchOptions: () => Promise.resolve(reply(200, options)) })
    assert.equal(field(host, 'search-term').props.value, expectedTerm)
    assert.equal(field(host, 'search-department').props.value, '')
    assert.equal(button(host, 'Search Courses').props.disabled, true)
    submit(host)
    assert.equal(requests.length, 0)
    assert.equal(values.get('1'), saved)
    assert.deepEqual(writes, [])
    if (!options.terms.length) {
      assert.ok(message(host, 'status', 'No searchable local catalog data'))
      assert.equal(button(host, 'Refresh catalog').props.disabled, false)
    }
    host.unmount()
  })
}

test('initial options failures keep saved preferences available for a successful retry', async () => {
  const { window, writes } = preferenceStorage([[1, '{"term":"202690","department":"IT"}']])
  let pending = deferred()
  const { host, requests } = await setup({ window, fetchOptions: () => pending.promise })
  assert.ok(message(host, 'status', 'Loading available terms and departments'))
  assert.equal(field(host, 'search-term').props.value, '')
  pending.resolve(reply(503))
  await host.flush()
  assert.ok(message(host, 'alert', 'Unable to load available terms'))
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  pending = deferred()
  const malformed = button(host, 'Retry catalog options').props.onClick()
  pending.resolve(reply(200, { terms: [{ code: '202690' }] }))
  await malformed
  await host.flush()
  assert.ok(message(host, 'alert', 'Unable to load available terms'))

  pending = deferred()
  const retry = button(host, 'Retry catalog options').props.onClick()
  pending.resolve(reply(200, catalog))
  await retry
  await host.flush()
  assert.equal(field(host, 'search-term').props.value, '202690')
  assert.equal(field(host, 'search-department').props.value, 'IT — Information Technology')
  assert.deepEqual(writes, [])
  assert.equal(requests.length, 0)
  host.unmount()
})

for (const access of ['get storage', 'read', 'write']) {
  test(`search and clear still work when browser storage throws on ${access}`, async () => {
    const unavailable = () => { throw new Error('Storage unavailable') }
    const window = access === 'get storage' ? { get localStorage() { return unavailable() } } : {
      localStorage: {
        getItem: access === 'read' ? unavailable : () => '{"term":"202690","department":"IT"}',
        setItem: access === 'write' ? unavailable : () => {},
      },
    }
    const { host, requests } = await setup({ window })
    assert.equal(field(host, 'search-term').props.value, access === 'write' ? '202690' : '202710')
    await select(host, 'search-department', 'IT')
    submit(host)
    assert.equal(requests.length, 1)
    button(host, 'Clear filters').props.onClick()
    await host.flush()
    assert.equal(field(host, 'search-department').props.value, '')
    assert.equal(requests[0].options.signal.aborted, true)
    assert.equal(requests.length, 1)
    host.unmount()
  })
}

test('Clear filters resets the current page and draft and persists the term with a blank department', async () => {
  const { window, writes } = preferenceStorage()
  const { host, requests, mount } = await setup({ window })
  for (const [id, value] of [['search-term', '202690'], ['search-department', 'IT'],
    ['search-number', '100'], ['search-status', 'OPEN'], ['search-sort', 'crn'], ['search-order', 'desc']]) {
    await select(host, id, value)
  }
  submit(host)
  requests[0].resolve(reply(200, result))
  await host.flush()
  button(host, 'Next').props.onClick()
  await host.flush()
  requests[1].resolve(reply(200, { ...result, pagination: { ...result.pagination, offset: 50 } }))
  await host.flush()
  assert.equal(button(host, 'Previous').props.disabled, false)
  field(host, 'search-department').props.onFocus()
  await host.flush()
  await keyDepartment(host, 'ArrowDown')

  assert.equal(button(host, 'Clear filters').props.type, 'button')
  button(host, 'Clear filters').props.onClick()
  await host.flush()
  for (const [id, value] of [['search-term', '202690'], ['search-department', ''],
    ['search-number', ''], ['search-status', ''], ['search-sort', 'course'], ['search-order', 'asc']]) {
    assert.equal(field(host, id).props.value, value)
  }
  assert.equal(field(host, 'search-department').props['aria-expanded'], false)
  assert.equal(field(host, 'search-department').props['aria-activedescendant'], undefined)
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  assert.throws(() => button(host, 'Previous'), /Element not found/)
  assert.ok(host.find(node => node.props.children.includes('Select a department to search.')))
  assert.deepEqual(writes.at(-1), ['1', { term: '202690', department: '' }])
  submit(host)
  assert.equal(requests.length, 2)
  host.unmount()

  const reopened = await mount()
  await reopened.flush()
  assert.equal(field(reopened, 'search-term').props.value, '202690')
  assert.equal(field(reopened, 'search-department').props.value, '')
  await select(reopened, 'search-department', 'IT')
  submit(reopened)
  assert.deepEqual(Object.fromEntries(new URL(requests[2].url, 'http://test.invalid').searchParams), {
    term: '202690', subject: 'IT', sort: 'course', order: 'asc', limit: '50', offset: '0',
  })
  reopened.unmount()
})

test('a clear during pending search and options responses stays cleared when they settle', async () => {
  const { window, writes } = preferenceStorage([[1, '{"term":"202710","department":"CS"}']])
  const auth = { user: { id: 1 }, refresh() {} }
  let options = Promise.resolve(reply(200, catalog))
  const { host, requests } = await setup({ window, auth, fetchOptions: () => options })
  submit(host)
  await host.flush()
  const delayedOptions = deferred()
  options = delayedOptions.promise
  auth.refresh = () => {}
  host.render()
  button(host, 'Clear filters').props.onClick()
  assert.equal(requests[0].options.signal.aborted, true)
  delayedOptions.resolve(reply(200, catalog))
  requests[0].resolve(reply(200, result))
  await host.flush()
  assert.equal(field(host, 'search-department').props.value, '')
  assert.throws(() => button(host, 'Add'), /Element not found/)
  assert.deepEqual(writes, [['1', { term: '202710', department: '' }]])
  host.unmount()
})

test('term change resets an unavailable department, clears pagination, and preserves other filters', async () => {
  const { host, requests } = await setup()
  for (const [id, value] of [['search-department', 'CS'], ['search-number', '100'],
    ['search-status', 'OPEN'], ['search-sort', 'availability'], ['search-order', 'desc']]) await select(host, id, value)
  submit(host); requests[0].resolve(reply(200, result)); await host.flush()
  assert.ok(button(host, 'Next'))
  await select(host, 'search-term', '202690')
  assert.equal(field(host, 'search-department').props.value, '')
  assert.equal(field(host, 'search-number').props.value, '100')
  assert.equal(field(host, 'search-status').props.value, 'OPEN')
  assert.equal(field(host, 'search-sort').props.value, 'availability')
  assert.equal(field(host, 'search-order').props.value, 'desc')
  assert.throws(() => button(host, 'Next'), /Element not found/)
  submit(host)
  assert.equal(requests.length, 1)
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  await select(host, 'search-department', 'IT')
  submit(host)
  const params = new URL(requests[1].url, 'http://test.invalid').searchParams
  assert.equal(params.get('term'), '202690')
  assert.equal(params.get('offset'), '0')
  assert.equal(params.get('subject'), 'IT')
  requests[1].resolve(reply(200, { ...result, sections: [] })); await host.flush()
  host.unmount()
})

test('term change preserves a department that is available in both terms', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'IT')
  await select(host, 'search-term', '202690')
  assert.equal(field(host, 'search-department').props.value, 'IT — Information Technology')
  assert.equal(button(host, 'Search Courses').props.disabled, false)
  submit(host)
  const params = new URL(requests[0].url, 'http://test.invalid').searchParams
  assert.equal(params.get('subject'), 'IT')
  assert.equal(params.get('term'), '202690')
  await select(host, 'search-term', '209910')
  submit(host)
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  assert.equal(requests.length, 1, 'an unknown term cannot submit')
  host.unmount()
})

test('department change clears displayed results without changing the other filters', async () => {
  const { host, requests } = await setup()
  for (const [id, value] of [['search-department', 'CS'], ['search-number', '100'],
    ['search-status', 'OPEN'], ['search-sort', 'crn'], ['search-order', 'desc']]) await select(host, id, value)
  submit(host)
  requests[0].resolve(reply(200, result)); await host.flush()
  assert.ok(button(host, 'Add'))
  await select(host, 'search-department', 'IT')
  assert.throws(() => button(host, 'Add'), /Element not found/)
  assert.throws(() => button(host, 'Next'), /Element not found/)
  for (const [id, value] of [['search-term', '202710'], ['search-number', '100'],
    ['search-status', 'OPEN'], ['search-sort', 'crn'], ['search-order', 'desc']]) {
    assert.equal(field(host, id).props.value, value)
  }
  assert.equal(requests.length, 1, 'selection changes never automatically search')
  host.unmount()
})

test('old fetch response cannot restore previous-term results even when abort is ignored', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host); await host.flush()
  await select(host, 'search-term', '202690')
  assert.equal(requests[0].options.signal.aborted, true)
  await select(host, 'search-department', 'IT')
  submit(host)
  requests[1].resolve(reply(200, { sections: [], pagination: { limit: 50, offset: 0, total: 0 } }))
  await host.flush()
  requests[0].resolve(reply(200, result)); await host.flush()
  assert.throws(() => button(host, 'Add'), /Element not found/)
  assert.throws(() => button(host, 'Next'), /Element not found/)
  assert.ok(message(host, 'status', 'No matching course sections found'))
  host.unmount()
})

test('term change also invalidates a response waiting on JSON parsing', async () => {
  const { host, requests } = await setup(), body = deferred()
  await select(host, 'search-department', 'IT')
  submit(host)
  requests[0].resolve({ status: 200, ok: true, json: () => body.promise })
  await host.flush()
  await select(host, 'search-term', '202690')
  body.resolve(result); await host.flush()
  assert.throws(() => button(host, 'Add'), /Element not found/)
  assert.equal(button(host, 'Search Courses').props.disabled, false)
  host.unmount()
})

for (const delayedBody of [false, true]) {
  test(`department change clears results and ignores delayed ${delayedBody ? 'JSON parsing' : 'fetch'} from the old department`, async () => {
    const { host, requests } = await setup(), body = deferred()
    await select(host, 'search-department', 'CS')
    submit(host)
    requests[0].resolve(reply(200, result)); await host.flush()
    button(host, 'Next').props.onClick(); await host.flush()
    if (delayedBody) {
      requests[1].resolve({ status: 200, ok: true, json: () => body.promise })
      await host.flush()
    }
    await select(host, 'search-department', 'IT')
    assert.equal(requests[1].options.signal.aborted, true)
    assert.throws(() => button(host, 'Next'), /Element not found/)
    submit(host)
    const params = new URL(requests[2].url, 'http://test.invalid').searchParams
    assert.equal(params.get('subject'), 'IT')
    assert.equal(params.get('offset'), '0')
    requests[2].resolve(reply(200, { sections: [], pagination: { limit: 50, offset: 0, total: 0 } }))
    await host.flush()
    if (delayedBody) body.resolve(result)
    else requests[1].resolve(reply(200, result))
    await host.flush()
    assert.throws(() => button(host, 'Add'), /Element not found/)
    assert.throws(() => button(host, 'Next'), /Element not found/)
    host.unmount()
  })
}

test('same-term pagination and watchlist Add retain the section identity', async () => {
  const { host, requests, added } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host); requests[0].resolve(reply(200, result)); await host.flush()
  button(host, 'Add').props.onClick()
  assert.equal(added[0].id, section.id)
  button(host, 'Next').props.onClick()
  assert.equal(new URL(requests[1].url, 'http://test.invalid').searchParams.get('offset'), '50')
  requests[1].resolve(reply(200, result)); await host.flush()
  host.unmount()
})

test('search loading, failures, and zero matches have distinct messages', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host)
  await host.flush()
  assert.ok(message(host, 'status', 'Loading course sections'))
  requests[0].resolve(reply(503))
  await host.flush()
  assert.ok(message(host, 'alert', 'Course search is temporarily unavailable'))
  assert.throws(() => message(host, 'status', 'No matching course sections found'), /Element not found/)
  submit(host)
  requests[1].resolve(reply(200, { sections: [], pagination: { limit: 50, offset: 0, total: 0 } }))
  await host.flush()
  assert.ok(message(host, 'status', 'Try changing the course number or status'))
  assert.throws(() => message(host, 'alert', 'Course search'), /Element not found/)
  assert.throws(() => host.find(node => node.type === 'table' || node.type === 'nav'), /Element not found/)
  host.unmount()
})

test('an empty later page allows going back with the submitted filters even after editing the draft', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  await select(host, 'search-number', '100')
  await select(host, 'search-status', 'OPEN')
  submit(host)
  requests[0].resolve(reply(200, result))
  await host.flush()
  await select(host, 'search-number', '200')
  await select(host, 'search-status', 'CLOSED')
  button(host, 'Next').props.onClick()
  const page = new URL(requests[1].url, 'http://test.invalid')
  assert.equal(page.searchParams.get('offset'), '50')
  assert.equal(page.searchParams.get('query'), '100')
  assert.equal(page.searchParams.get('status'), 'OPEN')
  requests[1].resolve(reply(200, { sections: [], pagination: { limit: 50, offset: 50, total: 48 } }))
  await host.flush()
  assert.ok(message(host, 'status', 'No course sections are available on this page'))
  assert.equal(button(host, 'Next').props.disabled, true)
  assert.equal(button(host, 'Previous').props.disabled, false)
  button(host, 'Previous').props.onClick()
  assert.equal(requests[2].url, requests[0].url)
  host.unmount()
})

const typeDepartment = async (host, text) => {
  field(host, 'search-department').props.onChange({ target: { value: text } })
  await host.flush()
}
const keyDepartment = async (host, key) => {
  let prevented = false
  field(host, 'search-department').props.onKeyDown({ key, preventDefault() { prevented = true } })
  await host.flush()
  return prevented
}

test('combobox filters API departments by code or full name without accepting free text', async () => {
  const { host, requests } = await setup()
  field(host, 'search-department').props.onFocus(); await host.flush()
  assert.equal(field(host, 'search-department').props['aria-expanded'], true)
  assert.ok(field(host, 'department-option-ZZZ'), 'unknown API codes remain selectable')
  await typeDepartment(host, 'cS')
  assert.ok(field(host, 'department-option-CS'))
  assert.throws(() => field(host, 'department-option-IT'), /Element not found/)
  submit(host)
  assert.equal(requests.length, 0, 'even an exact code must be explicitly selected')
  await typeDepartment(host, 'COMPUTER sci')
  assert.ok(field(host, 'department-option-CS'))
  await typeDepartment(host, 'Math')
  assert.ok(field(host, 'department-option-MATH'))
  await typeDepartment(host, 'unavailable department')
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  assert.ok(host.find(node => node.props.role === 'status' && node.props.children.includes('No matching departments')))
  assert.equal(await keyDepartment(host, 'Enter'), true)
  submit(host); assert.equal(requests.length, 0)
  host.unmount()
})

test('combobox selection and clearing preserve focus and invalidate delayed results', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  assert.equal(field(host, 'search-department').props.value, 'CS — Computer Science')
  assert.equal(field(host, 'search-department').props['aria-expanded'], false)
  submit(host); await host.flush()
  let focused = false
  field(host, 'search-department').props.ref.current = { focus() { focused = true } }
  host.find(node => node.props['aria-label'] === 'Clear department').props.onClick()
  await host.flush()
  assert.equal(focused, true)
  assert.equal(field(host, 'search-department').props.value, '')
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  assert.equal(requests[0].options.signal.aborted, true)
  requests[0].resolve(reply(200, result)); await host.flush()
  assert.throws(() => button(host, 'Add'), /Element not found/)
  await select(host, 'search-department', 'IT')
  await typeDepartment(host, 'CS')
  submit(host); assert.equal(requests.length, 1, 'editing a selection invalidates it immediately')
  host.unmount()
})

test('combobox supports arrows, Enter, Escape, and blur without implicit selection', async () => {
  const { host, requests } = await setup()
  assert.equal(await keyDepartment(host, 'ArrowDown'), true)
  assert.equal(field(host, 'search-department').props['aria-activedescendant'], 'department-option-CS')
  await keyDepartment(host, 'ArrowDown')
  assert.equal(field(host, 'search-department').props['aria-activedescendant'], 'department-option-IT')
  await keyDepartment(host, 'Enter')
  assert.equal(field(host, 'search-department').props.value, 'IT — Information Technology')
  assert.equal(field(host, 'search-department').props['aria-expanded'], false)
  await keyDepartment(host, 'ArrowUp')
  assert.equal(field(host, 'search-department').props['aria-activedescendant'], 'department-option-ZZZ')
  await keyDepartment(host, 'Escape')
  assert.equal(field(host, 'search-department').props['aria-activedescendant'], undefined)
  assert.equal(field(host, 'search-department').props.value, 'IT — Information Technology')
  await typeDepartment(host, 'Math')
  assert.equal(await keyDepartment(host, 'Tab'), false)
  host.find(node => Boolean(node.props.onBlur)).props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
  await host.flush()
  assert.equal(field(host, 'search-department').props['aria-expanded'], false)
  submit(host); assert.equal(requests.length, 0)
  host.unmount()
})

for (const number of ['', '490']) {
  test(`optional course number ${number || '(empty)'} preserves department, status, and sorting`, async () => {
    const { host, requests } = await setup()
    await select(host, 'search-department', 'IT')
    await select(host, 'search-number', number)
    await select(host, 'search-status', 'OPEN')
    await select(host, 'search-sort', 'availability')
    await select(host, 'search-order', 'desc')
    assert.equal(field(host, 'search-number').props.placeholder, 'e.g., 280, 340, 490')
    assert.ok(host.find(node => node.type === 'label' && node.props.children.includes('Course Number (Optional)')))
    submit(host)
    const params = new URL(requests[0].url, 'http://test.invalid').searchParams
    assert.equal(params.get('subject'), 'IT')
    assert.equal(params.get('query'), number || null)
    assert.equal(params.get('status'), 'OPEN')
    assert.equal(params.get('sort'), 'availability')
    assert.equal(params.get('order'), 'desc')
    host.unmount()
  })
}

for (const edit of [false, true]) {
  test(`${edit ? 'editing' : 'pasting'} a displayed department label matches without selecting free text`, async () => {
    const { host, requests } = await setup()
    await select(host, 'search-department', 'CS')
    const label = field(host, 'search-department').props.value
    await typeDepartment(host, edit ? label.slice(0, -1) : label.toUpperCase().replace(' — ', '  —  '))
    assert.ok(field(host, 'department-option-CS'))
    assert.throws(() => field(host, 'department-option-IT'), /Element not found/)
    assert.equal(button(host, 'Search Courses').props.disabled, true)
    submit(host); assert.equal(requests.length, 0)
    field(host, 'department-option-CS').props.onClick(); await host.flush()
    assert.equal(field(host, 'search-department').props.value, label)
    assert.equal(button(host, 'Search Courses').props.disabled, false)
    host.unmount()
  })
}

test('reselecting the current department closes the list and preserves results and pagination', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host); requests[0].resolve(reply(200, result)); await host.flush()
  button(host, 'Next').props.onClick()
  requests[1].resolve(reply(200, { ...result, pagination: { ...result.pagination, offset: 50 } })); await host.flush()
  field(host, 'search-department').props.onFocus(); await host.flush()
  field(host, 'department-option-CS').props.onClick(); await host.flush()
  assert.equal(field(host, 'search-department').props['aria-expanded'], false)
  assert.ok(button(host, 'Add'))
  assert.equal(button(host, 'Previous').props.disabled, false)
  assert.equal(button(host, 'Next').props.disabled, true)
  assert.equal(requests.length, 2, 'reselection never submits another search')
  button(host, 'Previous').props.onClick()
  const params = new URL(requests[2].url, 'http://test.invalid').searchParams
  assert.equal(params.get('subject'), 'CS')
  assert.equal(params.get('offset'), '0')
  host.unmount()
})

test('reselecting the current department does not abort an in-flight page', async () => {
  const { host, requests } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host); await host.flush()
  field(host, 'search-department').props.onFocus(); await host.flush()
  field(host, 'department-option-CS').props.onClick(); await host.flush()
  assert.equal(requests[0].options.signal.aborted, false)
  requests[0].resolve(reply(200, result)); await host.flush()
  assert.ok(button(host, 'Add'))
  host.unmount()
})

for (const code of ['IT', '']) {
  test(`${code ? 'selecting a different department' : 'clearing a department'} still invalidates displayed results`, async () => {
    const { host, requests } = await setup()
    await select(host, 'search-department', 'CS')
    submit(host); requests[0].resolve(reply(200, result)); await host.flush()
    assert.ok(button(host, 'Add'))
    if (code) {
      field(host, 'search-department').props.onFocus(); await host.flush()
      field(host, 'department-option-IT').props.onClick()
    } else host.find(node => node.props['aria-label'] === 'Clear department').props.onClick()
    await host.flush()
    assert.throws(() => button(host, 'Add'), /Element not found/)
    assert.throws(() => button(host, 'Next'), /Element not found/)
    assert.equal(button(host, 'Search Courses').props.disabled, !code)
    if (code) {
      submit(host)
      const params = new URL(requests[1].url, 'http://test.invalid').searchParams
      assert.equal(params.get('subject'), 'IT')
      assert.equal(params.get('offset'), '0')
    }
    host.unmount()
  })
}

test('search tables expose section observations, consistent headers and availability guidance', async () => {
  const { host, requests, added } = await setup()
  await select(host, 'search-department', 'CS')
  submit(host)
  const seen = '2000-01-01T00:00:00.000Z'
  requests[0].resolve(reply(200, { ...result, sections: [
    { ...section, last_checked_at: seen }, { ...section, id: 8, last_checked_at: null },
  ] }))
  await host.flush()
  for (const label of ['Capacity','Enrolled','Last Checked','Watchlist']) {
    assert.ok(host.find(node=>node.type==='th' && node.props.children.includes(label)))
  }
  const observed=host.find(node=>node.type==='tr' && node.props.key===7)
  const missing=host.find(node=>node.type==='tr' && node.props.key===8)
  for (const index of [0,1,2]) assert.match(observed.props.children[index].props.className,/text-left/)
  for (const index of [3,4]) assert.match(observed.props.children[index].props.className,/text-right/)
  for (const index of [5,6,7]) assert.match(observed.props.children[index].props.className,/text-center/)
  for (const label of ['Status','Last Checked','Watchlist']) assert.match(host.find(node=>node.type==='th' && node.props.children.includes(label)).props.className,/text-center/)
  assert.match(button(host,'Add').props.className,/mx-auto/)
  assert.equal(observed.props.children[6].props.children[0].props.timestamp,seen)
  assert.equal(missing.props.children[6].props.children[0].props.timestamp,null)
  assert.ok(host.find(node=>node.type?.name==='CourseAvailabilityInfo'))
  button(host,'Add').props.onClick()
  assert.equal(added[0].last_checked_at,seen)
  host.unmount()
})

test('filter fields retain native selects with one shared decorative chevron per dropdown', async () => {
  const { host } = await setup()
  for (const id of ['search-term','search-status','search-sort','search-order']) {
    const control = field(host,id)
    assert.equal(control.type,'select')
    assert.match(control.props.className,/appearance-none/)
    assert.match(control.props.className,/pr-12/)
  }
  const chevrons=[]
  function walk(node) {
    if (!node?.props) return
    if (node.type?.name==='FilterChevron') chevrons.push(node)
    for (const child of node.props.children??[]) walk(child)
  }
  walk(host.tree)
  assert.equal(chevrons.length,5)
  assert.ok(chevrons.every(node=>node.type===chevrons[0].type))
  assert.equal(field(host,'search-department').props.role,'combobox')
  await select(host,'search-department','CS')
  assert.ok(host.find(node=>node.props['aria-label']==='Clear department'))
  host.unmount()
})

for (const removed of ['term','department']) {
  test(`configured empty terms remain visible and options refresh clears an invalid ${removed} and pending results`, async () => {
    let catalog={terms:[{code:'202695',departments:[]},{code:'202710',departments:['CS']}]}
    const auth={refresh(){}}
    const searches=[]
    const harness=await componentHarness(url=>{
      if(url.endsWith('/options')) return Promise.resolve(reply(200,catalog))
      const request=deferred();searches.push(request);return request.promise
    },auth)
    const host=await harness.mount('../src/components/SearchCourses.jsx','default',{courses:[],watchlistReady:true,pendingId:null})
    await host.flush()
    assert.equal(field(host,'search-term').props.value,'202695')
    assert.equal(field(host,'search-term').props.disabled,false)
    assert.equal(field(host,'search-department').props.disabled,true)
    assert.equal(button(host,'Search Courses').props.disabled,true)
    assert.ok(host.find(node=>node.type==='p' && node.props.children.join('').includes('No searchable departments are available for')))
    await select(host,'search-term','202710')
    await select(host,'search-department','CS')
    submit(host);searches[0].resolve(reply(200,result));await host.flush()
    button(host,'Next').props.onClick();await host.flush()
    catalog=removed==='term'?{terms:[{code:'202695',departments:[]}]}:
      {terms:[{code:'202695',departments:[]},{code:'202710',departments:[]}]}
    auth.refresh=()=>{}
    host.render();await host.flush()
    assert.equal(field(host,'search-term').props.value,removed==='term'?'202695':'202710')
    assert.equal(field(host,'search-department').props.value,'')
    assert.equal(button(host,'Search Courses').props.disabled,true)
    searches[1].resolve(reply(200,result));await host.flush()
    assert.throws(()=>button(host,'Next'),/Element not found/)
    assert.throws(()=>button(host,'Add'),/Element not found/)
    host.unmount()
  })
}

async function emptyCatalog() {
  const catalog = { terms: [{ code: '202695', departments: [] }, { code: '202710', departments: [] }] }
  const requests = []
  const harness = await componentHarness((url, options) => {
    assert.equal(url, '/api/courses/options')
    const request = { signal: options.signal, ...deferred() }
    requests.push(request)
    return request.promise
  })
  const mount = () => harness.mount('../src/components/SearchCourses.jsx', 'default', { courses: [], pendingId: null })
  const host = await mount()
  requests[0].resolve(reply(200, catalog))
  await host.flush()
  return { catalog, requests, host, mount }
}

test('refreshing an empty selected term enables departments, preserves filters and blocks repeated requests', async () => {
  const { catalog, requests, host } = await emptyCatalog()
  await select(host, 'search-term', '202710')
  for (const [id, value] of [['search-number', '100'], ['search-status', 'OPEN'], ['search-sort', 'crn'], ['search-order', 'desc']]) {
    await select(host, id, value)
  }
  const click = button(host, 'Refresh catalog').props.onClick
  const pending = click()
  await click()
  await host.flush()
  assert.equal(requests.length, 2)
  assert.equal(button(host, 'Refresh catalog').props.disabled, true)
  assert.ok(host.find(node => node.props.role === 'status' && node.props.children.includes('Refreshing catalog…')))
  assert.equal(field(host, 'search-department').props.disabled, true)
  requests[1].resolve(reply(200, { terms: [catalog.terms[0], { code: '202710', departments: ['CS'] }] }))
  await pending
  await host.flush()
  assert.equal(field(host, 'search-term').props.value, '202710')
  assert.equal(field(host, 'search-department').props.disabled, false)
  for (const [id, value] of [['search-number', '100'], ['search-status', 'OPEN'], ['search-sort', 'crn'], ['search-order', 'desc']]) {
    assert.equal(field(host, id).props.value, value)
  }
  assert.equal(button(host, 'Search Courses').props.disabled, true)
  await select(host, 'search-department', 'CS')
  assert.equal(button(host, 'Search Courses').props.disabled, false)
  host.unmount()
})

test('an unsuccessful refresh shows a retryable error and an empty response restores the empty state', async () => {
  const { catalog, requests, host } = await emptyCatalog()
  const failed = button(host, 'Refresh catalog').props.onClick()
  requests[1].resolve(reply(503))
  await failed
  await host.flush()
  assert.match(host.find(node => node.props.role === 'alert').props.children.join(''), /Unable to load/)
  assert.equal(button(host, 'Refresh catalog').props.disabled, false)
  const retried = button(host, 'Refresh catalog').props.onClick()
  requests[2].resolve(reply(200, catalog))
  await retried
  await host.flush()
  assert.ok(host.find(node => node.props.role === 'status' && node.props.children.join('').includes('No searchable departments')))
  assert.equal(button(host, 'Refresh catalog').props.disabled, false)
  host.unmount()
})

test('switching terms aborts refresh and ignores an obsolete response already parsing', async () => {
  const { catalog, requests, host } = await emptyCatalog()
  const body = deferred()
  const obsolete = button(host, 'Refresh catalog').props.onClick()
  requests[1].resolve({ ok: true, json: () => body.promise })
  await host.flush()
  await select(host, 'search-term', '202710')
  assert.equal(requests[1].signal.aborted, true)
  const current = button(host, 'Refresh catalog').props.onClick()
  body.resolve({ terms: [{ code: '202695', departments: ['IT'] }] })
  await obsolete
  await host.flush()
  assert.equal(field(host, 'search-term').props.value, '202710')
  assert.equal(button(host, 'Refresh catalog').props.disabled, true)
  requests[2].resolve(reply(200, { terms: [catalog.terms[0], { code: '202710', departments: ['CS'] }] }))
  await current
  await host.flush()
  assert.equal(field(host, 'search-department').props.disabled, false)
  host.unmount()
})

test('the account-keyed search unmount aborts catalog refresh and ignores its late response', async () => {
  const { catalog, requests, host, mount } = await emptyCatalog()
  const obsolete = button(host, 'Refresh catalog').props.onClick()
  host.unmount()
  const other = await mount()
  requests[2].resolve(reply(200, catalog))
  requests[1].resolve(reply(200, { terms: [{ code: '202695', departments: ['IT'] }] }))
  await obsolete
  await other.flush()
  assert.equal(requests[1].signal.aborted, true)
  assert.equal(field(other, 'search-department').props.disabled, true)
  other.unmount()
})
