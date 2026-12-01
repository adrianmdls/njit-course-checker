import { useEffect, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../auth'

function readToken(hash) {
  const params = new URLSearchParams(hash.slice(1))
  const token = params.get('token')
  // A canonical, unpadded base64url encoding of 32 bytes has two zero padding bits.
  return params.size === 1 && token?.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token)
    ? token : null
}

export default function VerificationFlow() {
  const { pathname, hash, key, state } = useLocation()
  const navigate = useNavigate()
  const { user } = useAuth()
  const [link, setLink] = useState(null)
  const incoming = pathname === '/verify-email' && Boolean(hash)
  const flow = state?.verification

  useEffect(() => {
    // Keep the token in this layout's memory. History carries only the flow ID.
    // eslint-disable-next-line react/set-state-in-effect -- Capture the link before replacing the fragment.
    if (incoming) setLink({ id: key, token: readToken(hash) })
    else setLink(current => current?.id === flow ? current : null)
    if (incoming) navigate('/verify-email', { replace: true, state: { verification: key } })
  }, [flow, hash, incoming, key, navigate])

  if (incoming) return <p role="status" className="p-10">Opening verification link…</p>
  const current = link?.id === flow ? link : null
  return <Outlet key={`${key}:${user?.id ?? ''}`} context={{
    link: current,
    clearLink: () => setLink(latest => latest === current ? null : latest),
  }} />
}
