/* eslint-disable react/only-export-components -- Keep the small auth context and its helpers together. */
import { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router'
import { authDestination, readReturnTo, verificationRequiredPath } from './authNavigation'

export { verificationRequiredPath }
const sessionError = 'Unable to check your session. Please retry.'
const sessionChangeKey = 'njit:session-change'
const sessionMutations = new Set(['login', 'logout', 'change-password', 'delete-account'])

export function accountHeaders(userId) {
  return { 'X-Expected-User-Id': String(userId) }
}

export function sessionFetch(path, options, mode = 'shared') {
  // Wait for rolling Set-Cookie headers before login/logout can replace the cookie in another tab.
  const locks = window.navigator?.locks
  return locks
    ? locks.request(sessionChangeKey, { mode, signal: options.signal }, () => fetch(path, options))
    : fetch(path, options)
}

function hasSessionUser(user) {
  return Number.isSafeInteger(user?.id) && user.id > 0 && typeof user.email_verification_required === 'boolean'
}

function withVerificationDeadline(user) {
  const remaining = user.verification_cooldown_ms
  return remaining > 0 ? { ...user, verificationCooldownUntil: Date.now() + remaining } : user
}

async function readSessionUser() {
  const { user } = await authRequest('me')
  if (!hasSessionUser(user)) throw new Error(sessionError)
  return withVerificationDeadline(user)
}

export async function recoverApplicationAccess(response, refresh, signal) {
  if (signal?.aborted) return true
  if (response.status === 401) {
    refresh()
    return true
  }
  if (response.status !== 403 && response.status !== 409) return false
  const data = await response.json().catch(() => null)
  if (signal?.aborted) return true
  if (data?.code === 'ACCOUNT_CHANGED') {
    refresh()
    return true
  }
  if (data?.code !== 'EMAIL_VERIFICATION_REQUIRED') return false
  refresh(true)
  return true
}

export async function authRequest(path, body, userId) {
  const url = `/api/auth/${path}`
  const options = {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? {} : {
      'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker',
      ...(userId === undefined ? {} : accountHeaders(userId)),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
  const response = path === 'me' ? await fetch(url, options)
    : await sessionFetch(url, options, sessionMutations.has(path) ? 'exclusive' : 'shared')
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const error = new Error(data?.error || 'Request failed')
    error.status = response.status
    error.code = data?.code
    error.fields = data?.fields
    if (response.status === 429) error.retryAfter = response.headers.get('Retry-After')
    throw error
  }
  return response.status === 204 ? null : response.json()
}
const AuthContext = createContext(null)
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // Session reads may only update the auth generation in which they started.
  const generation = useRef(0)
  const sessionRequest = useRef(0)
  const externalChange = useRef(0)
  const credentialMutation = useRef(null)
  const channel = useRef(null)
  const refresh = useCallback(async (verificationDenied = false, { background = false } = {}) => {
    if (credentialMutation.current !== null) return
    const version = generation.current
    const request = ++sessionRequest.current
    const current = () => version === generation.current && request === sessionRequest.current
    if (!background) {
      setLoading(true)
      setError('')
    }
    try {
      const user = await readSessionUser()
      // A contradictory session response would remount the denied page and repeat the request.
      if (verificationDenied === true && !user.email_verification_required) throw new Error(sessionError)
      if (!current()) return
      setUser(user)
      setError('')
      return user
    }
    catch (failure) {
      if (!current()) return
      setUser(null)
      setError(failure.status === 401 ? '' : sessionError)
    } finally { if (current()) setLoading(false) }
  }, [])
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- Restore the server session on mount.
    refresh()
    function sessionChanged() {
      externalChange.current += 1
      refresh()
    }
    function onStorage(event) {
      if (event.key === sessionChangeKey && event.newValue) sessionChanged()
    }
    try {
      channel.current = new window.BroadcastChannel(sessionChangeKey)
      channel.current.addEventListener('message', sessionChanged)
    } catch {
      window.addEventListener('storage', onStorage)
    }
    const revalidate = () => refresh(false, { background: true })
    const onVisibility = () => { if (document.visibilityState === 'visible') revalidate() }
    const onPageShow = event => { if (event.persisted) revalidate() }
    window.addEventListener('focus', revalidate)
    window.addEventListener('pageshow', onPageShow)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      sessionRequest.current += 1
      channel.current?.close()
      channel.current = null
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('focus', revalidate)
      window.removeEventListener('pageshow', onPageShow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh])
  function notifySessionChange() {
    // Other tabs must read the cookie-backed session themselves.
    try {
      if (channel.current) channel.current.postMessage(null)
      else window.localStorage.setItem(sessionChangeKey, `${Date.now()}-${Math.random()}`)
    } catch {
      // Session revalidation on return still works if browser storage is unavailable.
    }
  }
  async function verificationChanged(options) {
    notifySessionChange()
    await refresh(false, options)
  }
  async function login(identifier, password) {
    const version = ++generation.current
    let change = externalChange.current
    try {
      const data = await authRequest('login', { identifier, password })
      notifySessionChange()
      if (version !== generation.current) {
        await refresh()
        return
      }
      let user = data?.user
      if (!hasSessionUser(user) || change !== externalChange.current) {
        change = externalChange.current
        setLoading(true)
        try { user = await readSessionUser() }
        catch {
          if (version !== generation.current) return
          setUser(null)
          setError(sessionError)
          throw new Error(sessionError)
        }
      } else user = withVerificationDeadline(user)
      if (version !== generation.current) return
      if (change !== externalChange.current) return await refresh()
      setUser(user)
      setError('')
      return user
    } catch (failure) {
      // A failed login must not discard a session change made in another tab.
      if (version === generation.current && change !== externalChange.current) await refresh()
      throw failure
    } finally {
      if (version === generation.current) {
        // Also invalidate session reads started while this mutation was pending.
        generation.current += 1
        setLoading(false)
      }
    }
  }
  async function changeAccountSession(path, body) {
    if (!user) return
    const version = ++generation.current
    const change = externalChange.current
    try {
      let data
      // A restoration between the credential write and cookie rotation can see the revoked cookie.
      if (path !== 'logout') credentialMutation.current = version
      try { data = await authRequest(path, body, user.id) }
      finally { if (credentialMutation.current === version) credentialMutation.current = null }

      notifySessionChange()
      const rotated = data?.session === 'rotated'
      if (version !== generation.current || change !== externalChange.current) {
        await refresh(false, { background: rotated })
      } else if (!rotated) {
        setUser(null)
        setError('')
      }
      return data
    } catch (failure) {
      if (failure.status === 401 || failure.code === 'ACCOUNT_CHANGED') {
        await refresh()
        if (path === 'logout') return
      } else if (failure.code === 'EMAIL_VERIFICATION_REQUIRED') {
        await refresh(true)
      } else if (version === generation.current && change !== externalChange.current) {
        await refresh()
      }
      throw failure
    } finally {
      if (version === generation.current) {
        generation.current += 1
        setLoading(false)
      }
    }
  }
  const logout = () => changeAccountSession('logout', {})
  const changePassword = passwords => changeAccountSession('change-password', passwords)
  const deleteAccount = currentPassword => changeAccountSession('delete-account', { currentPassword })
  return <AuthContext.Provider value={{ user, loading, error, refresh, login, logout, verificationChanged, changePassword, deleteAccount }}>{children}</AuthContext.Provider>
}
export function useAuth() { return useContext(AuthContext) }

export function SessionHome() {
  const { user, loading } = useAuth()
  if (loading) return <div className="auth-layout"><p role="status" className="feedback">Checking session…</p></div>
  return <Navigate to={authDestination(user)} replace />
}

export function RequireAuth({ verificationPage = false }) {
  const { user, loading, error, refresh } = useAuth()
  const { pathname, search, hash, state } = useLocation()
  if (loading) return <div className="auth-layout"><p role="status" className="feedback">Checking session…</p></div>
  if (error || (user && !hasSessionUser(user))) {
    return <div className="auth-layout gap-3">
      <p role="alert" className="feedback feedback-error">{error || sessionError}</p>
      <button type="button" className="action action-secondary" onClick={() => refresh()}>Retry</button>
    </div>
  }
  const returnTo = verificationPage ? readReturnTo(state?.returnTo) : readReturnTo(pathname + search + hash)
  if (!user) return <Navigate to="/login" replace state={{ returnTo }} />
  const required = user.email_verification_required === true
  if (required !== verificationPage) {
    return <Navigate to={authDestination(user, returnTo)} replace state={required ? { returnTo } : undefined} />
  }
  return <Outlet key={user.id} />
}
