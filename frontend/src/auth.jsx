/* eslint-disable react/only-export-components -- Keep the small auth context and its helpers together. */
import { createContext, useContext, useEffect, useState, useRef, useCallback } from 'react'
import { Navigate, Outlet } from 'react-router'

export const verificationRequiredPath = '/verification-required'
const sessionError = 'Unable to check your session. Please retry.'

function hasVerificationStatus(user) {
  return typeof user?.email_verification_required === 'boolean'
}

async function readSessionUser() {
  const { user } = await authRequest('me')
  if (!hasVerificationStatus(user)) throw new Error(sessionError)
  return user
}

export async function recoverApplicationAccess(response, refresh, signal) {
  if (response.status === 401) {
    refresh()
    return true
  }
  if (response.status !== 403) return false
  const data = await response.json().catch(() => null)
  if (signal?.aborted) return true
  if (data?.code !== 'EMAIL_VERIFICATION_REQUIRED') return false
  refresh(true)
  return true
}

export async function authRequest(path, body) {
  const response = await fetch(`/api/auth/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Requested-With': 'NJIT-Course-Checker' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    const error = new Error(data?.error || 'Request failed')
    error.status = response.status
    if (response.status === 429) error.retryAfter = response.headers.get('Retry-After')
    throw error
  }
  return response.status === 202 || response.status === 204 ? null : response.json()
}
const AuthContext = createContext(null)
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // Session reads may only update the auth generation in which they started.
  const generation = useRef(0)
  const sessionRequest = useRef(0)
  const refresh = useCallback(async (verificationDenied = false) => {
    const version = generation.current
    const request = ++sessionRequest.current
    const current = () => version === generation.current && request === sessionRequest.current
    setLoading(true)
    setError('')
    try {
      const user = await readSessionUser()
      // A contradictory session response would remount the denied page and repeat the request.
      if (verificationDenied === true && !user.email_verification_required) throw new Error(sessionError)
      if (current()) setUser(user)
    }
    catch (failure) {
      if (!current()) return
      setUser(null)
      if (failure.status !== 401) setError(sessionError)
    } finally { if (current()) setLoading(false) }
  }, [])
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- Restore the server session on mount.
    refresh()
    return () => { sessionRequest.current += 1 }
  }, [refresh])
  async function login(identifier, password) {
    const version = ++generation.current
    try {
      const data = await authRequest('login', { identifier, password })
      if (version !== generation.current) return
      let user = data?.user
      if (!hasVerificationStatus(user)) {
        setLoading(true)
        try { user = await readSessionUser() }
        catch {
          if (version !== generation.current) return
          setUser(null)
          setError(sessionError)
          throw new Error(sessionError)
        }
      }
      if (version !== generation.current) return
      setUser(user)
      setError('')
      return user
    } finally {
      if (version === generation.current) {
        // Also invalidate session reads started while this mutation was pending.
        generation.current += 1
        setLoading(false)
      }
    }
  }
  async function logout() {
    const version = ++generation.current
    try {
      await authRequest('logout', {})
      if (version !== generation.current) return
      setUser(null)
      setError('')
    } finally {
      if (version === generation.current) {
        generation.current += 1
        setLoading(false)
      }
    }
  }
  return <AuthContext.Provider value={{ user, loading, error, refresh, login, logout }}>{children}</AuthContext.Provider>
}
export function useAuth() { return useContext(AuthContext) }
export function RequireAuth({ verificationPage = false }) {
  const { user, loading, error, refresh } = useAuth()
  if (loading) return <p role="status" className="p-10">Checking session…</p>
  if (error || (user && !hasVerificationStatus(user))) {
    return <div className="p-10"><p role="alert">{error || sessionError}</p><button onClick={() => refresh()}>Retry</button></div>
  }
  if (!user) return <Navigate to="/login" replace />
  const required = user.email_verification_required === true
  if (required !== verificationPage) {
    return <Navigate to={required ? verificationRequiredPath : '/dashboard'} replace />
  }
  return <Outlet />
}
