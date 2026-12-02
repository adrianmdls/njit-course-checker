import { Outlet } from 'react-router'
import { useAuth } from '../auth'
import Header from '../components/Header'

export default function MainLayout() {
  const { user } = useAuth()
  return (
    <div className="flex min-h-dvh flex-col bg-[#F5F7FA] text-[#0B1733]">
      <a href="#main-content" onClick={event => {
        // Keep the router and verification fragment independent of skip navigation.
        event.preventDefault()
        document.getElementById('main-content')?.focus()
      }} className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-white focus:px-4 focus:py-3 focus:font-semibold">
        Skip to main content
      </a>
      <Header key={user?.id} />
      <main id="main-content" tabIndex={-1} className="flex flex-1 flex-col focus-visible:outline-offset-[-2px]">
        <Outlet />
      </main>
    </div>
  )
}
