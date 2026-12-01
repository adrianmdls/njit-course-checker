export const verificationRequiredPath = '/verification-required'

export function readReturnTo(value) {
  // Only registered application pages can be post-authentication destinations.
  if (typeof value !== 'string') return
  const pathname = value.split(/[?#]/, 1)[0].toLowerCase().replace(/\/$/, '')
  return ['/dashboard', '/account'].includes(pathname) ? value : undefined
}

export function authDestination(user, returnTo) {
  if (!user) return '/login'
  return user.email_verification_required ? verificationRequiredPath : readReturnTo(returnTo) ?? '/dashboard'
}
