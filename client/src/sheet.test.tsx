// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CurrencySheet, TextSheet, SHEET_EXIT_MS, SHEET_LEAVE_MS, SHEET_MOTION_MS, SHEET_SLOP, useDialog } from './ui'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations')
  document.querySelectorAll('style[data-test], .sheet-backdrop').forEach((node) => node.remove())
})

function Sheet({ onClose, dismissible = true, nested = false }: { onClose: () => void; dismissible?: boolean; nested?: boolean }) {
  const dialogRef = useDialog(onClose, dismissible)
  return <div className="sheet-backdrop" onMouseDown={onClose}>
    <section ref={dialogRef} className="bottom-sheet" role="dialog" aria-modal="true" aria-label="Период" onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <button type="button">Неделя</button>
      {/* Шит выбора внутри шита — как «Регион аккаунта» в форме Bybit — и диалог без своей подложки. */}
      {nested && <>
        <div className="sheet-backdrop inner"><section className="bottom-sheet inner" role="dialog" aria-modal="true" aria-label="Регион"><button type="button">Европа</button></section></div>
        <div className="inner-confirm" role="alertdialog" aria-modal="true" aria-label="Удалить?"><button type="button">Удалить</button></div>
      </>}
    </section>
  </div>
}

// Шит, который закрывается по-настоящему: onClose убирает его из дерева.
function ClosingSheet({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(true)
  return open ? <Sheet onClose={() => { onClose(); setOpen(false) }}/> : null
}

// Раскладки в jsdom нет: шит высотой 300 px стоит в 8 px над нижним краем окна, сдвиг translateY опускает его.
const HEIGHT = 300
const offsetOf = (node: HTMLElement) => Number(node.style.transform.match(/translateY\(([-\d.]+)px\)/)?.[1] ?? 0)
const alphaOf = (node: HTMLElement) => Number(node.style.backgroundColor.match(/[\d.]+/g)?.[3] ?? NaN)
const rgbOf = (node: HTMLElement) => node.style.backgroundColor.match(/[\d.]+/g)?.slice(0, 3).map(Number)
// Цвет затемнения из CSS темы: тема на телефоне меняется и при открытом шите.
const shade = (color: string) => { document.querySelector('style[data-test]')!.textContent = `.sheet-backdrop { background-color: ${color}; }` }
function onPhone() {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('bottom-sheet') ? HEIGHT : 0 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.classList.contains('bottom-sheet') ? window.innerHeight - HEIGHT - 8 + offsetOf(this) : 0
    return { x: 0, y: top, top, left: 0, right: 0, bottom: top, width: 0, height: this.classList.contains('bottom-sheet') ? HEIGHT : 0, toJSON: () => ({}) } as DOMRect
  })
  const style = document.createElement('style')
  style.dataset.test = ''
  document.head.append(style)
  shade('rgba(34, 37, 31, 0.32)')
  vi.useFakeTimers()
}
const frames = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })
type Point = { identifier: number; clientX: number; clientY: number }
// Касание с пальцами на экране (`down`) и теми, что изменились (`changed`).
const fingers = (node: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', down: Point[], changed: Point[]) => {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, { touches: { value: down }, changedTouches: { value: changed } })
  act(() => { node.dispatchEvent(event) })
  return event
}
const touch = (node: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', y: number, x = 100) => {
  const point = { identifier: 1, clientX: x, clientY: y }
  return fingers(node, type, type === 'touchend' || type === 'touchcancel' ? [] : [point], [point])
}
// Палец ведёт шит вниз по точкам [мс после прошлой точки, y]; первая точка — касание.
const pull = (node: Element, [start, ...moves]: [number, number][], end?: 'touchend' | 'touchcancel') => {
  touch(node, 'touchstart', start![1])
  let y = start![1]
  for (const [wait, to] of moves) { frames(wait); y = to; touch(node, 'touchmove', to) }
  if (end) touch(node, end, y)
}
const sheet = () => document.querySelector<HTMLElement>('.bottom-sheet:not([inert] *)')!

