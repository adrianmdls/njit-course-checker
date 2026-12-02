import { useState } from 'react'
import { useAuth } from '../auth'
import { authDestination, readReturnTo } from '../authNavigation'
import { Link, useLocation } from 'react-router'
import { House, UserRound, LogOut } from 'lucide-react'

export default function Header() {
  const location = useLocation()
  const { user, logout } = useAuth()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  async function handleLogout() {
    setPending(true)
    setError('')
    try { await logout() } catch { setError('Logout failed. Please try again.') }
    finally { setPending(false) }
  }
  const verificationRequired = user?.email_verification_required === true

  const navButton = 'action w-full min-w-0 gap-1 px-1 text-sm sm:h-[50px] sm:w-auto sm:gap-2 sm:px-4 sm:text-base'

  function navButtonClass(path) {
    return `${navButton} action-secondary ${
      location.pathname === path
        ? 'border-njit bg-red-50 text-red-800 hover:bg-red-100'
        : 'border-slate-300 text-[#0B1733]'
    }`
  }

  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-[1800px] flex-col items-center justify-between gap-2 px-3 py-2 sm:min-h-20 sm:gap-3 sm:px-6 sm:py-3 lg:flex-row lg:px-12">
        <Link
          to={authDestination(user)}
          state={verificationRequired ? { returnTo: readReturnTo(location.state?.returnTo) } : undefined}
          className="rounded-sm text-center text-base font-bold text-[#0B1733] sm:text-2xl lg:text-3xl"
        >
          <span className="text-njit">NJIT</span>{' '}
          Course Availability Checker
        </Link>

        <nav
          aria-label="Main navigation"
          className={`grid w-full items-center gap-1.5 sm:flex sm:w-auto sm:max-w-none sm:justify-center sm:gap-3 ${
            !user ? 'max-w-sm grid-cols-2' : verificationRequired ? 'max-w-36 grid-cols-1' : 'max-w-sm grid-cols-3'
          }`}
        >
          {!user ? (
            <>
              <Link
                to="/login"
                className={`${navButtonClass('/login')} sm:w-[120px]`}
                aria-current={location.pathname === '/login' ? 'page' : undefined}
              >
                Login
              </Link>

              <Link
                to="/register"
                className={`${navButtonClass('/register')} sm:w-[120px]`}
                aria-current={location.pathname === '/register' ? 'page' : undefined}
              >
                Register
              </Link>
            </>
          ) : (
            <>
              {!verificationRequired && (
                <>
                  <Link
                    to="/dashboard"
                    className={navButtonClass('/dashboard')}
                    aria-current={location.pathname === '/dashboard' ? 'page' : undefined}
                  >
                    <House size={20} aria-hidden="true" className="hidden sm:block" />
                    Home
                  </Link>

                  <Link
                    to="/account"
                    className={navButtonClass('/account')}
                    aria-current={location.pathname === '/account' ? 'page' : undefined}
                  >
                    <UserRound size={20} aria-hidden="true" className="hidden sm:block" />
                    Account
                  </Link>
                </>
              )}

              <button
                type="button"
                onClick={handleLogout}
                disabled={pending}
                aria-busy={pending}
                className={`${navButton} action-primary whitespace-nowrap sm:min-w-39`}
              >
                <LogOut size={20} aria-hidden="true" className="hidden sm:block" />
                {pending ? 'Logging out…' : 'Logout'}
              </button>
            </>
          )}
        </nav>
      </div>
      {error && <p role="alert" className="feedback feedback-error mx-3 mb-2 text-center">{error}</p>}
    </header>
  )
}
