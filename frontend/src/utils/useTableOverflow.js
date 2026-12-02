import { useEffect, useState } from 'react'

export function useTableOverflow(scroller, visible) {
  const [overflowing, setOverflowing] = useState(false)

  useEffect(() => {
    const element = scroller.current
    if (!visible || !element) return
    const update = () => setOverflowing(element.scrollWidth > element.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(element.firstElementChild)
    return () => observer.disconnect()
  }, [scroller, visible])

  return visible && overflowing
}