describe('шторки над клавиатурой', () => {
  it('учитывает сдвиг окна и прокручивает только середину к активному полю', () => {
    vi.useFakeTimers()
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight - 300, offsetTop: 40 })
    vi.stubGlobal('visualViewport', viewport)
    const view = render(<TextSheet title="Название" value="" onSave={vi.fn()} onClose={vi.fn()}/>)
    const backdrop = sheet().parentElement!
    expect(backdrop.style.getPropertyValue('--sheet-top')).toBe('40px')
    expect(backdrop.style.getPropertyValue('--sheet-bottom')).toBe('260px')
    const middle = sheet().querySelector<HTMLElement>('.sheet-body')!
    const field = sheet().querySelector('input')!
    expect(middle.contains(sheet().querySelector('.primary'))).toBe(false)
    expect(middle.contains(sheet().querySelector('.sheet-title'))).toBe(false)
    vi.spyOn(middle, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 120))
    const box = vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 240, 300, 44))
    field.focus()
    frames(20)
    expect(middle.scrollTop).toBe(70)
    expect(sheet().scrollTop).toBe(0)
    box.mockReturnValue(new DOMRect(0, 80, 300, 44))
    viewport.offsetTop = 70
    viewport.dispatchEvent(new Event('scroll'))
    frames(20)
    expect(middle.scrollTop).toBe(44)
    expect(backdrop.style.getPropertyValue('--sheet-bottom')).toBe('230px')
    view.unmount()
    const after = vi.spyOn(backdrop, 'toggleAttribute')
    viewport.dispatchEvent(new Event('resize'))
    frames(20)
    expect(after).not.toHaveBeenCalled()
  })

  it('подстраивает поиск валюты при появлении и уходе клавиатуры', () => {
    vi.useFakeTimers()
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight - 48, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    render(<CurrencySheet currencies={[]} selected="RSD" onClose={vi.fn()} onSelect={vi.fn()}/>)
    const backdrop = sheet().parentElement!
    expect(backdrop.hasAttribute('data-keyboard')).toBe(false)
    const field = sheet().querySelector('input')!
    field.focus()
    viewport.height = window.innerHeight - 325
    viewport.dispatchEvent(new Event('resize'))
    frames(20)
    expect(backdrop.style.getPropertyValue('--sheet-bottom')).toBe('325px')
    expect(document.activeElement).toBe(field)
    viewport.height = window.innerHeight
    viewport.dispatchEvent(new Event('resize'))
    frames(20)
    expect(backdrop.hasAttribute('data-keyboard')).toBe(false)
  })
})

