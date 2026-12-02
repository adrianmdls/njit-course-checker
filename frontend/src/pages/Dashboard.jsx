
import { useCallback, useEffect, useRef, useState } from 'react'
import { Bookmark, Search, Trash2, BellOff, BellRing, LoaderCircle } from 'lucide-react'
import { accountHeaders, recoverApplicationAccess, sessionFetch, useAuth } from '../auth'

import SearchCourses from '../components/SearchCourses'
import LastSeen from '../components/LastSeen'
import CourseAvailabilityInfo from '../components/CourseAvailabilityInfo'
import { termLabel } from '../utils/courseFormatting'
import { positionFloating } from '../utils/positionFloating'
import { useTableOverflow } from '../utils/useTableOverflow'

const removalPopoverId = 'watchlist-removal'
const availabilityOrder = ['Open', 'Closed', 'Cancelled', 'Unknown', 'Unavailable']
const naturalOrder = new Intl.Collator('en', { numeric: true })

function availabilityStatus(course) {
  if (course.is_active === false) return 'Unavailable'
  switch (course.status) {
    case 'OPEN': return 'Open'
    case 'CLOSED': return 'Closed'
    case 'CANCELLED': return 'Cancelled'
    default: return 'Unknown'
  }
}

function compareWatchlistRows(left, right) {
  const a = left.course
  const b = right.course
  return availabilityOrder.indexOf(left.status) - availabilityOrder.indexOf(right.status)
    || naturalOrder.compare(b.term, a.term)
    || naturalOrder.compare(a.course, b.course)
    || Number(!a.section) - Number(!b.section)
    || naturalOrder.compare(a.section ?? '', b.section ?? '')
    || a.section_id - b.section_id
}

