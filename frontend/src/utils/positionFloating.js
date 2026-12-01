// Fixed, top-layer panels stay independent of table layout and scrolling.
export function positionFloating(trigger, panel, viewport = window, { align = 'start', gap = 6 } = {}) {
  const anchor = trigger.getBoundingClientRect()
  const { width, height } = panel.getBoundingClientRect()
  const preferredLeft = align === 'end' ? anchor.right - width : anchor.left
  const left = Math.max(12, Math.min(preferredLeft, viewport.innerWidth - width - 12))
  const below = anchor.bottom + gap
  const above = below + height > viewport.innerHeight - 12
  const preferredTop = above ? anchor.top - height - gap : below
  const top = Math.max(12, Math.min(preferredTop, viewport.innerHeight - height - 12))
  panel.style.left = `${left}px`
  panel.style.top = `${top}px`
  return { above, arrowOffset: Math.max(12, Math.min((anchor.left + anchor.right) / 2 - left, width - 12)) }
}