describe('sheets on a phone', () => {
  it('slide in from below the bottom edge while the shade comes up, and stand with no styles of their own', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    const backdrop = sheet().parentElement!
    expect(backdrop.hasAttribute('data-glide')).toBe(true)
    expect(offsetOf(sheet())).toBe(HEIGHT + 8)
    expect(alphaOf(backdrop)).toBe(0)

    frames(SHEET_MOTION_MS / 2)
    expect(offsetOf(sheet())).toBeGreaterThan(0)
    expect(offsetOf(sheet())).toBeLessThan(HEIGHT + 8)
    expect(alphaOf(backdrop)).toBeGreaterThan(0)
    expect(alphaOf(backdrop)).toBeLessThan(0.32)
    frames(SHEET_MOTION_MS)
    expect([sheet().style.transform, backdrop.style.backgroundColor]).toEqual(['', ''])
  })


  it('stop under a finger that lands while they slide in, and slide on when it lifts', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS / 2)
    const node = sheet()
    const button = node.querySelector('button')!
    const caught = offsetOf(node)
    expect(caught).toBeGreaterThan(0)

    touch(button, 'touchstart', 500)
    frames(SHEET_MOTION_MS)
    // Тап попадает туда, куда целились: под пальцем ничего не подъезжает.
    expect(offsetOf(node)).toBe(caught)
    touch(button, 'touchend', 500)
    frames(SHEET_MOTION_MS / 2)
    expect(offsetOf(node)).toBeGreaterThan(0)
    expect(offsetOf(node)).toBeLessThan(caught)
    frames(SHEET_MOTION_MS)
    expect([node.style.transform, node.parentElement!.style.backgroundColor]).toEqual(['', ''])
  })

  it('stay put under a finger that wobbles on a tap, and leave that touch to the browser', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    const button = node.querySelector('button')!

    touch(button, 'touchstart', 500)
    expect(touch(button, 'touchmove', 500 + SHEET_SLOP - 1, 103).defaultPrevented).toBe(false)
    expect(node.style.transform).toBe('')
    touch(button, 'touchend', 500 + SHEET_SLOP - 1, 103)
    frames(SHEET_MOTION_MS)
    expect([node.style.transform, node.parentElement!.style.backgroundColor]).toEqual(['', ''])
    expect(close).not.toHaveBeenCalled()
  })

  it('follow a finger down, close when let go past a third, and slide away from where the finger left them', async () => {
    onPhone()
    const close = vi.fn()
    render(<ClosingSheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)

    const node = sheet()
    pull(node, [[0, 500], [16, 510], [16, 560]])
    // Шит берёт палец, когда тот прошёл SHEET_SLOP, и идёт за ним оттуда: на эти пиксели он не прыгает.
    expect(offsetOf(node)).toBe(50)
    expect(alphaOf(node.parentElement!)).toBeLessThan(0.32)
    frames(300)
    touch(node, 'touchmove', 615)
    frames(300)
    touch(node, 'touchend', 615)
    expect(close).toHaveBeenCalledTimes(1)

    await act(async () => {})
    const ghost = document.querySelector<HTMLElement>('.sheet-backdrop[aria-hidden="true"]')!
    const leaving = ghost.querySelector<HTMLElement>('.bottom-sheet')!
    expect([ghost.hasAttribute('inert'), ghost.style.pointerEvents, leaving.hasAttribute('aria-modal')]).toEqual([true, 'none', false])
    expect(offsetOf(leaving)).toBe(105)
    frames(SHEET_LEAVE_MS / 3)
    expect(offsetOf(leaving)).toBeGreaterThan(105)
    expect(alphaOf(ghost)).toBeLessThan(0.32 * (1 - 105 / (HEIGHT + 8)))
    frames(SHEET_LEAVE_MS)
    expect(ghost.isConnected).toBe(false)
  })

  it('close on a quick throw down even when pulled only a little', () => {
    onPhone()
    const close = vi.fn()
    render(<ClosingSheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    pull(sheet(), [[0, 500], [16, 504], [16, 540], [16, 580]], 'touchend')
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('stay open after a quick flick of a few pixels, or a quick pull the finger held before lifting', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()

    pull(node, [[0, 500], [16, 510], [16, 522]], 'touchend')
    frames(SHEET_MOTION_MS * 2)
    expect(node.style.transform).toBe('')
    pull(node, [[0, 500], [16, 510], [16, 560]])
    frames(200)
    touch(node, 'touchend', 560)
    expect(close).not.toHaveBeenCalled()
    frames(SHEET_MOTION_MS * 2)
    expect(node.style.transform).toBe('')
  })

  it('go back in place when let go above a third without a throw', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)

    const node = sheet()
    pull(node, [[0, 500], [16, 510], [16, 566], [300, 567]], 'touchend')
    expect(close).not.toHaveBeenCalled()
    expect(offsetOf(node)).toBe(57)
    frames(SHEET_MOTION_MS / 2)
    expect(offsetOf(node)).toBeGreaterThan(0)
    expect(offsetOf(node)).toBeLessThan(57)
    frames(SHEET_MOTION_MS)
    expect([node.style.transform, node.parentElement!.style.backgroundColor]).toEqual(['', ''])
  })

  it('count a pull from where the finger caught them on the way in', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(48)
    const node = sheet()
    const caught = offsetOf(node)
    // Шит ещё почти весь внизу: стоит он ниже трети высоты, но палец протянул его всего на 30 px.
    expect(caught).toBeGreaterThan(HEIGHT / 3)
    pull(node, [[0, 500], [16, 510], [300, 540]], 'touchend')
    expect(close).not.toHaveBeenCalled()
    frames(SHEET_MOTION_MS * 2)
    expect(node.style.transform).toBe('')
  })

  it('still take a pull that begins with a small wobble up', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    touch(node, 'touchstart', 500)
    expect(touch(node, 'touchmove', 497).defaultPrevented).toBe(false)
    expect(touch(node, 'touchmove', 520).defaultPrevented).toBe(true)
    touch(node, 'touchmove', 560)
    expect(offsetOf(node)).toBe(40)
  })

  it('leave a touch to scrolling when it starts upward, sideways or over a list scrolled down', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()

    touch(node, 'touchstart', 500)
    expect(touch(node, 'touchmove', 490).defaultPrevented).toBe(false)
    expect(touch(node, 'touchmove', 560).defaultPrevented).toBe(false)
    touch(node, 'touchend', 560)
    touch(node, 'touchstart', 500, 100)
    expect(touch(node, 'touchmove', 510, 140).defaultPrevented).toBe(false)
    touch(node, 'touchend', 510, 140)
    Object.defineProperty(node, 'scrollTop', { configurable: true, value: 40 })
    touch(node.querySelector('button')!, 'touchstart', 500)
    expect(touch(node.querySelector('button')!, 'touchmove', 520).defaultPrevented).toBe(false)
    expect(node.style.transform).toBe('')
  })

  // iPhone решает, прокручивать ли список, по первому движению пальца: запрет на дрожь вниз отнял бы прокрутку у всего жеста.
  it('leave a touch that drifts down a little and then goes up to the list under the finger', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    const button = node.querySelector('button')!
    touch(button, 'touchstart', 500)
    expect(touch(button, 'touchmove', 505).defaultPrevented).toBe(false)
    expect(touch(button, 'touchmove', 503).defaultPrevented).toBe(false)
    expect(touch(button, 'touchmove', 440).defaultPrevented).toBe(false)
    expect(touch(button, 'touchmove', 380).defaultPrevented).toBe(false)
    touch(button, 'touchend', 380)
    expect(node.style.transform).toBe('')
  })

  it('slide on when the last finger lifts off the shade, where the sheet does not hear it', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS / 2)
    const node = sheet()
    const button = node.querySelector('button')!
    const resting = { identifier: 2, clientX: 20, clientY: 120 }
    const tapping = { identifier: 1, clientX: 100, clientY: 500 }
    fingers(node.parentElement!, 'touchstart', [resting], [resting])
    fingers(button, 'touchstart', [resting, tapping], [tapping])
    const caught = offsetOf(node)
    expect(caught).toBeGreaterThan(0)
    fingers(button, 'touchend', [resting], [tapping])
    frames(SHEET_MOTION_MS)
    // На экране ещё палец: шит ждёт.
    expect(offsetOf(node)).toBe(caught)
    fingers(node.parentElement!, 'touchend', [], [resting])
    frames(SHEET_MOTION_MS * 2)
    expect([node.style.transform, node.parentElement!.style.backgroundColor]).toEqual(['', ''])
  })

  it('finish a pull whose node under the finger was replaced, and take the next pull', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    const button = node.querySelector('button')!
    pull(button, [[0, 500], [16, 510], [16, 540]])
    expect(offsetOf(node)).toBe(30)
    // Узел под пальцем сменился (так React меняет содержимое): события касания идут на снятый узел и до шита не всплывают.
    button.replaceWith(button.cloneNode(true))
    frames(300)
    touch(button, 'touchend', 540)
    expect(close).not.toHaveBeenCalled()
    frames(SHEET_MOTION_MS * 2)
    expect(node.style.transform).toBe('')

    pull(node.querySelector('button')!, [[0, 500], [16, 510], [16, 540]])
    expect(offsetOf(node)).toBe(30)
  })

  it('judge a throw by each move once, also after a tap on the sheet itself', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    const button = node.querySelector('button')!
    // Медленно, потом быстрее: за последние 100 мс палец шёл не быстрее броска, и шит возвращается на место.
    const path: [number, number][] = [[0, 500], [16, 509], [16, 510], [16, 511], [16, 512], [16, 524], [16, 536], [16, 548]]
    pull(button, path, 'touchend')
    frames(SHEET_MOTION_MS * 2)
    expect(close).not.toHaveBeenCalled()
    expect(node.style.transform).toBe('')
    // Тап по самому шиту (мимо кнопок) — и тот же путь пальца по кнопке. Ход, всплывший через шит, — тот же ход, а не второй.
    touch(node, 'touchstart', 600)
    touch(node, 'touchend', 600)
    pull(button, path, 'touchend')
    frames(SHEET_MOTION_MS * 2)
    expect(close).not.toHaveBeenCalled()
    expect(node.style.transform).toBe('')
  })

  it('tell the browser from the start that a move inside them may be held back', () => {
    // Иначе первый ход касания, на узел которого слушатель поставили только в touchstart, браузер может счесть
    // неотменяемым: быстрый бросок вниз повёл бы вместе с шитом и прокрутку под пальцем.
    onPhone()
    const added = vi.spyOn(HTMLElement.prototype, 'addEventListener')
    render(<Sheet onClose={vi.fn()}/>)
    const held = added.mock.calls.filter(([type, , options], index) => type === 'touchmove' && added.mock.contexts[index] === sheet() && typeof options === 'object' && options.passive === false)
    expect(held).toHaveLength(1)
  })

  it('keep following the first finger when a second one lands, and leave a two-finger touch alone', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    const first = (y: number) => ({ identifier: 1, clientX: 100, clientY: y })
    const second = { identifier: 2, clientX: 200, clientY: 300 }

    pull(node, [[0, 500], [16, 510], [16, 540]])
    fingers(node, 'touchstart', [first(540), second], [second])
    fingers(node, 'touchmove', [first(560), second], [first(560)])
    expect(offsetOf(node)).toBe(50)
    fingers(node, 'touchend', [first(560)], [second])
    expect(offsetOf(node)).toBe(50)
    frames(300)
    fingers(node, 'touchend', [], [first(560)])
    expect(close).not.toHaveBeenCalled()
    frames(SHEET_MOTION_MS * 2)
    expect(node.style.transform).toBe('')

    // Второй палец лёг раньше, чем шит взял касание: это щипок или жест страницы, не протяжка.
    fingers(node, 'touchstart', [first(500)], [first(500)])
    fingers(node, 'touchstart', [first(500), second], [second])
    expect(fingers(node, 'touchmove', [first(560), second], [first(560)]).defaultPrevented).toBe(false)
    expect(node.style.transform).toBe('')
  })

  it('leave touches in a sheet opened inside them to that sheet', () => {
    onPhone()
    render(<Sheet onClose={vi.fn()} nested/>)
    frames(SHEET_MOTION_MS * 2)
    const inner = document.querySelector<HTMLElement>('.bottom-sheet.inner')!
    for (const target of [inner.querySelector('button')!, inner.parentElement!, document.querySelector('.inner-confirm button')!]) {
      touch(target, 'touchstart', 500)
      expect(touch(target, 'touchmove', 504).defaultPrevented).toBe(false)
      expect(touch(target, 'touchmove', 560).defaultPrevented).toBe(false)
      touch(target, 'touchend', 560)
    }
    expect(sheet().style.transform).toBe('')
  })

  it('take the shade of the theme that is on now, both while pulled and when leaving', async () => {
    onPhone()
    render(<ClosingSheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    const node = sheet()
    // Тему сменили при открытом шите — во «Внешнем виде» так и делают.
    shade('rgba(0, 0, 0, 0.5)')
    pull(node, [[0, 500], [16, 510], [300, 560]])
    expect(rgbOf(node.parentElement!)).toEqual([0, 0, 0])
    expect(alphaOf(node.parentElement!)).toBeCloseTo(0.5 * (1 - 50 / (HEIGHT + 8)))
    touch(node, 'touchend', 560)
    frames(SHEET_MOTION_MS * 2)

    shade('rgba(10, 20, 30, 0.6)')
    fireEvent.mouseDown(node.parentElement!)
    await act(async () => {})
    const ghost = document.querySelector<HTMLElement>('.sheet-backdrop[aria-hidden="true"]')!
    frames(SHEET_LEAVE_MS / 2)
    expect(rgbOf(ghost)).toEqual([10, 20, 30])
    expect(alphaOf(ghost)).toBeGreaterThan(0)
    expect(alphaOf(ghost)).toBeLessThan(0.6)
  })

  it('leave with their lists scrolled where they were', async () => {
    onPhone()
    render(<ClosingSheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    sheet().scrollTop = 40
    fireEvent.mouseDown(sheet().parentElement!)
    await act(async () => {})
    expect(document.querySelector<HTMLElement>('.sheet-backdrop[aria-hidden="true"] .bottom-sheet')!.scrollTop).toBe(40)
  })

  it('do not move while they cannot be closed', () => {
    onPhone()
    const close = vi.fn()
    render(<Sheet onClose={close} dismissible={false}/>)
    frames(SHEET_MOTION_MS * 2)
    pull(sheet(), [[0, 500], [16, 520], [16, 700]], 'touchend')
    expect(sheet().style.transform).toBe('')
    expect(close).not.toHaveBeenCalled()
  })

  it('stay a centred window on a wide screen, with its own CSS animations', () => {
    onPhone()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('min-width: 700px'), media: query, addEventListener() {}, removeEventListener() {} }))
    const close = vi.fn()
    render(<Sheet onClose={close}/>)
    expect(sheet().parentElement!.hasAttribute('data-glide')).toBe(false)
    expect(sheet().style.transform).toBe('')
    pull(sheet(), [[0, 500], [16, 520], [16, 700]], 'touchend')
    expect(close).not.toHaveBeenCalled()
  })

  it('leave as a window, with its CSS animation, when the phone was turned while they were open', async () => {
    onPhone()
    // В jsdom нет Web Animations API, а без него окно исчезает сразу — уходу нечего было бы показать.
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value: () => [] })
    render(<ClosingSheet onClose={vi.fn()}/>)
    frames(SHEET_MOTION_MS * 2)
    const backdrop = sheet().parentElement!
    expect(backdrop.hasAttribute('data-glide')).toBe(true)

    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('min-width: 700px'), media: query, addEventListener() {}, removeEventListener() {} }))
    fireEvent.mouseDown(backdrop)
    await act(async () => {})
    const ghost = document.querySelector<HTMLElement>('.sheet-backdrop[aria-hidden="true"]')!
    expect([ghost.classList.contains('closing'), ghost.hasAttribute('inert'), ghost.querySelector<HTMLElement>('.bottom-sheet')!.style.transform]).toEqual([true, true, ''])
    frames(SHEET_EXIT_MS)
    expect(ghost.isConnected).toBe(false)
  })

  it('slide away downward when opened as a window and pulled closed after the phone was turned', async () => {
    onPhone()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('min-width: 700px'), media: query, addEventListener() {}, removeEventListener() {} }))
    render(<ClosingSheet onClose={vi.fn()}/>)
    const backdrop = sheet().parentElement!
    expect(backdrop.hasAttribute('data-glide')).toBe(false)

    vi.unstubAllGlobals()
    const node = sheet()
    pull(node, [[0, 500], [16, 510], [16, 560]])
    expect(backdrop.hasAttribute('data-glide')).toBe(true)
    frames(300)
    touch(node, 'touchmove', 615)
    frames(300)
    touch(node, 'touchend', 615)
    await act(async () => {})
    const ghost = document.querySelector<HTMLElement>('.sheet-backdrop[aria-hidden="true"]')!
    const leaving = ghost.querySelector<HTMLElement>('.bottom-sheet')!
    // Не CSS-анимация окна — она увела бы шит вверх, к своему концу, — а покадровый уход вниз оттуда, где его отпустили.
    expect([ghost.classList.contains('closing'), ghost.hasAttribute('data-glide'), offsetOf(leaving)]).toEqual([false, true, 105])
    frames(SHEET_LEAVE_MS / 3)
    expect(offsetOf(leaving)).toBeGreaterThan(105)
    frames(SHEET_LEAVE_MS)
    expect(ghost.isConnected).toBe(false)
  })

  it('appear and go at once when motion is reduced, though they still follow the finger', async () => {
    onPhone()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'), media: query, addEventListener() {}, removeEventListener() {} }))
    const close = vi.fn()
    render(<ClosingSheet onClose={close}/>)
    expect(sheet().parentElement!.hasAttribute('data-glide')).toBe(false)
    expect(sheet().style.transform).toBe('')

    const node = sheet()
    pull(node, [[0, 500], [16, 510], [300, 560]])
    expect(offsetOf(node)).toBe(50)
    touch(node, 'touchend', 560)
    frames(16)
    expect(close).not.toHaveBeenCalled()
    expect(node.style.transform).toBe('')
    pull(node, [[0, 500], [16, 510], [300, 700], [300, 701]], 'touchend')
    expect(close).toHaveBeenCalledTimes(1)
    await act(async () => {})
    expect(document.querySelector('.sheet-backdrop')).toBeNull()
  })
})
