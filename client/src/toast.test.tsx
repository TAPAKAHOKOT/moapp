// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Toast, useToast } from './ui'

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('notifications', () => {
  it('keeps one deletion’s «Вернуть» on screen when a late answer about another deletion comes, and shows that answer next', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useToast())
    const first = {}
    const second = {}
    act(() => result.current.notify('Расход удалён', { label: 'Вернуть', run: () => {} }, false, second))
    act(() => result.current.notify('Удаление конфликтует с сервером', undefined, false, first))
    expect(result.current.toast?.text).toBe('Расход удалён')

    act(() => { vi.advanceTimersByTime(5600) })
    expect(result.current.toast?.text).toBe('Удаление конфликтует с сервером')
  })

  it('lets a deletion’s own answer and anything said in reply to a tap replace its «Вернуть» at once', () => {
    const { result } = renderHook(() => useToast())
    const owner = {}
    act(() => result.current.notify('Расход удалён', { label: 'Вернуть', run: () => {} }, false, owner))
    act(() => result.current.notify('Удаление конфликтует с сервером', undefined, false, owner))
    expect(result.current.toast?.text).toBe('Удаление конфликтует с сервером')

    act(() => result.current.notify('Расход удалён', { label: 'Вернуть', run: () => {} }, false, owner))
    act(() => result.current.notify('Сначала введите сумму'))
    expect(result.current.toast?.text).toBe('Сначала введите сумму')
  })

  it('puts a notification at the bottom when the sheet closed by the same tap is already gone', () => {
    function Screen() {
      const [sheet, setSheet] = useState(true)
      const { toast, notify, dismiss } = useToast()
      return <>
        {sheet && <div role="dialog" aria-modal="true"><button type="button" onClick={() => { setSheet(false); notify('Расход удалён', { label: 'Вернуть', run: () => {} }) }}>Удалить</button></div>}
        {toast && <Toast toast={toast} onDismiss={dismiss}/>}
      </>
    }
    render(<Screen/>)
    act(() => screen.getByRole('button', { name: 'Удалить' }).click())
    expect(screen.getByText('Расход удалён').closest('.toast')?.classList.contains('toast-top')).toBe(false)
  })

  it('puts a notification at the top while a sheet stays open over the screen', () => {
    function Screen() {
      const { toast, notify, dismiss } = useToast()
      return <>
        <div role="dialog" aria-modal="true"><button type="button" onClick={() => notify('Сохранено')}>Сохранить</button></div>
        {toast && <Toast toast={toast} onDismiss={dismiss}/>}
      </>
    }
    render(<Screen/>)
    act(() => screen.getByRole('button', { name: 'Сохранить' }).click())
    expect(screen.getByText('Сохранено').closest('.toast')?.classList.contains('toast-top')).toBe(true)
  })
})
