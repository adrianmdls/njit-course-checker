
import { useCallback, useEffect, useRef, useState } from 'react'
import { Search, BookmarkPlus, Check, ChevronDown } from 'lucide-react'
import { recoverApplicationAccess, sessionFetch, useAuth } from '../auth'
import departmentNames from '../data/departmentNames'
import { termLabel } from '../utils/courseFormatting'
import LastSeen from './LastSeen'
import CourseAvailabilityInfo from './CourseAvailabilityInfo'

const filterControlClass = 'h-12 w-full min-w-0 rounded-md border border-slate-300 bg-white px-4 text-base text-slate-900 outline-none focus:border-red-700 focus:ring-2 focus:ring-red-700/20 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-slate-500'

const preferenceKey = userId => `njit:course-search:v1:${userId}`

function readPreference(userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0) return null
  try {
    const saved = JSON.parse(window.localStorage.getItem(preferenceKey(userId)))
    if (typeof saved?.term === 'string' && typeof saved.department === 'string') return saved
  } catch {
    // Search still works if storage is unavailable or the saved entry is malformed.
  }
  return null
}

function savePreference(userId, term, department) {
  if (!Number.isSafeInteger(userId) || userId <= 0) return
  try {
    window.localStorage.setItem(preferenceKey(userId), JSON.stringify({ term, department }))
  } catch {
    // Keep the current selection in memory if storage is unavailable.
  }
}

function FilterChevron() {
  return <ChevronDown size={18} aria-hidden="true"
    className="pointer-events-none absolute top-1/2 right-4 -translate-y-1/2 text-slate-500" />
}

