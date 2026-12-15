import { createContext, startTransition, useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import type { ReactElement } from 'react'
import type { analyticsIdle } from './page-idle'

export const AnalyticsVisible = createContext(true)

// Наблюдатель «Итога» следит за очередью независимо от снимка пространства.
// Доставляем ему момент подготовки без рендера всего экрана при каждом свайпе.
type Activity = { visible: boolean; onPrepare?: () => void; onHide?: () => void }
export const AnalyticsActivity = createContext<Activity | null>(null)

type Page = ReactElement<Record<string, unknown>>

// App собирает JSX заново при каждом рендере. Как и memo(AnalyticsView), смотрим
// только на входы экрана, чтобы постороннее обновление не запускало таймер.
function samePage(a: Page, b: Page) {
  const keys = Object.keys(a.props)
  return keys.length === Object.keys(b.props).length && keys.every((key) => Object.is(a.props[key], b.props[key]))
}

type SlotProps = { visible: boolean; paused?: boolean; idle: ReturnType<typeof analyticsIdle>; children: Page }

// Первое монтирование уже разрешено лентой. Потом держим предыдущую страницу с её
// прокруткой и фильтрами до простоя или первого пикселя свайпа, что наступит раньше.
export function AnalyticsSlot({ visible, paused, idle, children }: SlotProps) {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0)
  const last = useRef({ page: children, revision })
  const page = visible || (!paused && last.current.revision !== revision) ? children : last.current.page
  const activity = useRef<Activity>({ visible })
  useLayoutEffect(() => {
    const preparing = last.current.revision !== revision && !paused
    const changed = visible !== activity.current.visible
    last.current = { page, revision }
    activity.current.visible = visible
    if (changed && !visible) activity.current.onHide?.()
    else if (preparing || changed) activity.current.onPrepare?.()
  }, [page, revision, paused, visible])
  const pending = !visible && !paused && !samePage(page, children)
  useEffect(() => {
    if (pending) return idle.schedule(() => startTransition(refresh))
  }, [pending, idle])
  return <AnalyticsActivity.Provider value={activity.current}>
    <AnalyticsVisible.Provider value={visible}>{page}</AnalyticsVisible.Provider>
  </AnalyticsActivity.Provider>
}
