import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

type ChartPoint = { id: string; label: string; content: ReactNode; values: [string, string][] }

// График задаёт вид точек и подписи величин. Выбор — обычный клик кнопки, в том числе с клавиатуры.
// Свайп и прокрутку ведёт браузер, клик после долгого касания уже гасит useHold у карточки.
export function ChartPoints({ label, className, points }: { label: string; className: string; points: ChartPoint[] }) {
  const [selected, setSelected] = useState<string | null>(null)
  const active = useRef<HTMLButtonElement>(null)
  const index = points.findIndex((point) => point.id === selected)
  const point = points[index]
  useEffect(() => {
    if (!selected) return
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !active.current?.contains(event.target)) setSelected(null)
    }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSelected(null) }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('click', dismiss, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('click', dismiss, true)
      document.removeEventListener('keydown', escape)
    }
  }, [selected])

  return <div className={`chart-points ${className}`} role="group" aria-label={label}>
    {points.map(({ id, label, content }) => <button key={id} type="button" aria-label={label}
      ref={id === selected ? active : undefined} aria-pressed={id === selected}
      onClick={() => setSelected(id === selected ? null : id)}>
      {content}
    </button>)}
    {point && <div className={`chart-numbers${index < points.length / 2 ? ' right' : ''}`} role="status">
      <b>{point.label}</b>
      {point.values.map(([name, value]) => <div key={name}><span>{name}</span><b>{value}</b></div>)}
    </div>}
  </div>
}
