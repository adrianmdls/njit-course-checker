import { Outlet } from 'react-router'
import { useAuth } from '../auth'
import Header from '../components/Header'

export default function MainLayout() {
  const { user } = useAuth()
  return (
    <div className="min-h-screen bg-[#F5F7FA] text-[#0B1733]">
      <Header key={user?.id} />
      <main>
        <Outlet />
      </main>
    </div>
  )
}