export default function SearchCourses({ courses, onAdd, watchlistReady, pendingId }) {
  const { user, refresh } = useAuth()
  const userId = user?.id
  const [term, setTerm] = useState('')
  const [options, setOptions] = useState(null)
  const [optionsError, setOptionsError] = useState('')
  const [optionsLoading, setOptionsLoading] = useState(true)
  const [department, setDepartment] = useState('')
  const [departmentText, setDepartmentText] = useState('')
  const [departmentOpen, setDepartmentOpen] = useState(false)
  const [activeDepartment, setActiveDepartment] = useState(-1)
  const departmentInput = useRef(null)
  const departmentList = useRef(null)
  const [courseNumber, setCourseNumber] = useState('')
  const [status, setStatus] = useState('')
  const [sort, setSort] = useState('course')
  const [order, setOrder] = useState('asc')
  const [results, setResults] = useState(null)
  const [pagination, setPagination] = useState({ limit: 50, offset: 0, total: 0 })
  const [submittedFilters, setSubmittedFilters] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const activeRequest = useRef(null)
  const optionsRequest = useRef(null)
  const selection = useRef({ term: '', department: '' })
  const restoredPreferences = useRef(false)
  const selectedTerm = options?.terms.find(entry => entry.code === term)
  const departments = selectedTerm?.departments ?? []
  const canSearch = Boolean(selectedTerm) && departments.includes(department)

  const departmentLabel = code => departmentNames[code] ? `${code} — ${departmentNames[code]}` : code
  const normalizeDepartment = text => text.replace(/[–—]/g, ' ').trim().replace(/\s+/g, ' ').toLowerCase()
  const visibleDepartments = departments.filter(code =>
    normalizeDepartment(departmentLabel(code)).includes(normalizeDepartment(departmentText)))

  const select = useCallback((term, department) => {
    selection.current = { term, department }
    setTerm(term)
    setDepartment(department)
  }, [])

  const resetDepartmentInput = useCallback(() => {
    setDepartmentText('')
    setDepartmentOpen(false)
    setActiveDepartment(-1)
  }, [])

  useEffect(() => {
    if (departmentOpen && activeDepartment >= 0) {
      departmentList.current?.children[activeDepartment]?.scrollIntoView({ block: 'nearest' })
    }
  }, [departmentOpen, activeDepartment])

  const clearSearch = useCallback(() => {
    activeRequest.current?.abort()
    activeRequest.current = null
    setResults(null)
    setSubmittedFilters(null)
    setPagination({ limit: 50, offset: 0, total: 0 })
    setLoading(false)
    setError('')
  }, [])

  const loadOptions = useCallback(async () => {
    if (optionsRequest.current) return
    const controller = new AbortController()
    optionsRequest.current = controller
    try {
      const response = await sessionFetch('/api/courses/options', {
        credentials: 'same-origin', signal: controller.signal,
      })
      if (controller.signal.aborted || optionsRequest.current !== controller) return
      if (!response.ok && await recoverApplicationAccess(response, refresh, controller.signal)) return
      if (!response.ok) throw new Error('Catalog unavailable')
      const data = await response.json()
      if (controller.signal.aborted || optionsRequest.current !== controller) return
      if (!Array.isArray(data?.terms) || !data.terms.every(entry =>
        typeof entry?.code === 'string' && Array.isArray(entry.departments) &&
        entry.departments.every(code => typeof code === 'string'))) throw new Error('Invalid catalog options')
      const current = selection.current
      const preferred = (restoredPreferences.current ? null : readPreference(userId)) ?? current
      restoredPreferences.current = true
      const matchingTerm = data.terms.find(entry => entry.code === preferred.term)
      const nextTerm = matchingTerm?.code ?? data.terms[0]?.code ?? ''
      const nextDepartment = matchingTerm?.departments.includes(preferred.department) ? preferred.department : ''
      if (nextTerm !== current.term || nextDepartment !== current.department) {
        clearSearch()
        select(nextTerm, nextDepartment)
        resetDepartmentInput()
      } else {
        setActiveDepartment(-1)
      }
      setOptionsError('')
      setOptions(data)
    } catch {
      if (!controller.signal.aborted && optionsRequest.current === controller) {
        setOptionsError('Unable to load available terms and departments. Check your connection and retry.')
      }
    } finally {
      if (optionsRequest.current === controller) {
        optionsRequest.current = null
        setOptionsLoading(false)
      }
    }
  }, [clearSearch, refresh, resetDepartmentInput, select, userId])

  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- Catalog state settles after the request.
    loadOptions()
    return () => {
      optionsRequest.current?.abort()
      optionsRequest.current = null
    }
  }, [loadOptions])

  useEffect(() => () => activeRequest.current?.abort(), [])

  function refreshOptions() {
    if (optionsRequest.current) return
    setOptionsError('')
    setOptionsLoading(true)
    return loadOptions()
  }

  async function search(filters, offset) {
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    setError('')
    setResults(null)

    try {
      const params = new URLSearchParams({ ...filters, limit: '50', offset: String(offset) })
      const response = await sessionFetch(`/api/courses?${params}`, {
        credentials: 'same-origin', signal: controller.signal,
      })
      if (controller.signal.aborted || activeRequest.current !== controller) return
      if (!response.ok && await recoverApplicationAccess(response, refresh, controller.signal)) return
      if (controller.signal.aborted || activeRequest.current !== controller) return
      if (!response.ok) {
        setError(response.status === 400
          ? 'Check your search filters. Use a course number such as 280 for the selected department.'
          : 'Course search is temporarily unavailable. Please try again.')
        return
      }
      const data = await response.json()
      if (controller.signal.aborted || activeRequest.current !== controller) return
      setResults(data.sections)
      setPagination(data.pagination)
    } catch {
      if (!controller.signal.aborted && activeRequest.current === controller) {
        setError('Unable to load courses. Check your connection and try again.')
      }
    } finally {
      if (!controller.signal.aborted && activeRequest.current === controller) setLoading(false)
    }
  }

  function chooseDepartment(code) {
    if (code !== department) clearSearch()
    select(term, code)
    resetDepartmentInput()
    if (code) savePreference(userId, term, code)
  }

  function clearFilters() {
    if (!selectedTerm) return
    clearSearch()
    select(term, '')
    resetDepartmentInput()
    setCourseNumber('')
    setStatus('')
    setSort('course')
    setOrder('asc')
    savePreference(userId, term, '')
  }

  function handleSearch(event) {
    event.preventDefault()
    if (!canSearch) return
    const filters = { term, subject: department, sort, order }
    if (courseNumber.trim()) filters.query = courseNumber.trim().replace(/\s+/g, ' ').toUpperCase()
    if (status) filters.status = status
    setSubmittedFilters(filters)
    search(filters, 0)
  }

  return (
    <section className="mt-6">
      <form
        onSubmit={handleSearch}
        className="grid grid-cols-1 items-end gap-5 rounded-lg bg-slate-50 p-6 md:grid-cols-3"
      >
        <div>
          <label htmlFor="search-term" className="mb-2 block font-semibold">
            Term
          </label>
          <div className="relative">
            <select
              id="search-term"
              value={term}
              disabled={!options?.terms.length}
              onChange={(event) => {
                const code = event.target.value
                if (code === term) return
                optionsRequest.current?.abort()
                optionsRequest.current = null
                setOptionsLoading(false)
                setOptionsError('')
                clearSearch()
                const nextTerm = options?.terms.find(entry => entry.code === code)
                const nextDepartment = nextTerm?.departments.includes(department) ? department : ''
                select(code, nextDepartment)
                resetDepartmentInput()
                if (nextTerm) savePreference(userId, code, nextDepartment)
              }}
              className={`${filterControlClass} appearance-none pr-12`}
            >
              {!options?.terms.length && <option value="">{optionsLoading ? 'Loading terms…'
                : optionsError ? 'Terms unavailable' : 'No local terms available'}</option>}
              {options?.terms.map(entry => <option key={entry.code} value={entry.code}>{termLabel(entry.code)}</option>)}
            </select>
            <FilterChevron />
          </div>
        </div>

        <div className="relative min-w-0" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setDepartmentOpen(false)
            setActiveDepartment(-1)
          }
        }}>
          <label htmlFor="search-department" className="mb-2 block font-semibold">Department</label>
          <div className="relative">
            <input
              ref={departmentInput}
              id="search-department"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={departmentOpen}
              aria-controls="department-options"
              aria-required="true"
              aria-describedby="department-help"
              aria-activedescendant={departmentOpen && activeDepartment >= 0 && visibleDepartments[activeDepartment]
                ? `department-option-${visibleDepartments[activeDepartment]}` : undefined}
              autoComplete="off"
              value={department ? departmentLabel(department) : departmentText}
              disabled={!selectedTerm || !departments.length}
              placeholder="Select department"
              onFocus={() => { setDepartmentOpen(true); setActiveDepartment(-1) }}
              onClick={() => setDepartmentOpen(true)}
              onChange={(event) => {
                clearSearch()
                select(term, '')
                setDepartmentText(event.target.value)
                setDepartmentOpen(true)
                setActiveDepartment(-1)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent?.isComposing) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  setDepartmentOpen(true)
                  const count = visibleDepartments.length
                  setActiveDepartment(count ? (activeDepartment < 0
                    ? event.key === 'ArrowDown' ? 0 : count - 1
                    : (activeDepartment + (event.key === 'ArrowDown' ? 1 : -1) + count) % count) : -1)
                } else if (event.key === 'Enter' && departmentOpen) {
                  event.preventDefault()
                  if (activeDepartment >= 0 && visibleDepartments[activeDepartment]) chooseDepartment(visibleDepartments[activeDepartment])
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setDepartmentOpen(false)
                  setActiveDepartment(-1)
                }
              }}
              className={`${filterControlClass} ${department || departmentText ? 'pr-20' : 'pr-12'}`}
            />
            <FilterChevron />
            {(department || departmentText) && <button
              type="button" aria-label="Clear department"
              onClick={() => { chooseDepartment(''); setDepartmentOpen(true); departmentInput.current?.focus() }}
              className="absolute inset-y-1 right-11 w-8 cursor-pointer rounded-md text-xl hover:bg-slate-100"
            >×</button>}
            {departmentOpen && <div className="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border border-slate-200 bg-white shadow-sm">
              <ul id="department-options" ref={departmentList} role="listbox" aria-label="Departments"
                className="max-h-44 overflow-y-auto">
                {visibleDepartments.map((code, index) => <li
                  key={code} id={`department-option-${code}`} role="option" aria-selected={department === code}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => { chooseDepartment(code); departmentInput.current?.focus() }}
                  className={`cursor-pointer px-4 py-2 text-sm leading-5 break-words hover:bg-red-50 ${activeDepartment === index ? 'bg-red-50 outline-2 outline-inset outline-red-700' : ''}`}
                >{departmentLabel(code)}</li>)}
              </ul>
              <p role="status" className="sr-only">{visibleDepartments.length ? `${visibleDepartments.length} departments available` : 'No matching departments'}</p>
              {!visibleDepartments.length && <p className="px-4 py-2 text-sm text-slate-600">No matching departments</p>}
            </div>}
          </div>
          <p id="department-help" className="sr-only">Type a code or name, then select a department.</p>
        </div>

        <div>
          <label htmlFor="search-number" className="mb-2 block font-semibold">
            Course Number (Optional)
          </label>
          <input
            id="search-number"
            type="text"
            maxLength={100}
            value={courseNumber}
            onChange={(event) => setCourseNumber(event.target.value)}
            placeholder="e.g., 280, 340, 490"
            className={filterControlClass}
          />
        </div>

        <div>
          <label htmlFor="search-status" className="mb-2 block font-semibold">Status</label>
          <div className="relative">
            <select
              id="search-status"
              value={status}
              onChange={(event) => setStatus(event.target.value)}
              className={`${filterControlClass} appearance-none pr-12`}
            >
              <option value="">All Statuses</option>
              <option value="OPEN">Open</option>
              <option value="CLOSED">Closed</option>
              <option value="CANCELLED">Cancelled</option>
            </select>
            <FilterChevron />
          </div>
        </div>

        <div>
          <label htmlFor="search-sort" className="mb-2 block font-semibold">Sort By</label>
          <div className="relative">
            <select
              id="search-sort"
              value={sort}
              onChange={(event) => setSort(event.target.value)}
              className={`${filterControlClass} appearance-none pr-12`}
            >
              <option value="course">Course</option>
              <option value="crn">CRN</option>
              <option value="availability">Availability</option>
            </select>
            <FilterChevron />
          </div>
        </div>

        <div>
          <label htmlFor="search-order" className="mb-2 block font-semibold">Order</label>
          <div className="relative">
            <select
              id="search-order"
              value={order}
              onChange={(event) => setOrder(event.target.value)}
              className={`${filterControlClass} appearance-none pr-12`}
            >
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
            <FilterChevron />
          </div>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row md:col-span-3">
          <button
            type="submit"
            disabled={loading || !canSearch}
            className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-md bg-[#D60000] px-6 py-3 font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Search size={20} aria-hidden="true" />
            {loading ? 'Searching…' : 'Search Courses'}
          </button>
          <button type="button" disabled={!selectedTerm} onClick={clearFilters}
            className="cursor-pointer rounded-md border border-slate-300 px-6 py-3 font-semibold hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
          >Clear filters</button>
        </div>
      </form>

      {optionsLoading && <p role="status" className="mt-6 text-slate-500">{options
        ? 'Refreshing catalog…' : 'Loading available terms and departments…'}</p>}
      {optionsError && <p role="alert" className="mt-6 text-red-600">{optionsError}</p>}
      {!optionsLoading && !optionsError && options?.terms.length === 0 && (
        <p role="status" className="mt-6 text-slate-500">No searchable local catalog data is available. Refresh the catalog to check for updates.</p>
      )}
      {!optionsLoading && !optionsError && selectedTerm && !departments.length && (
        <p role="status" className="mt-6 text-slate-500">No searchable departments are available for {termLabel(term)} yet. Refresh the catalog after course data is synchronized.</p>
      )}
      {(optionsError || (options && (optionsLoading || !departments.length))) && (
        <div className="mt-6">
          <button type="button" disabled={optionsLoading} onClick={refreshOptions}
            className="cursor-pointer rounded-md border border-slate-300 px-4 py-2 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >{options ? 'Refresh catalog' : 'Retry catalog options'}</button>
        </div>
      )}
      {loading && <p role="status" className="mt-6 text-slate-500">Loading course sections…</p>}
      {error && <p role="alert" className="mt-6 text-red-600">{error}</p>}
      {departments.length > 0 && results === null && !loading && !error && !optionsLoading && !optionsError && (
        <p className="mt-6 text-slate-500">{canSearch
          ? 'Search for course sections with the selected filters.'
          : 'Select a department to search.'}</p>
      )}

      {results?.length === 0 && (
        <p role="status" className="mt-6 text-slate-500">{pagination.total === 0
          ? 'No matching course sections found. Try changing the course number or status, or select another department.'
          : 'No course sections are available on this page. Search again or return to an earlier page.'}</p>
      )}

      {results?.length > 0 && (
        <div className="mt-8">
          <div className="mb-4 flex items-center gap-1">
            <h2 className="text-xl font-bold">Search Results ({pagination.total})</h2>
            <CourseAvailabilityInfo />
          </div>
          <div className="overflow-x-auto rounded-md border border-slate-200">
            <table className="w-full min-w-[1000px] text-left">
              <thead className="bg-slate-50">
                <tr>
                  {['CRN', 'Course', 'Section', 'Capacity', 'Enrolled', 'Status', 'Last Checked', 'Watchlist'].map((heading) => (
                    <th key={heading} className={`px-5 py-4 text-sm font-semibold whitespace-nowrap ${['Capacity', 'Enrolled'].includes(heading) ? 'text-right' : ['Status', 'Last Checked', 'Watchlist'].includes(heading) ? 'text-center' : 'text-left'}`} >
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>

              <tbody>
                {results.map((section) => {
                  const statusLabel = section.status === 'OPEN' ? 'Open'
                    : section.status === 'CLOSED' ? 'Closed'
                      : section.status === 'CANCELLED' ? 'Cancelled' : 'Unknown'
                  const isWatched = courses.some(
                    (course) => course.section_id === section.id
                  )

                  return (
                    <tr key={section.id} className="border-t border-slate-200 hover:bg-slate-50">
                      <td className="px-5 py-3 text-left">{section.crn}</td>
                      <td className="px-5 py-3 text-left font-bold whitespace-nowrap">{section.course}</td>
                      <td className="px-5 py-3 text-left">{section.section ?? '—'}</td>
                      <td className="px-5 py-3 text-right tabular-nums">{section.max ?? '—'}</td>
                      <td className="px-5 py-3 text-right tabular-nums">{section.now ?? '—'}</td>

                      <td className="px-5 py-3 text-center">
                        <span className={`inline-block min-w-[88px] rounded-md px-3 py-1.5 text-center text-sm font-semibold ${
                          section.status === 'OPEN'
                            ? 'bg-green-100 text-green-700'
                            : section.status === 'CLOSED'
                              ? 'bg-red-100 text-red-600'
                              : 'bg-slate-100 text-slate-600'
                        }`}>
                          {statusLabel}
                        </span>
                      </td>

                      <td className="px-5 py-3 text-center"><LastSeen timestamp={section.last_checked_at} /></td>

                      <td className="px-5 py-3 text-center">
                        <button
                          type="button"
                          disabled={isWatched || !watchlistReady || pendingId !== null}
                          onClick={() => onAdd(section)}
                          className={`mx-auto flex items-center justify-center gap-2 rounded-md px-3 py-2 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-60 ${
                            isWatched
                              ? 'cursor-not-allowed bg-slate-100 text-slate-500'
                              : 'cursor-pointer bg-red-100 text-[#D60000] hover:bg-red-200'
                          }`}
                        >
                          {isWatched ? <Check size={18} /> : <BookmarkPlus size={18} />}
                          {isWatched ? 'Added' : pendingId === section.id ? 'Adding…' : 'Add'}
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {results !== null && pagination.total > 0 && (
        <nav aria-label="Search results pagination" className="mt-4 flex flex-wrap items-center justify-between gap-4">
          <p role="status" className="text-slate-600">
            Page {Math.floor(pagination.offset / pagination.limit) + 1} · {pagination.total} matching results
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              disabled={loading || pagination.offset === 0}
              onClick={() => search(submittedFilters, Math.max(0, pagination.offset - pagination.limit))}
              className="cursor-pointer rounded-md border border-slate-300 px-4 py-2 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={loading || pagination.offset + pagination.limit >= pagination.total}
              onClick={() => search(submittedFilters, pagination.offset + pagination.limit)}
              className="cursor-pointer rounded-md border border-slate-300 px-4 py-2 font-semibold hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </nav>
      )}
    </section>
  )
}
