import { useEffect, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../auth'
import { readReturnTo, verificationRequiredPath } from '../authNavigation'

const linkKey = 'njit:verification-link'
const destinationKey = 'njit:verification-destination'
const continuationLifetime = 15 * 60 * 1000

function validToken(token) {
  // A canonical, unpadded base64url encoding of 32 bytes has two zero padding bits.
  return typeof token === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token)
}

function readStored(key) {
  try { return JSON.parse(window.sessionStorage.getItem(key)) }
  catch { return null }
}

function store(key, value) {
  try {
    if (value) window.sessionStorage.setItem(key, JSON.stringify(value))
    else window.sessionStorage.removeItem(key)
  } catch {
    // Keep the active flow usable in memory when browser storage is unavailable.
  }
}

function readCurrentLink() {
  const saved = readStored(linkKey)
  return validToken(saved?.token) && saved.expiresAt > Date.now() ? saved : null
}

function removeStoredLink(id) {
  if (readStored(linkKey)?.id === id) store(linkKey, null)
}

export default function VerificationFlow() {
  const { pathname, hash, key, state } = useLocation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const flow = state?.verification
  const onVerificationPage = pathname === '/verify-email'
  const onLoginPage = pathname === '/login'
  const incoming = onVerificationPage && Boolean(hash)
  const inFlow = onVerificationPage || onLoginPage
  const returnTo = readReturnTo(state?.returnTo)
  const [link, setLink] = useState(readCurrentLink)

  useEffect(() => {
    if (incoming) {
      const params = new URLSearchParams(hash.slice(1))
      const token = params.get('token')
      const valid = params.size === 1 && validToken(token)
      const id = Array.from(window.crypto.getRandomValues(new Uint32Array(4))).join('-')
      const next = valid ? { id, token, expiresAt: Date.now() + continuationLifetime } : null
      const saved = readStored(destinationKey)
      const destination = returnTo ?? (saved?.expiresAt > Date.now() ? readReturnTo(saved.returnTo) : undefined)
      // Only the opaque ID and internal destination enter browser history.
      // eslint-disable-next-line react/set-state-in-effect -- Capture the fragment before replacing it, including when storage is blocked.
      setLink(next)
      store(linkKey, next)
      navigate('/verify-email', { replace: true, state: {
        verification: next?.id, invalidVerification: !valid, returnTo: destination,
      } })
    } else {
      if (!inFlow || !flow || readCurrentLink()?.id !== flow) store(linkKey, null)
      setLink(current => inFlow && current?.id === flow ? current : null)
    }
  }, [flow, hash, inFlow, incoming, navigate, returnTo])

  useEffect(() => {
    if (inFlow || pathname === verificationRequiredPath) {
      if (returnTo) store(destinationKey, { returnTo, expiresAt: Date.now() + continuationLifetime })
    } else store(destinationKey, null)
  }, [inFlow, pathname, returnTo])

  useEffect(() => {
    if (!link) return
    const timeout = setTimeout(() => {
      removeStoredLink(link.id)
      setLink(current => current === link ? null : current)
    }, Math.max(0, link.expiresAt - Date.now()))
    return () => clearTimeout(timeout)
  }, [link])

  if (incoming) return <div className="auth-layout"><p role="status" className="feedback">Opening verification link…</p></div>
  if (!inFlow) return <Outlet />
  const current = link?.id === flow ? link : null
  return <Outlet key={`${key}:${user?.id ?? ''}`} context={{
    link: current,
    returnTo,
    linkProblem: state?.invalidVerification ? 'malformed' : flow && !current ? 'expired' : undefined,
    clearLink: () => {
      if (!current) return
      removeStoredLink(current.id)
      setLink(latest => latest === current ? null : latest)
    },
  }} />
}