export default function Dashboard() {
  const { user, refresh } = useAuth()
  const userId = user.id
  const [activeTab, setActiveTab] = useState('watchlist')
  const [courses, setCourses] = useState([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [savedMessage, setSavedMessage] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [pending, setPending] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  const mutation = useRef(null)
  const revision = useRef(0)
  const watchlistHeading = useRef(null)
  const searchTabButton = useRef(null)
  const watchlistScroller = useRef(null)
  const removalPopover = useRef(null)
  const cancelRemovalButton = useRef(null)
  const removalTrigger = useRef(null)
  const removalFocus = useRef(null)

  const ready = loaded && !loading && pending === null
  const removalTarget = confirmation && confirmation.userId === userId
    ? courses.find(course => course.section_id === confirmation.id) : undefined
  const rows = activeTab === 'watchlist' ? courses.map(course => ({
    course, status: availabilityStatus(course),
  })).sort(compareWatchlistRows) : []
  const openCount = rows.filter(row => row.status === 'Open').length
  const closedCount = rows.filter(row => row.status === 'Closed').length
  const otherCount = rows.length - openCount - closedCount
  const watchlistOverflow = useTableOverflow(watchlistScroller, rows.length > 0)

  const focusAfterRemoval = useCallback(trigger => {
    if (trigger?.isConnected && !trigger.disabled) trigger.focus()
    else watchlistHeading.current?.focus()
  }, [])

  const dismissRemoval = useCallback((restoreFocus = true) => {
    const panel = removalPopover.current
    if (panel?.matches(':popover-open')) panel.hidePopover()
    if (restoreFocus) focusAfterRemoval(removalTrigger.current)
    removalTrigger.current = null
    setConfirmation(null)
  }, [focusAfterRemoval])

  useEffect(() => {
    const panel = removalPopover.current
    const trigger = removalTrigger.current
    if (!panel || !trigger || !removalTarget) {
      if (panel?.matches(':popover-open')) {
        panel.hidePopover()
        focusAfterRemoval(trigger)
        removalTrigger.current = null
      }
      return
    }

    function position() {
      const anchor = trigger.getBoundingClientRect()
      const scroller = watchlistScroller.current?.getBoundingClientRect()
      if (anchor.bottom <= 0 || anchor.top >= window.innerHeight ||
        anchor.right <= Math.max(0, scroller?.left ?? 0) ||
        anchor.left >= Math.min(window.innerWidth, scroller?.right ?? window.innerWidth)) {
        dismissRemoval(false)
        return
      }
      const { above, arrowOffset } = positionFloating(trigger, panel, window, { align: 'end', gap: 9 })
      panel.dataset.placement = above ? 'above' : 'below'
      panel.style.setProperty('--removal-arrow-left', `${arrowOffset}px`)
    }
    function onPointerDown(event) {
      if (!panel.contains(event.target) && !trigger.contains(event.target)) dismissRemoval(false)
    }
    function onKeyDown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      dismissRemoval()
    }

    const opening = !panel.matches(':popover-open')
    if (opening) panel.showPopover()
    position()
    if (!panel.matches(':popover-open')) return
    if (opening) cancelRemovalButton.current?.focus({ preventScroll: true })
    window.addEventListener('scroll', position, true)
    window.addEventListener('resize', position)
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('scroll', position, true)
      window.removeEventListener('resize', position)
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [dismissRemoval, focusAfterRemoval, removalTarget])

  useEffect(() => {
    if (!ready || !removalFocus.current) return
    const trigger = removalFocus.current
    removalFocus.current = null
    focusAfterRemoval(trigger)
  }, [courses, error, focusAfterRemoval, ready])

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
        setConfirmation(current => current && !data.sections.some(course => course.section_id === current.id)
          ? null : current)
        setLoaded(true)
      } catch {
        if (!controller.signal.aborted && version === revision.current) {
          setLoaded(false)
          setConfirmation(null)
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
    setSavedMessage('')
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
      setSavedMessage(remove ? 'Section removed from your watchlist.'
        : preference ? 'Notification preference saved.' : 'Section added to your watchlist.')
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

  function confirmRemoval() {
    if (!removalTarget || !ready || mutation.current || !removalPopover.current?.matches(':popover-open')) return
    removalFocus.current = removalTrigger.current
    dismissRemoval(false)
    return changeWatchlist(removalTarget, 'DELETE')
  }

  return (
    <div className="mx-auto w-full max-w-[1700px] px-2 py-4 sm:px-5 sm:py-6 lg:px-8">
      <h1 className="sr-only">Dashboard</h1>
      <div className="rounded-xl bg-white px-2 py-4 shadow-sm sm:px-4 lg:px-6">
        <div className="flex justify-center gap-2 border-b border-slate-200 sm:gap-3">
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
                ref={id === 'search' ? searchTabButton : undefined}
                type="button"
                aria-pressed={activeTab === id}
                onClick={() => {
                  if (id !== 'watchlist') {
                    dismissRemoval(false)
                    removalFocus.current = null
                  }
                  setActiveTab(id)
                }}
                className={`action h-full w-full gap-1 px-1 text-sm sm:min-h-[54px] sm:min-w-[275px] sm:gap-3 sm:px-6 sm:text-lg ${
                activeTab === id
                    ? 'action-primary'
                    : 'bg-slate-50 text-[#0B1733] hover:bg-slate-100'
                }`}
            >
                <Icon
                aria-hidden="true"
                className="size-4 shrink-0 sm:size-6"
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


        {loading && <p role="status" className="feedback mt-4">Loading your watchlist…</p>}
        {error && <p role="alert" className="feedback feedback-error mt-4">{error}</p>}
        <span role="status" className="sr-only">{pending?.method === 'PATCH' ? 'Saving notification preference…'
          : pending?.method === 'POST' ? 'Adding section…'
            : pending?.method === 'DELETE' ? 'Removing section…' : savedMessage}</span>
        {!loading && !loaded && <button type="button" onClick={() => setAttempt(value => value + 1)} className="action action-secondary mt-3">Retry watchlist</button>}

        {activeTab === 'watchlist' ? (
          <section className="mt-4" aria-labelledby="watchlist-heading">
            <div className="mb-2 flex items-center gap-1">
              <h2 id="watchlist-heading" ref={watchlistHeading} tabIndex={-1} className="text-xl font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700">Watchlist</h2>
              <CourseAvailabilityInfo />
            </div>
            {loaded && !loading && (
              <dl id="watchlist-summary" aria-label="Watchlist summary" className="mb-3 flex flex-wrap gap-2 text-sm">
                <div className="badge gap-2"><dt>Watched</dt><dd className="tabular-nums">{rows.length}</dd></div>
                <div className="badge gap-2" data-status="Open"><dt>Open</dt><dd className="tabular-nums">{openCount}</dd></div>
                <div className="badge gap-2" data-status="Closed"><dt>Closed</dt><dd className="tabular-nums">{closedCount}</dd></div>
                {otherCount > 0 && <div className="badge gap-2"><dt>Other</dt><dd className="tabular-nums">{otherCount}</dd></div>}
              </dl>
            )}
            {rows.length > 0 && <p id="notify-help" className="mb-2 text-sm text-slate-600">Notify emails you about section openings and closings if you have a verified email address.</p>}
            {watchlistOverflow && <p id="watchlist-scroll-help" className="mb-2 text-sm text-slate-600">Scroll horizontally to see all columns.</p>}
            {rows.length > 0 && <div ref={watchlistScroller} className="overflow-x-auto rounded-md border border-slate-200"
              tabIndex={watchlistOverflow ? 0 : undefined} role={watchlistOverflow ? 'region' : undefined}
              aria-labelledby={watchlistOverflow ? 'watchlist-heading' : undefined}
              aria-describedby={watchlistOverflow ? 'watchlist-scroll-help' : undefined}>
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
                  {rows.map(({ course, status }) => {
                    const unavailable = status === 'Unavailable'
                    const notify = course.notifications_enabled === true
                    const saving = pending?.method === 'PATCH' && pending.id === course.section_id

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
                          <span className="badge min-w-22" data-status={status}>
                            {status}
                          </span>
                          {unavailable && <p className="mt-1 text-xs text-slate-500">Previously marked unavailable; awaiting a new Banner observation.</p>}
                        </td>

                        <td className="px-3 py-3 text-center">
                          <LastSeen timestamp={course.last_checked_at} />
                        </td>

                        <td className="px-3 py-3 text-center">
                          <button type="button" role="switch" onClick={() => changeWatchlist(course, 'PATCH')}
                            disabled={!ready} aria-checked={notify} aria-busy={saving}
                            aria-label={`Email notifications for ${course.course} section ${course.section ?? 'unknown'} (${course.term})`}
                            aria-describedby="notify-help"
                            title={saving ? 'Saving notification preference…' : notify ? 'Notifications enabled' : 'Notifications disabled'}
                            className="mx-auto flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-md px-2 enabled:hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-60">
                            <span aria-hidden="true" className={`relative h-6 w-11 shrink-0 rounded-full transition-colors duration-150 motion-reduce:transition-none ${notify ? 'bg-[#D60000]' : 'bg-slate-500'}`}>
                              <span className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-white transition-transform duration-150 motion-reduce:transition-none ${notify ? 'translate-x-5' : 'translate-x-0'}`} />
                            </span>
                            <span aria-hidden="true" className="flex size-[18px] shrink-0 items-center justify-center">
                              {saving ? <LoaderCircle size={18} className="animate-spin text-slate-600 motion-reduce:animate-none" />
                                : notify ? <BellRing size={18} className="text-[#D60000]" />
                                  : <BellOff size={18} className="text-slate-600" />}
                            </span>
                          </button>
                        </td>

                        <td className="px-2 py-3 text-center">
                          <button
                            type="button"
                            onClick={event => {
                              const trigger = event.currentTarget
                              if (trigger === removalTrigger.current) {
                                dismissRemoval()
                                return
                              }
                              dismissRemoval(false)
                              removalTrigger.current = trigger
                              setConfirmation({ id: course.section_id, userId })
                            }}
                            disabled={!ready}
                            aria-busy={pending?.method === 'DELETE' && pending.id === course.section_id}
                            aria-haspopup="dialog"
                            aria-expanded={removalTarget?.section_id === course.section_id}
                            aria-controls={removalPopoverId}
                            aria-label={`Remove ${course.course} section ${course.section ?? "unknown"} (${course.term}) from watchlist`}
                            title={`Remove ${course.course} section ${course.section ?? "unknown"} from watchlist`}
                            className="action action-destructive mx-auto flex w-11 px-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
                          >
                            {pending?.method === 'DELETE' && pending.id === course.section_id
                              ? <LoaderCircle size={18} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                              : <Trash2 size={18} aria-hidden="true" />}
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>}
            {loaded && !loading && rows.length === 0 && (
              <div className="rounded-md bg-slate-50 p-4 text-center sm:p-6">
                <p className="font-semibold">Your watchlist is empty.</p>
                <p className="mt-1 text-sm text-slate-600">Find a course section to start watching its availability.</p>
                <button type="button" onClick={() => {
                  searchTabButton.current?.focus()
                  setActiveTab('search')
                }} className="action action-primary mt-3">Search for courses</button>
              </div>
            )}
            <div ref={removalPopover} id={removalPopoverId} popover="manual" role="dialog"
              aria-labelledby="remove-watch-heading" aria-describedby="remove-watch-description"
              className="group fixed right-auto bottom-auto m-0 w-72 max-w-[calc(100vw-24px)] overflow-visible rounded-lg border border-slate-200 bg-white text-[#0B1733] shadow-lg">
              {removalTarget && <>
                <span aria-hidden="true" className="pointer-events-none absolute left-[var(--removal-arrow-left)] size-2.5 -translate-x-1/2 rotate-45 border-slate-200 bg-white group-data-[placement=above]:-bottom-1.5 group-data-[placement=above]:border-r group-data-[placement=above]:border-b group-data-[placement=below]:-top-1.5 group-data-[placement=below]:border-t group-data-[placement=below]:border-l" />
                <div className="max-h-[calc(100dvh-26px)] overflow-y-auto rounded-lg p-3">
                  <h3 id="remove-watch-heading" className="break-words font-semibold">Remove {removalTarget.course} ({removalTarget.section || 'unknown section'})?</h3>
                  <p id="remove-watch-description" className="mt-1 text-sm text-slate-600">
                    This also stops availability notifications.
                    <span className="sr-only"> {termLabel(removalTarget.term)}, CRN {removalTarget.crn}.</span>
                  </p>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <button ref={cancelRemovalButton} type="button" onClick={() => dismissRemoval()}
                      className="action action-secondary px-3 text-sm">Cancel</button>
                    <button type="button" disabled={!ready} onClick={confirmRemoval}
                      className="action action-primary px-3 text-sm">Remove</button>
                  </div>
                </div>
              </>}
            </div>
          </section>
        ) : (
            <SearchCourses courses={courses} onAdd={changeWatchlist} watchlistReady={ready}
              pendingId={pending?.method === 'POST' ? pending.id : null} />
        )}
      </div>
    </div>
  )
}
