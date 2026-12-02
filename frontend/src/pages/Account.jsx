import { useAuth } from '../auth'

export default function Account() {
  const { user } = useAuth()

  return (
    <div className="auth-layout">
      <div className="auth-card max-w-[545px]">
        <h1 className="mb-5 text-center text-3xl font-bold sm:mb-8 sm:text-4xl">
          Account Settings
        </h1>

        <div className="space-y-4 sm:space-y-6">
          <div>
            <label htmlFor="account-username" className="mb-2 block font-semibold text-[#0B1733]">
              Username
            </label>
            <input
              id="account-username"
              type="text"
              value={user.username}
              readOnly
              className="field bg-slate-50"
            />
          </div>

          <div>
            <label htmlFor="account-email" className="mb-2 block font-semibold text-[#0B1733]">
              Email Address
            </label>
            <input
              id="account-email"
              type="email"
              value={user.email}
              readOnly
              className="field bg-slate-50"
            />
          </div>
        </div>
      </div>
    </div>
  )
}
