import { createContext, useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'

export const AnalyticsVisible = createContext(true)

// В ленте остаётся последняя показанная страница со своей прокруткой, фильтрами и графиками.
// Новые данные получает только при появлении края страницы, сразу за все изменения.
export function AnalyticsSlot({ visible, children }: { visible: boolean; children: ReactNode }) {
  const last = useRef<ReactNode>(null)
  useLayoutEffect(() => { if (visible) last.current = children }, [visible, children])
  return <AnalyticsVisible.Provider value={visible}>{visible ? children : last.current}</AnalyticsVisible.Provider>
}
