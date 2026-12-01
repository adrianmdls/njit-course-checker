
import { useEffect, useRef, useState } from 'react'
import { Bookmark, Search, Trash2, Bell } from 'lucide-react'
import { accountHeaders, recoverApplicationAccess, sessionFetch, useAuth } from '../auth'

import SearchCourses from '../components/SearchCourses'
import LastSeen from '../components/LastSeen'
import CourseAvailabilityInfo from '../components/CourseAvailabilityInfo'
import { termLabel } from '../utils/courseFormatting'

export default function Dashboard() {
  const { user, refresh } = useAuth()
  const userId = user.id
  const [activeTab, setActiveTab] = useState('watchlist')
  const [courses, setCourses] = useState([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [pending, setPending] = useState(null)
  const mutation = useRef(null)
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    const version = revision.current
    async function load() {
      setLoading(true)
      setError('')
      try {
        const response = await sessionFetch('/api/watchlist', {
          credentials: 'same-origin', headers: accountHeaders(userId), signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (!response.ok && await recoverApplicationAccess(response, refresh, controller.signal)) return
        if (!response.ok) throw new Error('Watchlist unavailable')
        const data = await response.json()
        if (!Array.isArray(data.sections)) throw new Error('Invalid watchlist response')
        if (controller.signal.aborted || version !== revision.current) return
        setCourses(data.sections)
        setLoaded(true)
      } catch {
        if (!controller.signal.aborted && version === revision.current) {
          setLoaded(false)
          setError('Unable to load your watchlist. Check your connection and retry.')
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    load()
    return () => controller.abort()
  }, [refresh, attempt, activeTab, userId])

  useEffect(() => () => mutation.current?.abort(), [])

  async function changeWatchlist(section, method = 'POST') {
    const add = method === 'POST'
    const remove = method === 'DELETE'
    const preference = method === 'PATCH'
    const id = add ? section.id : section.section_id
    if (mutation.current || loading || !loaded) return
    if (add && courses.some(course => course.section_id === id)) return
    const controller = new AbortController()
    mutation.current = controller
    revision.current += 1
    setPending({ id, method })
    setError('')
    try {
      const body = add ? { section_id: id } : remove ? {} : { notifications_enabled: section.notifications_enabled !== true }
      const response = await sessionFetch(add ? '/api/watchlist' : `/api/watchlist/${id}`, {
        method, credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker', ...accountHeaders(userId),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      if (!response.ok && await recoverApplicationAccess(response, refresh, controller.signal)) return
      let savedPreference
      if (preference) {
        if (!response.ok) throw new Error('Notification preference update failed')
        const saved = await response.json()
        if (saved?.section_id !== id || typeof saved.notifications_enabled !== 'boolean') {
          throw new Error('Invalid notification preference response')
        }
        savedPreference = saved.notifications_enabled
      } else if (!response.ok && !(remove && response.status === 404) && !(add && response.status === 409)) {
        // Duplicate adds and already-removed entries reconcile with the stored watchlist.
        throw new Error(add && response.status === 404
          ? 'This section is no longer available. Search again.'
          : `Unable to ${remove ? 'remove' : 'add'} this section. Please retry.`)
      }
      if (controller.signal.aborted) return
      revision.current += 1
      if (remove) setCourses(current => current.filter(course => course.section_id !== id))
      else if (preference) setCourses(current => current.map(course => course.section_id !== id
        ? course : { ...course, notifications_enabled: savedPreference }))
      else setCourses(current => current.some(course => course.section_id === id)
        ? current : [...current, { ...section, section_id: id, notifications_enabled: false }])
      if (add && response.status === 409) setAttempt(value => value + 1)
    } catch (failure) {
      if (controller.signal.aborted) return
      setError(preference ? 'Unable to save your notification preference. Please retry.'
        : failure instanceof TypeError ? 'Unable to update your watchlist. Check your connection and retry.'
        : failure.message || 'Unable to update your watchlist. Please retry.')
    } finally {
      mutation.current = null
      if (!controller.signal.aborted) setPending(null)
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1700px] px-3 py-6 sm:px-6 md:px-12 md:py-10">
      <div className="rounded-xl bg-white px-3 py-5 shadow-sm sm:px-5 md:px-8 md:py-6">

        
        {/* Dashboard tabs */}
        <div className="flex justify-center gap-3 border-b border-slate-200">
        {[
            { id: 'watchlist', label: 'Watchlist', Icon: Bookmark },
            { id: 'search', label: 'Search Courses', Icon: Search },
        ].map(({ id, label, Icon }) => (
            <div
            key={id}
            className={`min-w-0 flex-1 border-b-[3px] pb-2 sm:flex-none ${
                activeTab === id
                ? 'border-[#D60000]'
                : 'border-transparent'
            }`}
            >
            <button
                type="button"
                onClick={() => setActiveTab(id)}
                className={`flex min-h-[48px] w-full cursor-pointer items-center justify-center gap-2 rounded-md px-3 py-3 text-sm font-semibold transition-colors sm:min-h-[54px] sm:min-w-[275px] sm:gap-3 sm:px-6 sm:text-lg ${
                activeTab === id
                    ? 'bg-[#D60000] text-white'
                    : 'bg-slate-50 text-[#0B1733] hover:bg-slate-100'
                }`}
            >
                <Icon
                size={25}
                fill={
                    id === 'watchlist' && activeTab === id
                    ? 'currentColor'
                    : 'none'
                }
                />
                {label}
            </button>
            </div>
        ))}
        </div>


        {loading && <p role="status" className="mt-6 text-slate-500">Loading your watchlist…</p>}
        {error && <p role="alert" className="mt-6 text-red-600">{error}</p>}
        {!loading && !loaded && <button type="button" onClick={() => setAttempt(value => value + 1)} className="mt-3 rounded-md border border-slate-300 px-4 py-2 font-semibold">Retry watchlist</button>}

        {activeTab === 'watchlist' ? (
          <section className="mt-6" aria-labelledby="watchlist-heading">
            <div className="mb-4 flex items-center gap-1">
              <h2 id="watchlist-heading" className="text-xl font-bold">Watchlist ({courses.length})</h2>
              <CourseAvailabilityInfo />
            </div>
            <p id="notify-help" className="mb-3 text-sm text-slate-600">Notify saves your preference for section openings and closings. Receiving emails requires a verified email address.</p>
            <div className="overflow-x-auto rounded-md border border-slate-200">
              <table className="w-full min-w-[1280px] table-fixed border-collapse text-left text-[#0B1733]">
                <colgroup>
                  <col style={{ width: '8%' }} />
                  <col style={{ width: '13%' }} />
                  <col style={{ width: '13%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '10%' }} />
                  <col style={{ width: '14%' }} />
                  <col style={{ width: '9%' }} />
                  <col style={{ width: '6%' }} />
                </colgroup>
                <thead className="bg-slate-50">
                  <tr>
                    {['CRN', 'Course', 'Term', 'Section', 'Capacity', 'Enrolled', 'Status', 'Last Checked', 'Notify', 'Remove'].map((heading) => (
                      <th
                        key={heading}
                        className={`${heading === 'Remove' ? 'px-2' : 'px-3'} py-4 text-sm font-semibold whitespace-nowrap ${['Capacity', 'Enrolled'].includes(heading) ? 'text-right' : ['Status', 'Last Checked', 'Notify', 'Remove'].includes(heading) ? 'text-center' : 'text-left'}`}
                      >
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {courses.map((course) => {
                    const unavailable = course.is_active === false
                    const notify = course.notifications_enabled === true
                    const saving = pending?.method === 'PATCH' && pending.id === course.section_id
                    const statusLabel = unavailable ? 'Unavailable'
                      : { OPEN: 'Open', CLOSED: 'Closed', CANCELLED: 'Cancelled' }[course.status] ?? 'Unknown'

                    return (
                      <tr key={course.section_id} className="border-t border-slate-200 hover:bg-slate-50">
                        <td className="px-3 py-3 text-left">{course.crn}</td>

                        <td className="px-3 py-3 text-left font-bold break-words">
                          <span title={course.title ?? undefined}>{course.course}</span>
                        </td>

                        <td className="px-3 py-3 text-left whitespace-nowrap">{termLabel(course.term)}</td>
                        <td className="px-3 py-3 text-left">{course.section ?? '—'}</td>
                        <td className="px-3 py-3 text-right tabular-nums">{unavailable ? '—' : course.max ?? '—'}</td>
                        <td className="px-3 py-3 text-right tabular-nums">{unavailable ? '—' : course.now ?? '—'}</td>

                        <td className="px-3 py-3 text-center">
                          <span
                            className={`inline-block min-w-[88px] rounded-md px-3 py-1.5 text-center text-sm font-semibold ${
                              unavailable ? 'bg-slate-100 text-slate-600' : course.status === 'OPEN'
                                ? 'bg-green-100 text-green-700'
                                : course.status === 'CLOSED' ? 'bg-red-100 text-red-600' : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {statusLabel}
                          </span>
                          {unavailable && <p className="mt-1 text-xs text-slate-500">Previously marked unavailable; awaiting a new Banner observation.</p>}
                        </td>

                        <td className="px-3 py-3 text-center">
                          <LastSeen timestamp={course.last_checked_at} />
                        </td>

                        <td className="px-3 py-3 text-center">
                          <button type="button" onClick={() => changeWatchlist(course, 'PATCH')}
                            disabled={loading || !loaded || pending !== null} aria-pressed={notify} aria-busy={saving}
                            aria-label={`Email notifications for ${course.course} section ${course.section ?? 'unknown'} (${course.term})`}
                            aria-describedby="notify-help" title={saving ? 'Saving notification preference…' : 'Email notifications for openings and closings'}
                            className={`mx-auto flex size-10 cursor-pointer items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-60 ${notify ? 'bg-red-50 text-red-700 hover:bg-red-100' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
                            <Bell size={18} fill={notify ? 'currentColor' : 'none'} aria-hidden="true"
                              className={saving ? 'animate-pulse motion-reduce:animate-none' : undefined} />
                          </button>
                        </td>

                        <td className="px-2 py-3 text-center">
                          <button
                            type="button"
                            onClick={() => changeWatchlist(course, 'DELETE')}
                            disabled={loading || !loaded || pending !== null}
                            aria-label={`Remove ${course.course} section ${course.section ?? "unknown"} (${course.term}) from watchlist`}
                            title={`Remove ${course.course} section ${course.section ?? "unknown"} from watchlist`}
                            className="mx-auto flex min-h-10 cursor-pointer items-center justify-center rounded-md bg-red-50 px-3 py-2 text-red-700 hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {pending?.method === 'DELETE' && pending.id === course.section_id ? 'Removing…' : <Trash2 size={18} />}
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>

              {loaded && !loading && courses.length === 0 && (
                <p className="p-8 text-center text-slate-500">
                  Your watchlist is empty.
                </p>
              )}
            </div>
          </section>
        ) : (
            <SearchCourses courses={courses} onAdd={changeWatchlist} watchlistReady={loaded && !loading && pending === null}
              pendingId={pending?.method === 'POST' ? pending.id : null} />
        )}
      </div>
    </div>
  )
}
