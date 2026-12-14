import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

type Numbers = { label: string; values: [string, string][] }
type ChartPoint = Numbers & { id: string; ariaNote?: string; content: ReactNode }
type Selection = { id: string | number; target: HTMLElement }

// Только клик. Свайп и прокрутку ведёт браузер, клик после долгого касания уже гасит useHold у карточки.
export function useChartSelection<T extends Selection>(dismissOnScroll = true) {
  const [selected, setSelected] = useState<T | null>(null)
  useEffect(() => {
    if (!selected) return
    const clear = () => setSelected(null)
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !selected.target.contains(event.target)) clear()
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') clear() }
    const slot = dismissOnScroll ? selected.target.closest('.page-slot') : null
    const pager = slot?.closest('.pager')
    slot?.addEventListener('scroll', clear)
    pager?.addEventListener('scroll', clear)
    if (dismissOnScroll) window.addEventListener('resize', clear)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('click', dismiss, true)
    document.addEventListener('keydown', escape)
    return () => {
      slot?.removeEventListener('scroll', clear)
      pager?.removeEventListener('scroll', clear)
      window.removeEventListener('resize', clear)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('click', dismiss, true)
      document.removeEventListener('keydown', escape)
    }
  }, [selected, dismissOnScroll])
  const toggle = (next: T | null) => setSelected((current) => current?.id === next?.id ? null : next)
  return { selected, toggle }
}

// Плашка стоит напротив выбранного. Когда виден только край графика, оставляем её между шапкой и вкладками.
// В маленькой карточке, если рядом не помещается, поднимаем над точкой или опускаем под неё.
export function ChartNumbers({ label, values, right, anchor }: Numbers & {
  right?: boolean
  anchor?: { target: HTMLElement; x?: number; y?: number }
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = ref.current
    if (!box || !anchor) return
    const frame = box.parentElement!.getBoundingClientRect()
    const target = anchor.target.getBoundingClientRect()
    const x = target.left + (anchor.x ?? target.width / 2)
    const y = target.top + (anchor.y ?? target.height / 2)
    const top = (box.closest('.page-slot')?.getBoundingClientRect().top ?? 0) + 8
    const bottom = (document.querySelector('.bottom-nav')?.getBoundingClientRect().top ?? window.innerHeight) - 14
    const rect = box.getBoundingClientRect()
    const gap = anchor.y === undefined ? target.height / 2 + 4 : 12
    let preferred = Math.min(frame.bottom - rect.height - 16, Math.max(frame.top, y - rect.height / 2))
    if (x > rect.left - gap && x < rect.right + gap) {
      const above = y - gap - rect.height
      const below = y + gap
      const nearerBottom = y > frame.top + frame.height / 2
      preferred = above >= top && (nearerBottom || below + rect.height > bottom) ? above : below
    }
    box.style.top = `${Math.max(top, Math.min(preferred, bottom - rect.height)) - frame.top}px`
  })
  return <div ref={ref} className={`chart-numbers${anchor ? ' anchored' : ''}${right ? ' right' : ''}`} role="status">
    <b>{label}</b>
    {values.map(([name, value]) => <div key={name}><span>{name}</span><b>{value}</b></div>)}
  </div>
}

export function ChartPoints({ label, className, points }: { label: string; className: string; points: ChartPoint[] }) {
  const { selected, toggle } = useChartSelection(false)
  const index = points.findIndex((point) => point.id === selected?.id)
  const point = points[index]
  return <div className={`chart-points ${className}`} role="group" aria-label={label}>
    {points.map(({ id, label, ariaNote, content }) => <button key={id} type="button"
      aria-label={ariaNote ? `${label}, ${ariaNote}` : label}
      aria-pressed={id === selected?.id} onClick={(event) => toggle({ id, target: event.currentTarget })}>
      {content}
    </button>)}
    {point && <ChartNumbers label={point.label} values={point.values} right={index < points.length / 2}/>}
  </div>
}
