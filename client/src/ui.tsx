import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { isServerReachable, probeServer, subscribeServerReachability } from './workspace-api'
import type { Category, Currency, RecordKind } from './types'

export type Theme = 'light' | 'dark'

type KindSwitchProps =
  | { history: true; value: RecordKind | 'all'; onChange: (kind: RecordKind | 'all') => void }
  | { history?: false; categories?: boolean; value: RecordKind; onChange?: (kind: RecordKind) => void }

export function KindSwitch(props: KindSwitchProps) {
  const { value, history, onChange } = props
  const categories = !history && props.categories
  const kinds: (RecordKind | 'all')[] = history ? ['expense', 'income', 'all'] : ['expense', 'income']
  const labels = history || categories ? { expense: 'Расходы', income: 'Доходы', all: 'Все' } : { expense: 'Расход', income: 'Доход', all: '' }
  const choose = (kind: RecordKind | 'all') => {
    tap(4)
    if (history) props.onChange(kind)
    else if (kind !== 'all') props.onChange?.(kind)
  }
  // Как у обычной группы переключателей: в неё попадают одной табуляцией, а вид меняют стрелками.
  const arrows = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (!step || !onChange) return
    event.preventDefault()
    const next = kinds[(kinds.indexOf(value) + step + kinds.length) % kinds.length]!
    choose(next)
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-kind="${next}"]`)?.focus()
  }
  return <div className="eyebrow kind-switch" role="radiogroup" aria-label={categories ? 'Вид категорий' : history ? 'Что показывать' : 'Что записываем'}>
    {kinds.map((kind, index) => <Fragment key={kind}>
      {index > 0 && <span aria-hidden="true">·</span>}
      <button type="button" role="radio" data-kind={kind} aria-checked={value === kind} tabIndex={onChange ? value === kind ? 0 : -1 : -1} className={value === kind ? 'selected' : undefined} onKeyDown={arrows} onClick={() => { if (value !== kind && onChange) choose(kind) }}>
        <span>{labels[kind]}</span>
      </button>
    </Fragment>)}
  </div>
}

export const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'

export type BackgroundLock = { count: number; inert: boolean; ariaHidden: string | null }

export const backgroundLocks = new Map<HTMLElement, BackgroundLock>()

export function lockDialogBackground(node: HTMLElement) {
  const existing = backgroundLocks.get(node)
  if (existing) { existing.count += 1; return }
  backgroundLocks.set(node, { count: 1, inert: node.hasAttribute('inert'), ariaHidden: node.getAttribute('aria-hidden') })
  node.setAttribute('inert', '')
  node.setAttribute('aria-hidden', 'true')
}

export function unlockDialogBackground(node: HTMLElement) {
  const lock = backgroundLocks.get(node)
  if (!lock) return
  lock.count -= 1
  if (lock.count > 0) return
  backgroundLocks.delete(node)
  // Пока шторка была открыта, React мог сам поменять эти атрибуты: выбор в шторке «Мои экраны» тем же рендером
  // переключает вкладку и снимает inert со своей страницы. Прежнее значение возвращается, только если там всё ещё то,
  // что поставила шторка, — иначе страница осталась бы ненажимаемой.
  if (node.hasAttribute('inert') && !lock.inert) node.removeAttribute('inert')
  if (node.getAttribute('aria-hidden') === 'true' && lock.ariaHidden !== 'true') {
    if (lock.ariaHidden === null) node.removeAttribute('aria-hidden')
    else node.setAttribute('aria-hidden', lock.ariaHidden)
  }
}

// Кольцо фокуса нужно при работе с клавиатуры. После закрытия шторки фокус возвращается на кнопку программно,
// и при управлении пальцем или мышью это кольцо только мешает, поэтому запоминаем последний способ ввода.
export function useInputModality() {
  useEffect(() => {
    const root = document.documentElement
    const pointer = () => { root.dataset.input = 'pointer' }
    const keyboard = (event: KeyboardEvent) => { if (event.key === 'Tab' || event.key.startsWith('Arrow') || event.key === 'Enter' || event.key === ' ') root.dataset.input = 'keyboard' }
    window.addEventListener('pointerdown', pointer, true)
    window.addEventListener('keydown', keyboard, true)
    return () => { window.removeEventListener('pointerdown', pointer, true); window.removeEventListener('keydown', keyboard, true) }
  }, [])
}

export function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

// «Онлайн» — это и флаг браузера, и факт, что сервер отвечает: iOS нередко считает сеть доступной, когда запросы падают.
export function useOnlineStatus() {
  const [online, setOnline] = useState(() => navigator.onLine)
  const [reachable, setReachable] = useState(() => isServerReachable())
  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine)
      if (navigator.onLine && !isServerReachable()) void probeServer()
    }
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    const unsubscribe = subscribeServerReachability(setReachable)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
      unsubscribe()
    }
  }, [])
  // Пока сервер не отвечает, связь проверяется сама: событие online на iPhone приходит не всегда.
  useEffect(() => {
    if (reachable || !online) return
    const timer = setInterval(() => void probeServer(), 20_000)
    return () => clearInterval(timer)
  }, [reachable, online])
  return online && reachable
}

/** На широком экране шит — окно по центру и уходит CSS-анимацией за столько миллисекунд. */
export const SHEET_EXIT_MS = 180
/** На телефоне шит выезжает от нижнего края и возвращается на место за столько миллисекунд. */
export const SHEET_MOTION_MS = 260
/** Уезжает вниз шит быстрее, чем приходит: за столько миллисекунд — весь путь, с середины — его остаток. */
export const SHEET_LEAVE_MS = 220
// Протяжка вниз дальше этой доли высоты закрывает шит, бросок — быстрее этой скорости (px/мс); иначе он возвращается.
const SHEET_CLOSE_SHARE = 1 / 3
const SHEET_FLING = 0.5
/** Палец, сдвинувшийся меньше чем на столько пикселей, ещё тапает: чьё это касание, шит решает только дальше. */
export const SHEET_SLOP = 8
// Бросок закрывает шит, только если палец протянул его хотя бы на столько: дрожь пальца на тапе — не бросок.
const SHEET_FLING_DISTANCE = 20

// Лист снизу — только на телефоне: с 700px шит — окно по центру (workspace-layout.css) со своими CSS-анимациями.
const sheetIsDialog = () => window.matchMedia?.('(min-width: 700px)').matches ?? false

// Клон для ухода не помнит прокрутку списков — cloneNode её не копирует. Она переносится по порядку узлов.
type ScrollPositions = [index: number, top: number, left: number][]
function scrollPositions(root: HTMLElement): ScrollPositions {
  const positions: ScrollPositions = []
  root.querySelectorAll('*').forEach((node, index) => { if (node.scrollTop || node.scrollLeft) positions.push([index, node.scrollTop, node.scrollLeft]) })
  return positions
}
function restoreScroll(root: HTMLElement, positions: ScrollPositions) {
  if (!positions.length) return
  const nodes = root.querySelectorAll('*')
  for (const [index, top, left] of positions) {
    const node = nodes[index]
    if (node) { node.scrollTop = top; node.scrollLeft = left }
  }
}

type SheetTint = { r: number; g: number; b: number; a: number }
type SheetMotion = { node: HTMLElement | null; frame: number; offset: number; tint: SheetTint | null }

// Затемнение под шитом — цвет подложки из CSS. Пока шит едет или тянется, прозрачность затемнения ведёт код, в покое — снова CSS.
function readSheetTint(backdrop: HTMLElement): SheetTint | null {
  const parts = getComputedStyle(backdrop).backgroundColor.match(/[\d.]+/g)?.map(Number)
  if (!parts || parts.length < 3) return null
  const [r = 0, g = 0, b = 0, a = 1] = parts
  return a > 0 ? { r, g, b, a } : null
}

// Сколько шиту, опущенному на `offset`, ехать вниз от своего места, чтобы целиком уйти за нижний край.
function sheetDistance(sheet: HTMLElement, offset: number) {
  return Math.max(sheet.offsetHeight, window.innerHeight - (sheet.getBoundingClientRect().top - offset))
}

// Шит на `offset` ниже своего места, затемнение — по пройденной доле пути. На месте стилей нет: ни сдвига, ни цвета.
function placeSheet(sheet: HTMLElement, backdrop: HTMLElement, tint: SheetTint | null, offset: number, distance: number) {
  sheet.style.transform = offset > 0 ? `translateY(${offset}px)` : ''
  if (tint) backdrop.style.backgroundColor = offset > 0 ? `rgba(${tint.r}, ${tint.g}, ${tint.b}, ${tint.a * Math.max(0, 1 - offset / distance)})` : ''
}

// Покадрово, по кривой ленты карточек «Расхода» (trackEasing). CSS-переходов нет: на iPhone ускоренный переход моргает слоем.
function glideSheet(motion: SheetMotion, sheet: HTMLElement, backdrop: HTMLElement, from: number, to: number, distance: number, duration: number, done?: () => void) {
  cancelAnimationFrame(motion.frame)
  motion.offset = from
  placeSheet(sheet, backdrop, motion.tint, from, distance)
  let started = 0
  const step = (time: number) => {
    started ||= time
    const progress = duration > 0 ? Math.min(1, (time - started) / duration) : 1
    motion.offset = from + (to - from) * trackEasing(progress)
    placeSheet(sheet, backdrop, motion.tint, motion.offset, distance)
    if (progress < 1) { motion.frame = requestAnimationFrame(step); return }
    motion.frame = 0
    done?.()
  }
  motion.frame = requestAnimationFrame(step)
}

// Скорость пальца по последним 100 мс протяжки, px/мс: вниз — больше нуля.
function fingerSpeed(samples: { y: number; time: number }[]) {
  const last = samples.at(-1)
  const first = last && samples.find((sample) => sample.time >= last.time - 100)
  return last && first && last.time > first.time ? (last.y - first.y) / (last.time - first.time) : 0
}

// На iPhone клавиатура сокращает visualViewport и может сдвинуть его
// относительно окна. Учитываем обе границы один раз, на подложке шторки.
function useSheetViewport(ref: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const sheet = ref.current
    const backdrop = sheet?.parentElement
    if (!sheet || !backdrop?.classList.contains('sheet-backdrop')) return
    const viewport = window.visualViewport
    let frame = 0
    const fit = () => {
      frame = 0
      // Небольшие изменения при показе адресной строки оставляем браузеру.
      const cut = viewport ? window.innerHeight - viewport.height : 0
      const keyboard = cut > 80
      backdrop.toggleAttribute('data-keyboard', keyboard)
      if (keyboard && viewport) {
        const top = Math.max(0, Math.min(viewport.offsetTop, cut))
        backdrop.style.setProperty('--sheet-top', `${top}px`)
        backdrop.style.setProperty('--sheet-bottom', `${cut - top}px`)
      } else {
        backdrop.style.removeProperty('--sheet-top')
        backdrop.style.removeProperty('--sheet-bottom')
      }
      const field = document.activeElement
      if (!(field instanceof HTMLInputElement) || field.closest('.bottom-sheet') !== sheet) return
      const body = field.closest<HTMLElement>('.sheet-body')
      if (!body) return
      // scrollIntoView мог бы прокрутить ещё и страницу под шторкой.
      const area = body.getBoundingClientRect()
      const box = field.getBoundingClientRect()
      const margin = Math.min(6, Math.max(0, (area.height - box.height) / 2))
      if (box.top < area.top + margin) body.scrollTop += box.top - area.top - margin
      else if (box.bottom > area.bottom - margin) body.scrollTop += box.bottom - area.bottom + margin
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(fit) }
    // Строка может ещё раскрываться, когда её поле получило фокус.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    const watch = () => {
      observer?.disconnect()
      const field = document.activeElement
      if (!(field instanceof HTMLInputElement) || field.closest('.bottom-sheet') !== sheet) return
      for (let parent = field.parentElement; parent && parent !== sheet; parent = parent.parentElement) {
        observer?.observe(parent)
        if (parent.classList.contains('sheet-body')) break
      }
      schedule()
    }
    fit()
    watch()
    const release = () => observer?.disconnect()
    sheet.addEventListener('focusin', watch)
    sheet.addEventListener('focusout', release)
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    return () => {
      sheet.removeEventListener('focusin', watch)
      sheet.removeEventListener('focusout', release)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [ref])
}

export function useDialog(onClose: () => void, dismissible = true, instanceKey: unknown = null) {
  const ref = useRef<HTMLElement>(null)
  useSheetViewport(ref)
  const motion = useRef<SheetMotion>({ node: null, frame: 0, offset: 0, tint: null })
  // Шит на телефоне выезжает от нижнего края, а затемнение под ним набирает цвет; уходит он вниз оттуда, где его застали:
  // с места, посреди выезда или с протяжки. React снимает узел мгновенно, поэтому на время ухода в body остаётся
  // визуальный клон подложки: без обработчиков, скрытый от читалок и не ловящий касания. Такую подложку помечает
  // data-glide — её CSS-анимации на телефоне выключены (floating.css). На широком экране, как и прежде, окно приходит и
  // уходит CSS-анимацией; при «уменьшении движения» шит появляется и исчезает сразу.
  useLayoutEffect(() => {
    const dialog = ref.current
    const backdrop = dialog?.parentElement
    const run = motion.current
    if (dialog && backdrop?.classList.contains('sheet-backdrop') && run.node !== dialog) {
      run.node = dialog
      run.offset = 0
      if (!sheetIsDialog() && !prefersReducedMotion()) {
        backdrop.setAttribute('data-glide', '')
        run.tint = readSheetTint(backdrop)
        // Без раскладки (jsdom) ехать некуда — шит просто стоит.
        if (dialog.offsetHeight > 0) {
          const distance = sheetDistance(dialog, 0)
          glideSheet(run, dialog, backdrop, distance, 0, distance, SHEET_MOTION_MS)
        }
      }
    }
    return () => {
      if (!dialog || !backdrop || !backdrop.classList.contains('sheet-backdrop') || prefersReducedMotion()) return
      // Уходит шит так, как велит экран сейчас: телефон могли повернуть, пока шит был открыт.
      const glides = backdrop.hasAttribute('data-glide') && !sheetIsDialog()
      // Без Web Animations API (например, в jsdom) окно некому анимировать и убирать, поэтому оно просто исчезает.
      if (!glides && typeof backdrop.getAnimations !== 'function') return
      // Прокрутку запоминаем сейчас, пока узлы ещё на месте: к микрозадаче React их уже снимет.
      const scrolled = scrollPositions(backdrop)
      queueMicrotask(() => {
        // Шит на месте — сменился только instanceKey. Убрали один шит, а подложка осталась — уходить нечему.
        if (dialog.isConnected || backdrop.isConnected || dialog.parentElement !== backdrop) return
        const from = run.offset
        cancelAnimationFrame(run.frame)
        run.frame = 0
        const index = Array.prototype.indexOf.call(backdrop.children, dialog)
        const ghost = backdrop.cloneNode(true) as HTMLElement
        ghost.setAttribute('aria-hidden', 'true')
        ghost.setAttribute('inert', '')
        for (const modal of ghost.querySelectorAll('[aria-modal]')) modal.removeAttribute('aria-modal')
        if (!glides) {
          ghost.classList.add('closing')
          document.body.append(ghost)
          restoreScroll(ghost, scrolled)
          setTimeout(() => ghost.remove(), SHEET_EXIT_MS)
          return
        }
        ghost.style.pointerEvents = 'none'
        document.body.append(ghost)
        restoreScroll(ghost, scrolled)
        const sheet = ghost.children[index]
        if (!(sheet instanceof HTMLElement) || sheet.offsetHeight <= 0) { ghost.remove(); return }
        // Затемнение в покое — цвет нынешней темы: её могли сменить при открытом шите (так и делают во «Внешнем виде»).
        // Посреди пути цвет уже ведёт код, и он известен.
        const tint = ghost.style.backgroundColor ? run.tint : readSheetTint(ghost)
        const distance = sheetDistance(sheet, from)
        const duration = Math.max(120, SHEET_LEAVE_MS * (1 - from / distance))
        glideSheet({ node: sheet, frame: 0, offset: from, tint }, sheet, ghost, from, distance, distance, duration, () => ghost.remove())
        // Кадры в фоне стоят: клон не должен пережить свой путь, даже если до конца его никто не довёл.
        setTimeout(() => ghost.remove(), duration + 1000)
      })
    }
  }, [instanceKey])
  const closeRef = useRef(onClose)
  const dismissibleRef = useRef(dismissible)
  closeRef.current = onClose
  dismissibleRef.current = dismissible
  // Шит на телефоне тянется вниз за пальцем, а затемнение светлеет. Отпущенный дальше трети высоты или брошенный вниз, он
  // закрывается, как крестиком, иначе возвращается на место. Пока палец сдвинулся меньше чем на SHEET_SLOP, это ещё тап
  // (по строке, по дню календаря): шит не двигается и касание не трогает. iPhone по первому же движению пальца решает,
  // будет ли прокрутка, и запрет на дрожь пальца вниз оставил бы без прокрутки весь жест вверх за ней. Дальше решает
  // направление: вниз, когда всё, что прокручивается под пальцем, стоит в самом верху, — шит берёт палец и с этого мига
  // не отдаёт его прокрутке; иначе касание остаётся прокрутке или жесту внутри шита. Касания во вложенном шите и на его
  // затемнении — его, второй палец посреди протяжки ничего не меняет. Пока шит закрыть нельзя (идёт сохранение), он не
  // тянется. Ход и конец касания приходят на узел, где лёг палец, даже если React его тем временем заменил: снятому узлу
  // они ещё приходят, но до шита уже не всплывают. Поэтому их слушают на самих этих узлах — каждое событие там, куда оно
  // пришло, а не ещё раз на тронутом прежде узле выше, — а подъём последнего пальца ещё и на всём окне: палец, лежавший
  // на затемнении, поднимают там.
  useEffect(() => {
    const dialog = ref.current
    const backdrop = dialog?.parentElement
    if (!dialog || !backdrop?.classList.contains('sheet-backdrop')) return
    const run = motion.current
    type Drag = { id: number; x: number; y: number; target: Element; claimed: boolean; from: number; distance: number; samples: { y: number; time: number }[] }
    let drag: Drag | null = null
    // Касание остановило выезд или возврат шита: он доедет, когда поднимутся пальцы.
    let paused = false
    // Узлы шита, на которые ложились пальцы: ход и конец касаний приходят туда. Касание ложится только на HTML- или
    // SVG-узел, а у них обоих есть события касаний.
    const followed = new Set<Element & GlobalEventHandlers>()
    const find = (touches: TouchList, id: number) => Array.from(touches).find((touch) => touch.identifier === id)
    const atTop = (target: Element) => {
      for (let node: Element | null = target; node && node !== backdrop; node = node.parentElement) if (node.scrollTop > 0) return false
      return true
    }
    const settle = () => {
      paused = false
      if (run.offset <= 0) return
      glideSheet(run, dialog, backdrop, run.offset, 0, sheetDistance(dialog, run.offset), prefersReducedMotion() ? 0 : SHEET_MOTION_MS)
    }
    const touchStart = (event: TouchEvent) => {
      if (drag?.claimed) return
      drag = null
      const target = event.target
      if (!(target instanceof Element) || target.closest('.sheet-backdrop') !== backdrop || target.closest('[aria-modal="true"]') !== dialog) return
      follow(target as Element & GlobalEventHandlers)
      // Шит, который ещё едет, замирает под пальцем: тап попадает туда, куда целились, а не в то, что подъехало под палец.
      if (run.frame) { cancelAnimationFrame(run.frame); run.frame = 0; paused = true }
      const point = event.touches[0]
      if (event.touches.length !== 1 || !point || !dismissibleRef.current || sheetIsDialog()) return
      drag = { id: point.identifier, x: point.clientX, y: point.clientY, target, claimed: false, from: 0, distance: 0, samples: [] }
    }
    // Событие, всплывшее к узлу, который палец тоже когда-то тронул, уже разобрано там, куда пришло: второй разбор удвоил
    // бы точки скорости, и бросок решался бы по половине пути.
    const passing = (event: TouchEvent) => event.eventPhase !== Event.AT_TARGET
    const touchMove = (event: TouchEvent) => {
      if (passing(event)) return
      const point = drag && find(event.touches, drag.id)
      if (!drag || !point) return
      if (!drag.claimed) {
        const dx = point.clientX - drag.x
        const dy = point.clientY - drag.y
        if (Math.abs(dx) < SHEET_SLOP && Math.abs(dy) < SHEET_SLOP) return
        if (dy <= 0 || Math.abs(dx) > dy || !atTop(drag.target)) { drag = null; return }
        // Затемнение в покое — цвет нынешней темы; посреди пути его уже ведёт код.
        if (!backdrop.style.backgroundColor) run.tint = readSheetTint(backdrop)
        // Шит, открытый окном до поворота телефона, отсюда тоже ведёт код — и уходит вниз он покадрово, а не CSS-анимацией окна.
        if (!prefersReducedMotion()) backdrop.setAttribute('data-glide', '')
        drag.claimed = true
        drag.from = run.offset
        // Шит идёт за пальцем отсюда: путь, пройденный до решения, его не дёргает.
        drag.y = point.clientY
        drag.distance = sheetDistance(dialog, run.offset)
      }
      event.preventDefault()
      run.offset = Math.max(0, drag.from + point.clientY - drag.y)
      placeSheet(dialog, backdrop, run.tint, run.offset, drag.distance)
      drag.samples.push({ y: point.clientY, time: performance.now() })
      if (drag.samples.length > 8) drag.samples.shift()
    }
    const touchEnd = (event: TouchEvent) => {
      if (passing(event)) return
      const current = drag
      const lifted = current ? find(event.changedTouches, current.id) : undefined
      if (current && !lifted) return
      drag = null
      if (!current?.claimed || !lifted) { if (paused && event.touches.length === 0) settle(); return }
      // Палец, замерший перед тем как подняться, шит не бросает: скорость считается и по мигу подъёма.
      current.samples.push({ y: lifted.clientY, time: performance.now() })
      const speed = fingerSpeed(current.samples)
      // Решает путь, на который шит протянул палец, а не то, где шит стоит: его могли взять посреди выезда.
      const pulled = run.offset - current.from
      if (dismissibleRef.current && ((speed > SHEET_FLING && pulled >= SHEET_FLING_DISTANCE) || (pulled > dialog.offsetHeight * SHEET_CLOSE_SHARE && speed > -SHEET_FLING))) {
        paused = false
        closeRef.current()
        // Закрытие могло не состояться (его отменили) — тогда шит возвращается на место.
        requestAnimationFrame(() => { if (dialog.isConnected && !run.frame) settle() })
        return
      }
      settle()
    }
    const touchCancel = (event: TouchEvent) => {
      if (passing(event)) return
      const current = drag
      if (current && !find(event.changedTouches, current.id)) return
      drag = null
      if (current?.claimed || (paused && event.touches.length === 0)) settle()
    }
    const follow = (target: Element & GlobalEventHandlers) => {
      if (followed.has(target)) return
      followed.add(target)
      target.addEventListener('touchmove', touchMove, { passive: false })
      target.addEventListener('touchend', touchEnd, { passive: true })
      target.addEventListener('touchcancel', touchCancel, { passive: true })
    }
    // Последний палец подняли там, где шит его не слышит, — замерший шит доезжает.
    const fingersUp = (event: TouchEvent) => { if (paused && !drag && !event.touches.length) settle() }
    // Пустой непассивный слушатель хода на самом шите: браузер решает, можно ли отменить ход касания, по слушателям
    // прошлого кадра, а узел под пальцем получает свой только в touchstart. Без этого первый же ход быстрого броска
    // вниз мог бы оказаться неотменяемым, и прокрутка под пальцем поехала бы вместе с шитом.
    const holdable = () => {}
    dialog.addEventListener('touchmove', holdable, { passive: false })
    dialog.addEventListener('touchstart', touchStart, { passive: true })
    window.addEventListener('touchend', fingersUp, { capture: true, passive: true })
    window.addEventListener('touchcancel', fingersUp, { capture: true, passive: true })
    return () => {
      dialog.removeEventListener('touchstart', touchStart)
      dialog.removeEventListener('touchmove', holdable)
      window.removeEventListener('touchend', fingersUp, { capture: true })
      window.removeEventListener('touchcancel', fingersUp, { capture: true })
      for (const target of followed) {
        target.removeEventListener('touchmove', touchMove)
        target.removeEventListener('touchend', touchEnd)
        target.removeEventListener('touchcancel', touchCancel)
      }
      // Шит остаётся на экране с новым ключом — не бросаем его посреди пути, где его застал палец.
      if (dialog.isConnected && (paused || drag?.claimed)) settle()
    }
  }, [instanceKey])
  useEffect(() => {
    const dialog = ref.current
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!dialog) return
    const background: HTMLElement[] = []
    const root = document.getElementById('root')
    let branch: HTMLElement | null = dialog
    while (branch && branch !== root) {
      const parent: HTMLElement | null = branch.parentElement
      if (!parent) break
      for (const sibling of Array.from(parent.children)) {
        if (!(sibling instanceof HTMLElement) || sibling === branch) continue
        background.push(sibling)
        lockDialogBackground(sibling)
      }
      branch = parent
    }
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) => !node.hidden && node.getAttribute('aria-hidden') !== 'true' && !(node instanceof HTMLButtonElement && node.disabled))
    const preferred = dialog.querySelector<HTMLElement>('[data-dialog-initial-focus]')
    const initial = preferred && focusable().includes(preferred) ? preferred : focusable()[0]
    const focusFrame = requestAnimationFrame(() => {
      if (!dialog.contains(document.activeElement)) initial?.focus({ preventScroll: true })
    })
    const keydown = (event: KeyboardEvent) => {
      const openDialogs = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]'))
      if (openDialogs.at(-1) !== dialog) return
      if (event.key === 'Escape' && dismissibleRef.current) {
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable()
      if (!items.length) { event.preventDefault(); dialog.focus(); return }
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault(); last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus()
      }
    }
    document.addEventListener('keydown', keydown)
    return () => {
      cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', keydown)
      for (const node of background) unlockDialogBackground(node)
      requestAnimationFrame(() => returnFocus?.isConnected && returnFocus.focus({ preventScroll: true }))
    }
  }, [instanceKey])
  return ref
}

// Вторая кнопка (secondaryLabel) — для развилки «сделать безопасно / всё равно продолжить»: она красная и текстом,
// главная остаётся кнопкой. Без неё диалог отвечает булевым, как раньше.
export type ConfirmOptions = { title: string; message: string; confirmLabel: string; danger?: boolean; secondaryLabel?: string }
export type ConfirmResult = 'confirm' | 'secondary' | false

export function ConfirmSheet({ options, onResult }: { options: ConfirmOptions; onResult: (result: ConfirmResult) => void }) {
  const dialogRef = useDialog(() => onResult(false))
  return <div className="sheet-backdrop" onMouseDown={() => onResult(false)}>
    <section ref={dialogRef} className="bottom-sheet confirm-sheet" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message" onMouseDown={(event) => event.stopPropagation()}>
      <ConfirmSheetContent options={options} onResult={onResult}/>
    </section>
  </div>
}

export function ConfirmSheetContent({ options, onResult }: { options: ConfirmOptions; onResult: (result: ConfirmResult) => void }) {
  return <>
    <div className="sheet-handle"/>
    <h2 id="confirm-title">{options.title}</h2>
    <p id="confirm-message">{options.message}</p>
    <button type="button" className={`primary${options.danger ? ' danger' : ''}`} onClick={() => onResult('confirm')}>{options.confirmLabel}</button>
    {options.secondaryLabel && <button type="button" className="sheet-cancel danger" onClick={() => onResult('secondary')}>{options.secondaryLabel}</button>}
    <button type="button" className="sheet-cancel" data-dialog-initial-focus onClick={() => onResult(false)}>Отмена</button>
  </>
}

export type Confirm = {
  (options: ConfirmOptions & { secondaryLabel: string }): Promise<ConfirmResult>
  (options: ConfirmOptions): Promise<boolean>
}

export function useConfirm() {
  const [request, setRequest] = useState<ConfirmOptions | null>(null)
  const pending = useRef<((result: ConfirmResult) => void) | null>(null)
  useEffect(() => () => pending.current?.(false), [])
  const confirm = useCallback(((options: ConfirmOptions) => new Promise<ConfirmResult | boolean>((resolve) => {
    pending.current?.(false)
    pending.current = (result) => resolve(options.secondaryLabel ? result : result === 'confirm')
    setRequest(options)
  })) as Confirm, [])
  const settle = useCallback((result: ConfirmResult) => {
    const current = pending.current
    pending.current = null
    setRequest(null)
    current?.(result)
  }, [])
  // Закрыть открытое подтверждение, как «Отмена»: действие стало недоступно (например, пропала сеть).
  const dismiss = useCallback(() => { if (pending.current) settle(false) }, [settle])
  const confirmation = request ? <ConfirmSheet options={request} onResult={settle}/> : null
  return { confirm, confirmation, dismiss, prompt: request && { options: request, onResult: settle } }
}

export async function copyText(value: string) {
  if (!navigator.clipboard?.writeText) throw new Error('Копирование недоступно. Выделите ссылку вручную.')
  await navigator.clipboard.writeText(value)
}

export function tap(pattern: number | number[] = 8) {
  navigator.vibrate?.(pattern)
}

export const ChevronIcon = () => <svg className="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6l5 5 5-5"/></svg>

// Строка настроек: слева понятие, справа значение и стрелка. Всё, что требует экрана, открывается шитом.
export function SettingsRow({ label, value, tone, disabled = false, onClick, ref }: { ref?: React.Ref<HTMLButtonElement>; label: React.ReactNode; value?: React.ReactNode; tone?: 'warn' | 'danger'; disabled?: boolean; onClick?: () => void }) {
  const className = `settings-row${tone ? ` ${tone}` : ''}`
  if (!onClick) return <div className={className}><span>{label}</span>{value !== undefined && <span className="settings-row-value"><span>{value}</span></span>}</div>
  return <button type="button" ref={ref} className={className} disabled={disabled} onClick={() => { tap(4); onClick() }}><span>{label}</span><span className="settings-row-value">{value !== undefined && <span>{value}</span>}{tone !== 'danger' && <ChevronIcon/>}</span></button>
}

export const CheckIcon = () => <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>

export type SelectOption = { value: string; label: string; hint?: string; group?: string }

// Замена нативного <select>: системный список вариантов не стилизуется и выбивается из интерфейса,
// поэтому варианты открываются в той же нижней шторке, что валюта и категории.
export function Select({ label, title = label, value, options, onChange, disabled = false, searchable = options.length > 8, className = 'select-trigger', placeholder }: { label: string; title?: string; value: string; options: SelectOption[]; onChange: (value: string) => void; disabled?: boolean; searchable?: boolean; className?: string; placeholder?: string }) {
  const [open, setOpen] = useState(false)
  const current = options.find((option) => option.value === value)
  // Чип фильтра без значения называет сам фильтр («Категория»), а не «Все категории»: так видно, что включено.
  const text = !value && placeholder ? placeholder : current?.label ?? '—'
  return <>
    <button type="button" className={`${className}${value && className !== 'select-trigger' ? ' active' : ''}`} aria-label={label} aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen(true)}><span>{text}</span><ChevronIcon/></button>
    {open && <SelectSheet title={title} value={value} options={options} searchable={searchable} onClose={() => setOpen(false)} onSelect={(next) => { setOpen(false); if (next !== value) onChange(next) }}/>}
  </>
}

export function SelectSheet({ title, value, options, searchable, onClose, onSelect }: { title: string; value: string; options: SelectOption[]; searchable: boolean; onClose: () => void; onSelect: (value: string) => void }) {
  const [query, setQuery] = useState('')
  const dialogRef = useDialog(onClose)
  const titleId = useId()
  const normalized = query.trim().toLowerCase()
  const filtered = normalized ? options.filter((option) => `${option.label} ${option.hint ?? ''}`.toLowerCase().includes(normalized)) : options
  // Шторка живёт внутри <label> рядом с кнопкой-триггером. Когда тап по «×» или варианту размонтирует её, клик
  // добирается до label, и тот по умолчанию «нажимает» триггер — шторка открывалась заново (iOS Safari, WebKit).
  return <div className="sheet-backdrop" onMouseDown={onClose} onClick={(event) => event.preventDefault()}>
    <section ref={dialogRef} className={`bottom-sheet select-sheet${searchable ? ' tall' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/><div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      {searchable && <input className="search" type="search" placeholder="Поиск" aria-label={`Поиск: ${title}`} value={query} onChange={(event) => setQuery(event.target.value)}/>}
      <div className="select-options" role="listbox" aria-label={title}>{filtered.map((option) => <button type="button" role="option" key={option.value} aria-selected={option.value === value} aria-label={option.hint ? `${option.label}, ${option.hint}` : undefined} className="select-option" onClick={() => onSelect(option.value)}><span><b>{option.label}</b>{option.hint && <small>{option.hint}</small>}</span>{option.value === value && <CheckIcon/>}</button>)}</div>
      {!filtered.length && <p className="sheet-empty" role="status">По запросу «{query}» ничего не найдено.</p>}
    </section>
  </div>
}

// Полоса с прокруткой не показывает, что справа есть ещё: пока содержимое не доехало до конца, край затухает.
export function useOverflowHint(ref: React.RefObject<HTMLElement | null>) {
  const [more, setMore] = useState(false)
  // Полосу меряем не после каждого рендера — чтение посреди коммита раскладывало всю страницу, — а когда сменился сам
  // элемент или его разметка (подписи и набор чипов), при прокрутке и по ResizeObserver, одному на жизнь элемента.
  // Разметку сравниваем строкой: это не трогает раскладку.
  const watched = useRef<{ node: HTMLElement; markup: string | null; update: () => void; stop: () => void } | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (watched.current && watched.current.node !== node) { watched.current.stop(); watched.current = null }
    if (!node) return
    if (!watched.current) {
      const update = () => setMore(node.scrollWidth - node.clientWidth - node.scrollLeft > 1)
      node.addEventListener('scroll', update, { passive: true })
      const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
      observer?.observe(node)
      watched.current = { node, markup: null, update, stop: () => { node.removeEventListener('scroll', update); observer?.disconnect() } }
    }
    const markup = node.innerHTML
    if (markup === watched.current.markup) return
    watched.current.markup = markup
    watched.current.update()
  })
  useLayoutEffect(() => () => { watched.current?.stop(); watched.current = null }, [])
  return more
}

// Чип фильтра с несколькими значениями: без выбора он называет фильтр, с одним — само значение, с несколькими — счёт.
export function MultiSelect({ label, title, placeholder, values, options, onChange, allLabel, count, className = 'filter-chip' }: { label: string; title: string; placeholder: string; values: string[]; options: SelectOption[]; onChange: (values: string[]) => void; allLabel: string; count: (n: number) => string; className?: string }) {
  const [open, setOpen] = useState(false)
  const text = values.length === 0 ? placeholder : values.length === 1 ? options.find((option) => option.value === values[0])?.label ?? placeholder : count(values.length)
  return <>
    <button type="button" className={`${className}${values.length ? ' active' : ''}`} aria-label={label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><span>{text}</span><ChevronIcon/></button>
    {open && <MultiSelectSheet title={title} values={values} options={options} allLabel={allLabel} onClose={() => setOpen(false)} onChange={onChange}/>}
  </>
}

// Шит выбора нескольких значений: галочки, «Все …» снимает выбор, закрывает «Готово».
export function MultiSelectSheet({ title, values, options, allLabel, onClose, onChange }: { title: string; values: string[]; options: SelectOption[]; allLabel: string; onClose: () => void; onChange: (values: string[]) => void }) {
  const [query, setQuery] = useState('')
  const dialogRef = useDialog(onClose)
  const titleId = useId()
  const searchable = options.length > 8
  const normalized = query.trim().toLowerCase()
  const filtered = normalized ? options.filter((option) => `${option.label} ${option.hint ?? ''}`.toLowerCase().includes(normalized)) : options
  const toggle = (value: string) => { tap(4); onChange(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]) }
  return <div className="sheet-backdrop" onMouseDown={onClose}>
    <section ref={dialogRef} className={`bottom-sheet select-sheet${searchable ? ' tall' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/><div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      {searchable && <input className="search" type="search" placeholder="Поиск" aria-label={`Поиск: ${title}`} value={query} onChange={(event) => setQuery(event.target.value)}/>}
      <div className="select-options" role="listbox" aria-label={title} aria-multiselectable="true">
        {!normalized && <button type="button" role="option" aria-selected={values.length === 0} className="select-option" onClick={() => { if (values.length) { tap(4); onChange([]) } }}><span><b>{allLabel}</b></span>{values.length === 0 && <CheckIcon/>}</button>}
        {filtered.map((option, index) => {
          const active = values.includes(option.value)
          return <Fragment key={option.value}>
            {option.group && option.group !== filtered[index - 1]?.group && <h3>{option.group}</h3>}
            <button type="button" role="option" aria-selected={active} aria-label={option.hint ? `${option.label}, ${option.hint}` : undefined} className="select-option" onClick={() => toggle(option.value)}><span><b>{option.label}</b>{option.hint && <small>{option.hint}</small>}</span>{active && <CheckIcon/>}</button>
          </Fragment>
        })}
      </div>
      {!filtered.length && <p className="sheet-empty" role="status">По запросу «{query}» ничего не найдено.</p>}
      <button type="button" className="primary sheet-done" onClick={onClose}>Готово</button>
    </section>
  </div>
}

export const TrashIcon = () => <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"/></svg>

/** `owner` — действие, о котором уведомление (одно удаление со своим «Вернуть»): его поздние вести не стирают «Вернуть»
 *  другого действия, а ждут, пока то уйдёт. */
export type ToastState = { text: string; urgent?: boolean; action?: { label: string; run: () => void }; id?: number; leaving?: boolean; owner?: object }

export type Notify = (text: string, action?: ToastState['action'], urgent?: boolean, owner?: object) => void

export const TOAST_EXIT_MS = 180

export let toastSequence = 0

export function useToast(timeout = 2600) {
  // waiting — весть о другом действии, пришедшая, пока на экране живо чужое «Вернуть»: она встанет следом.
  const [state, setState] = useState<{ toast: ToastState | null; waiting: ToastState | null }>({ toast: null, waiting: null })
  const { toast } = state
  const toastId = toast?.id
  const longLived = Boolean(toast?.action || toast?.urgent)
  useEffect(() => {
    if (toastId === undefined) return
    // Тост с действием живёт дольше: на «Вернуть» нужно успеть среагировать. Последние TOAST_EXIT_MS он затухает.
    const lifetime = longLived ? 5600 : timeout
    const leave = setTimeout(() => setState((current) => current.toast?.id === toastId ? { ...current, toast: { ...current.toast, leaving: true } } : current), Math.max(0, lifetime - TOAST_EXIT_MS))
    const remove = setTimeout(() => setState((current) => current.toast?.id === toastId ? { toast: current.waiting, waiting: null } : current), lifetime)
    return () => { clearTimeout(leave); clearTimeout(remove) }
  }, [toastId, longLived, timeout])
  const notify = useCallback<Notify>((text, action, urgent = false, owner) => {
    const next: ToastState = { text, action, urgent, owner, id: ++toastSequence }
    setState((current) => {
      const shown = current.toast
      // Сказанное человеку в ответ на его касание показывается сразу; поздний ответ сервера о другом действии не
      // перекрывает живое «Вернуть».
      if (owner && shown?.action && !shown.leaving && shown.owner !== owner) return { ...current, waiting: next }
      return { ...current, toast: next }
    })
  }, [])
  const dismiss = useCallback(() => setState((current) => ({ toast: current.waiting, waiting: null })), [])
  return { toast, notify, dismiss }
}

// Поле, над которым открыта клавиатура телефона.
const TYPELESS_INPUTS = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'])
const typingInto = (element: Element | null) => element instanceof HTMLTextAreaElement
  || (element instanceof HTMLInputElement && !TYPELESS_INPUTS.has(element.type))
  || (element instanceof HTMLElement && element.isContentEditable)

// Внизу уведомление закрыли бы открытый шит или диалог и клавиатура — тогда оно у верхнего края.
const toastAtTop = () => typeof document !== 'undefined' && (Boolean(document.querySelector('[aria-modal="true"]')) || typingInto(document.activeElement))

export function Toast({ toast, onDismiss }: { toast: ToastState; onDismiss: () => void }) {
  // Место выбирается, когда уведомление появилось, и дальше не меняется: шит, открытый следом, его не перебрасывает.
  // Выбирается после коммита, до кадра: шит, закрытый тем же касанием, что вызвало уведомление, к этому времени уже
  // снят и уведомление вверх не гонит.
  const identity = toast.id ?? toast.text
  const [placement, setPlacement] = useState<{ identity: number | string; top: boolean } | null>(null)
  useLayoutEffect(() => {
    const top = toastAtTop()
    setPlacement((current) => current?.identity === identity && current.top === top ? current : { identity, top })
  }, [identity])
  const top = placement?.identity === identity && placement.top
  const action = toast.action
  const classes = `${toast.leaving ? ' leaving' : ''}${top ? ' toast-top' : ''}`
  if (!action) return <div className={`toast toast-message${classes}`} role={toast.urgent ? 'alert' : 'status'} aria-live={toast.urgent ? 'assertive' : 'polite'}><span>{toast.text}</span><button type="button" onClick={onDismiss} aria-label="Закрыть уведомление">×</button></div>
  return <div className={`toast toast-undo${classes}`} role="status" aria-live="polite"><span>{toast.text}</span><button type="button" onClick={() => { onDismiss(); action.run() }}>{action.label}</button></div>
}

type CurrencyChoice = Pick<Currency, 'code' | 'name'> & { symbol?: string }

export function CurrencySheet({ currencies, used = [], coins, selected, onClose, onSelect }: {
  currencies: Currency[]; used?: string[]; coins?: { pinned: CurrencyChoice[]; all: CurrencyChoice[] }
  selected: string; onClose: () => void; onSelect: (code: string) => void
}) {
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)
  const dialogRef = useDialog(onClose)
  // Первыми стоят валюты, которые в пространстве уже встречались, и текущая: обычно это и есть весь список.
  const familiar = coins?.pinned ?? [...new Set([selected, ...used])].map((code) => currencies.find((currency) => currency.code === code)).filter((currency): currency is Currency => Boolean(currency))
  const showAll = all || familiar.length === 0
  // В поиске у пяти знакомых монет узнаём оба названия, показываем русское.
  const localized = (item: CurrencyChoice) => coins?.pinned.find((coin) => coin.code === item.code) ?? item
  const matches = (item: CurrencyChoice) => `${item.code} ${item.name}`.toLowerCase().includes(query.toLowerCase())
  const choices = showAll ? (coins?.all ?? currencies).filter((item) => matches(item) || (coins && matches(localized(item)))) : familiar
  const row = (currency: CurrencyChoice, disabled = false) => <button type="button" key={currency.code} disabled={disabled} aria-pressed={selected === currency.code} onClick={() => onSelect(currency.code)}>
    <span><b>{currency.code}</b><small>{currency.name}</small></span>
    <span>{selected === currency.code ? <CheckIcon/> : coins ? null : currency.symbol}</span>
  </button>
  return <div className="sheet-backdrop" onMouseDown={onClose}>
    <section ref={dialogRef} className={`bottom-sheet${showAll ? ' tall' : ''}`} role="dialog" aria-modal="true" aria-labelledby="currency-title" onMouseDown={(e) => e.stopPropagation()}>
      <div className="sheet-handle"/><div className="sheet-title"><h2 id="currency-title">{coins ? 'Монета' : 'Валюта'}</h2><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button></div>
      {showAll && <input className="search" type="search" placeholder="Код или название" aria-label={coins ? 'Поиск монеты' : 'Поиск валюты'} value={query} onChange={(e) => setQuery(e.target.value)} />}
      <div className={coins ? 'currency-list place-currencies' : 'currency-list'}>
        {choices.map((item) => row(localized(item), coins && !showAll && !coins.all.some((coin) => coin.code === item.code)))}
      </div>
      {!showAll && <button type="button" className="sheet-cancel currency-more" onClick={() => setAll(true)}>{coins ? 'Другая монета…' : 'Другая валюта…'}</button>}
      {showAll && !choices.length && <p className="sheet-empty" role="status">По запросу «{query}» {coins ? 'монет' : 'валют'} не найдено.</p>}
    </section>
  </div>
}

/** Значок категории: её эмодзи, а если его не выбрали — полоска или квадратик её цвета, как раньше. */
export function CategoryMark({ category }: { category?: Pick<Category, 'color' | 'emoji'> | null }) {
  if (category?.emoji) return <b className="category-emoji" aria-hidden="true">{category.emoji}</b>
  return <i style={{ backgroundColor: category?.color ?? '#a9afa5' }}/>
}

export const GridIcon = () => <i className="grid-icon" aria-hidden="true"><svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><rect x="1.5" y="1.5" width="5" height="5" rx="1.5"/><rect x="9.5" y="1.5" width="5" height="5" rx="1.5"/><rect x="1.5" y="9.5" width="5" height="5" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx="1.5"/></svg></i>

export const KeypadIcon = () => <svg viewBox="0 0 20 20" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="3.6" height="3.6" rx="1.2"/><rect x="8.2" y="3" width="3.6" height="3.6" rx="1.2"/><rect x="13.4" y="3" width="3.6" height="3.6" rx="1.2"/><rect x="3" y="8.2" width="3.6" height="3.6" rx="1.2"/><rect x="8.2" y="8.2" width="3.6" height="3.6" rx="1.2"/><rect x="13.4" y="8.2" width="3.6" height="3.6" rx="1.2"/><rect x="3" y="13.4" width="3.6" height="3.6" rx="1.2"/><rect x="8.2" y="13.4" width="3.6" height="3.6" rx="1.2"/><rect x="13.4" y="13.4" width="3.6" height="3.6" rx="1.2"/></svg>

// Экран из блоков: значок настройки экрана в шапке.
export const ArrangeIcon = () => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="3.5"/><path d="M3.5 10h17M12 10v10.5"/></svg>

export const SearchIcon = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></svg>

export const CardIcon = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 14.5h3"/></svg>

/* Разбор с ИИ: чек и искра над ним. */
export const ReviewAiIcon = () => <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13 3.5H5v17l2.4-1.6L9.8 20.5l2.4-1.6 2.4 1.6 2.4-1.6V13M8.5 9h3M8.5 13h5"/><path d="M18 2.5c.4 2.4 1.1 3.1 3.5 3.5-2.4.4-3.1 1.1-3.5 3.5-.4-2.4-1.1-3.1-3.5-3.5 2.4-.4 3.1-1.1 3.5-3.5Z" fill="currentColor"/></svg>

/* Откуда операция: жёлтая «B» — Bybit, тёмная «Т» — выписка Т‑Банка. Без источника — просто карта (сводная очередь). */
export const CardMark = ({ source }: { source?: 'bybit-card' | 'tbank' | 'ai' }) => source === 'ai'
  ? <span className="card-mark any" title="Разбор с ИИ"><ReviewAiIcon/></span>
  : source === 'tbank'
  ? <span className="card-mark tbank" title="Т‑Банк">Т</span>
  : source === 'bybit-card' ? <span className="card-mark" title="Bybit">B</span>
  : <span className="card-mark any"><CardIcon/></span>

export const LockIcon = () => <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/></svg>

// Шит со списком (участники, устройства, категории, теги): заголовок, содержимое, при необходимости — не закрывается, пока идёт запрос.
export function ListSheet({ title, onClose, dismissible = true, tall = false, children }: { title: string; onClose: () => void; dismissible?: boolean; tall?: boolean; children: React.ReactNode }) {
  const dialogRef = useDialog(onClose, dismissible)
  const titleId = useId()
  return <div className="sheet-backdrop" onMouseDown={() => { if (dismissible) onClose() }}><section ref={dialogRef} className={`bottom-sheet list-sheet${tall ? ' tall' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onMouseDown={(event) => event.stopPropagation()}>
    <div className="sheet-handle"/><div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" data-dialog-initial-focus disabled={!dismissible} onClick={onClose} aria-label="Закрыть">×</button></div>
    {children}
  </section></div>
}

// Кривая cubic-bezier(.25,.8,.3,1), которая раньше стояла в CSS-переходе ленты карточек «Расхода», но считается в JS:
// ленту и обёртки над списком «Истории» ведёт requestAnimationFrame. Safari на iPhone на первом кадре ускоренного
// CSS-перехода терял содержимое карточки — в ?debug=swipe значения ровные, а карточка мигает, — тогда как покадровое
// движение за пальцем не мигало ни разу.
export function trackEasing(t: number) {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const [x1, y1, x2, y2] = [0.25, 0.8, 0.3, 1]
  const bezier = (a: number, b: number, u: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3
  let low = 0, high = 1, u = t
  for (let index = 0; index < 20; index++) {
    u = (low + high) / 2
    if (bezier(x1, x2, u) < t) low = u
    else high = u
  }
  return bezier(y1, y2, u)
}

// Отсчёт с первого кадра. Пропущенный кадр продвигает движение максимум на 40 мс,
// а при 30 кадрах в секунду (энергосбережение на iPhone) скорость остаётся обычной.
export function animateFrames(duration: number, draw: (progress: number) => void) {
  let last: number | undefined
  let elapsed = 0
  const step = (now: number) => {
    if (last !== undefined) elapsed += Math.min(now - last, 40)
    last = now
    const progress = Math.min(1, elapsed / duration)
    if (progress < 1) frame = requestAnimationFrame(step)
    draw(progress)
  }
  let frame = requestAnimationFrame(step)
  return () => cancelAnimationFrame(frame)
}

const FLIP_MS = 240
const flipEasing = (t: number) => 1 - (1 - t) ** 3

// Плавная перестановка в режиме «Настройка экрана». После каждой перерисовки каждый элемент с data-flip-id, который
// оказался на новом месте, доезжает туда со старого за четверть секунды; рамка и заготовка одного блока носят один id,
// поэтому убранный блок уезжает к пунктиру, а возвращённый приезжает от него. Анимация покадровая и через свойство
// translate, а не transition: на iPhone ускоренный CSS-переход терял содержимое слоя на первом кадре, а transform
// занят перетаскиванием. Вложенные элементы (плитки в блоке «Плитки») меряются от своего блока, чтобы не ехать дважды.
// Во время жеста и поднятый блок, и соседей ведёт useDragOrder. При отпускании useFlip продолжает их путь.
export const FLIP_SNAPSHOT = 'moapp:flip-snapshot'

export function useFlip(rootRef: React.RefObject<HTMLElement | null>, enabled: boolean) {
  // Даже при отмене или возврате на исходное место родителю нужен рендер для доводки.
  const [, refresh] = useState(0)
  type Point = { x: number; y: number }
  const memory = useRef({ positions: new Map<string, Point>(), running: new Map<HTMLElement, { from: Point; started: number }>(), frame: 0 })
  const measure = (root: HTMLElement) => {
    const measured = new Map<string, Point>()
    for (const node of root.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      const parent = node.parentElement?.closest<HTMLElement>('[data-flip-id]')
      const base = (parent && root.contains(parent) ? parent : root).getBoundingClientRect()
      const rect = node.getBoundingClientRect()
      measured.set(node.dataset.flipId!, { x: rect.left - base.left, y: rect.top - base.top })
    }
    return measured
  }
  // Список перерисовывается во время перетаскивания сам, без экрана, и экран не знает, где элемент бросили. Перед тем
  // как поставить новый порядок, список просит запомнить, где всё видно сейчас (FLIP_SNAPSHOT), — брошенный блок
  // доезжает от пальца, а не прыгает к старому месту.
  useEffect(() => {
    const root = rootRef.current
    if (!root || !enabled) return
    const snapshot = () => {
      const flip = memory.current
      flip.positions = measure(root)
      for (const node of flip.running.keys()) node.style.translate = ''
      flip.running.clear()
      cancelAnimationFrame(flip.frame)
      flip.frame = 0
      refresh((version) => version + 1)
    }
    root.addEventListener(FLIP_SNAPSHOT, snapshot)
    return () => root.removeEventListener(FLIP_SNAPSHOT, snapshot)
  }, [rootRef, enabled])
  useLayoutEffect(() => {
    const root = rootRef.current
    const flip = memory.current
    const now = performance.now()
    // Где элемент виден сейчас, с недоигранной анимацией, — от этого места он и поедет дальше.
    const visual = new Map<string, Point>()
    for (const [node, run] of flip.running) {
      const rest = run.started ? 1 - flipEasing(Math.min(1, (now - run.started) / FLIP_MS)) : 1
      visual.set(node.dataset.flipId!, { x: run.from.x * rest, y: run.from.y * rest })
      node.style.translate = ''
    }
    flip.running.clear()
    cancelAnimationFrame(flip.frame)
    flip.frame = 0
    if (!root || !enabled || prefersReducedMotion()) { flip.positions.clear(); return }
    const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-flip-id]'))
    const measured = measure(root)
    const before = flip.positions
    flip.positions = measured
    if (root.querySelector('.lifted')) return
    for (const node of nodes) {
      const id = node.dataset.flipId!
      const was = before.get(id)
      if (!was) continue
      const now = measured.get(id)!
      const offset = visual.get(id) ?? { x: 0, y: 0 }
      const from = { x: was.x + offset.x - now.x, y: was.y + offset.y - now.y }
      if (Math.abs(from.x) < 0.5 && Math.abs(from.y) < 0.5) continue
      node.style.translate = `${from.x}px ${from.y}px`
      flip.running.set(node, { from, started: 0 })
    }
    if (!flip.running.size) return
    // Часы идут с первого кадра, а не с перерисовки: тяжёлая перерисовка экрана (история на сотни строк) иначе съедала
    // бы начало пути, и блок прыгал бы на треть дороги.
    const step = (time: number) => {
      for (const [node, run] of flip.running) {
        if (!run.started) run.started = time
        const progress = Math.min(1, (time - run.started) / FLIP_MS)
        const rest = 1 - flipEasing(progress)
        node.style.translate = progress < 1 ? `${run.from.x * rest}px ${run.from.y * rest}px` : ''
        if (progress >= 1) flip.running.delete(node)
      }
      flip.frame = flip.running.size ? requestAnimationFrame(step) : 0
    }
    flip.frame = requestAnimationFrame(step)
  })
  useEffect(() => () => cancelAnimationFrame(memory.current.frame), [])
}

export type DragAxis = 'x' | 'y' | 'grid'

type Slot = {
  id: string; rect: DOMRect
  x: number; y: number
  targetX?: number; targetY?: number
  cancel?: () => void
}

// Рамки, по которым выбираем место, неподвижны. Рисуемый сдвиг хранится отдельно:
// при смене направления сосед едет от последнего кадра, пока палец свободно движется дальше.
function moveNeighbour(node: HTMLElement, slot: Slot, x: number, y: number, reduced: boolean) {
  if (x === slot.targetX && y === slot.targetY) return
  slot.cancel?.()
  slot.targetX = x
  slot.targetY = y
  const fromX = slot.x, fromY = slot.y
  const draw = (progress: number) => {
    const eased = flipEasing(progress)
    slot.x = progress === 1 ? x : fromX + (x - fromX) * eased
    slot.y = progress === 1 ? y : fromY + (y - fromY) * eased
    node.style.transform = `translate(${slot.x}px, ${slot.y}px)`
  }
  if (reduced || (x === fromX && y === fromY)) draw(1)
  else {
    draw(0)
    slot.cancel = animateFrames(140, draw)
  }
}

type Spacing = { after: number[]; row: number; column: number }

// Расстояния между соседями — по их рамкам на момент подъёма, а не по gap списка: у карточек «Аналитики» его задаёт
// margin, gap там нулевой, и соседи на время жеста съезжались вплотную. Рамки годятся для gap, margin и разных отступов
// сразу. В столбике и ряду зазор принадлежит месту: после n-го элемента — тот, что стоял после n-го. В сетке — один
// зазор между соседями в строке и один между строками; чего не измерить (строка одна), то в перестановке и не нужно.
function spacingOf(slots: Slot[], axis: DragAxis): Spacing {
  const after: number[] = []
  let row: number | null = null
  let column: number | null = null
  let rowBottom = slots[0]?.rect.bottom ?? 0
  for (let index = 1; index < slots.length; index++) {
    const previous = slots[index - 1]!.rect
    const next = slots[index]!.rect
    if (axis === 'y') after.push(next.top - previous.bottom)
    else if (axis === 'x') after.push(next.left - previous.right)
    else if (next.top < rowBottom - 1) { column ??= next.left - previous.right; rowBottom = Math.max(rowBottom, next.bottom) }
    else { row ??= next.top - rowBottom; rowBottom = next.bottom }
  }
  return { after, row: row ?? 0, column: column ?? 0 }
}

// Где встанут элементы в новом порядке: столбик, ряд или строки с переносом — по их настоящим размерам и отступам.
function flowPositions(order: string[], slots: Slot[], axis: DragAxis, spacing: Spacing) {
  const rectOf = new Map(slots.map((slot) => [slot.id, slot.rect]))
  const first = slots[0]!.rect
  const left = Math.min(...slots.map((slot) => slot.rect.left))
  const right = Math.max(...slots.map((slot) => slot.rect.right))
  const positions = new Map<string, { x: number; y: number }>()
  let x = axis === 'y' ? first.left : left
  let y = first.top
  let rowHeight = 0
  order.forEach((id, index) => {
    const rect = rectOf.get(id)!
    if (axis === 'y') { positions.set(id, { x: rect.left, y }); y += rect.height + (spacing.after[index] ?? 0); return }
    if (axis === 'grid' && x > left && x + rect.width > right + 1) { x = left; y += rowHeight + spacing.row; rowHeight = 0 }
    positions.set(id, { x, y: axis === 'x' ? rect.top : y })
    x += rect.width + (axis === 'x' ? spacing.after[index] ?? 0 : spacing.column)
    rowHeight = Math.max(rowHeight, rect.height)
  })
  return positions
}

// Порядок меняется перетаскиванием: за ручку ≡ в списке, за саму плитку или тег в ряду, стрелками с клавиатуры.
// Поднятый элемент едет за пальцем, соседи сдвигаются туда, где встанут. Порядок в DOM за время жеста не меняется:
// перенос узла снимает с него захват указателя, и на iPhone жест мог оборваться. Новый порядок уходит один раз, когда
// палец отпущен. Место считается по раскладке на момент подъёма, поэтому соседи разного размера не скачут туда-обратно.
// Элемент поднимается, когда палец сдвинулся на несколько пикселей, — простое касание его не трогает.
// На iOS ручке нужен touch-action: none, иначе Safari отдаёт жест прокрутке и обрывает указатель.
export function useDragOrder<T extends { id: string }>({ items, axis = 'y', disabled = false, onReorder }: { items: T[]; axis?: DragAxis; disabled?: boolean; onReorder: (ids: string[]) => void }) {
  const [drag, setDrag] = useState<{ id: string; index: number; x: number; y: number } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // Сам жест живёт в рефах: палец могут отпустить раньше, чем React перерисует поднятый элемент.
  const pressed = useRef<{ id: string; pointerId: number; x: number; y: number; grabX: number; grabY: number } | null>(null)
  const lifting = useRef(false)
  const target = useRef<number | null>(null)
  const slots = useRef<Slot[]>([])
  const spacing = useRef<Spacing>({ after: [], row: 0, column: 0 })
  // Только свои элементы: в блоке «Плитки» внутри списка блоков есть свои перетаскиваемые плитки.
  const nodes = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>(':scope > [data-drag-id]') ?? [])
  const nodeOf = (id: string) => nodes().find((node) => node.dataset.dragId === id) ?? null
  const orderAt = (id: string, index: number) => {
    const ids = slots.current.map((slot) => slot.id).filter((other) => other !== id)
    return [...ids.slice(0, index), id, ...ids.slice(index)]
  }
  const stopNeighbours = () => {
    for (const slot of slots.current) slot.cancel?.()
    slots.current = []
  }
  useLayoutEffect(() => stopNeighbours, [])

  const reset = () => {
    pressed.current = null
    lifting.current = false
    target.current = null
    stopNeighbours()
    for (const node of nodes()) node.style.transform = ''
    setDrag(null)
  }
  useLayoutEffect(() => {
    const grab = pressed.current
    if (!drag || !grab || !slots.current.length) return
    const positions = flowPositions(orderAt(drag.id, drag.index), slots.current, axis, spacing.current)
    const reduced = prefersReducedMotion()
    const byId = new Map(nodes().map((node) => [node.dataset.dragId, node]))
    for (const slot of slots.current) {
      const node = byId.get(slot.id)
      if (!node) continue
      if (slot.id === drag.id) {
        const dx = axis === 'y' ? 0 : drag.x - slot.rect.left - grab.grabX
        const dy = axis === 'x' ? 0 : drag.y - slot.rect.top - grab.grabY
        node.style.transform = `translate(${dx}px, ${dy}px)`
      } else {
        const to = positions.get(slot.id)!
        moveNeighbour(node, slot, to.x - slot.rect.left, to.y - slot.rect.top, reduced)
      }
    }
  }, [drag])
  // Список пропал посреди жеста (настройку закрыли вторым пальцем или Escape): жест забывается целиком, иначе поднятый
  // элемент ждал бы следующего раза, а простое касание сохранило бы брошенный порядок.
  useLayoutEffect(() => {
    if (!listRef.current && (pressed.current || drag)) reset()
  })
  const indexAt = (id: string, x: number, y: number) => {
    let index = 0
    for (const { id: other, rect } of slots.current) {
      if (other === id) continue
      const passed = axis === 'y' ? y > rect.top + rect.height / 2
        : axis === 'x' ? x > rect.left + rect.width / 2
        : y > rect.bottom || (y >= rect.top && x > rect.left + rect.width / 2)
      if (passed) index += 1
    }
    return index
  }
  const start = (event: React.PointerEvent<HTMLElement>, id: string) => {
    if (disabled || event.button !== 0 || pressed.current) return
    const node = nodeOf(id)
    if (!node) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    lifting.current = false
    target.current = null
    const rect = node.getBoundingClientRect()
    pressed.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, grabX: event.clientX - rect.left, grabY: event.clientY - rect.top }
  }
  const move = (event: React.PointerEvent) => {
    const grab = pressed.current
    if (!grab || event.pointerId !== grab.pointerId) return
    if (!lifting.current) {
      if (Math.hypot(event.clientX - grab.x, event.clientY - grab.y) < 4) return
      lifting.current = true
      const rows = nodes()
      // Новый захват во время предыдущего FLIP. Снимаем его translate до расчёта мест,
      // сохраняя видимое положение соседей и точку захвата под пальцем.
      const visual = rows.some((node) => node.style.translate) ? rows.map((node) => node.getBoundingClientRect()) : null
      if (visual) listRef.current?.dispatchEvent(new Event(FLIP_SNAPSHOT, { bubbles: true }))
      slots.current = rows.map((node, index) => {
        const rect = node.getBoundingClientRect()
        const before = visual?.[index] ?? rect
        return { id: node.dataset.dragId!, rect, x: before.left - rect.left, y: before.top - rect.top }
      })
      spacing.current = spacingOf(slots.current, axis)
    }
    const index = indexAt(grab.id, event.clientX, event.clientY)
    target.current = index
    setDrag({ id: grab.id, index, x: event.clientX, y: event.clientY })
  }
  const end = (event: React.PointerEvent) => {
    const grab = pressed.current
    const lifted = lifting.current
    const index = target.current
    if (!grab || event.pointerId !== grab.pointerId) return
    const next = lifted && index !== null ? orderAt(grab.id, index) : null
    if (next) listRef.current?.dispatchEvent(new Event(FLIP_SNAPSHOT, { bubbles: true }))
    reset()
    if (event.type === 'pointerup' && next && next.some((id, at) => id !== items[at]?.id)) onReorder(next)
  }
  const keyMove = (event: React.KeyboardEvent, id: string) => {
    const back = axis === 'y' ? event.key === 'ArrowUp' : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
    const forward = axis === 'y' ? event.key === 'ArrowDown' : event.key === 'ArrowDown' || event.key === 'ArrowRight'
    if ((!back && !forward) || disabled) return
    event.preventDefault()
    const ids = items.map((item) => item.id)
    const index = ids.indexOf(id)
    const to = index + (back ? -1 : 1)
    if (index < 0 || to < 0 || to >= ids.length) return
    ;[ids[index], ids[to]] = [ids[to]!, ids[index]!]
    onReorder(ids)
  }
  const handle = (id: string) => ({ onPointerDown: (event: React.PointerEvent<HTMLElement>) => start(event, id), onPointerMove: move, onPointerUp: end, onPointerCancel: end })
  return { shown: items, listRef, lifted: drag?.id ?? null, handle, keyMove }
}

// Список с ручкой ≡ у каждой строки — вместо двух стрелок на строку.
export function DragList<T extends { id: string }>({ items, disabled = false, className, flip = false, onReorder, render }: { items: T[]; disabled?: boolean; className?: string; flip?: boolean; onReorder: (ids: string[]) => void; render: (item: T) => React.ReactNode }) {
  const drag = useDragOrder({ items, disabled, onReorder })
  return <div ref={drag.listRef} className={`drag-list${className ? ` ${className}` : ''}${drag.lifted ? ' dragging' : ''}`}>{drag.shown.map((item) => <div key={item.id} data-drag-id={item.id} data-flip-id={flip ? item.id : undefined} className={`drag-row${drag.lifted === item.id ? ' lifted' : ''}`}>
    {render(item)}
    {items.length > 1 && <span className="drag-handle" role="button" tabIndex={disabled ? -1 : 0} aria-label="Перетащить, чтобы изменить порядок" aria-disabled={disabled} {...drag.handle(item.id)} onKeyDown={(event) => drag.keyMove(event, item.id)}>≡</span>}
  </div>)}</div>
}

// Знаки «−» и «+» нарисованы: символы шрифта сидят на строке текста и в Safari на iPhone уезжали из центра круга.
export const SignIcon = ({ plus = false }: { plus?: boolean }) => <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d={plus ? 'M2.5 6h7M6 2.5v7' : 'M2.5 6h7'}/></svg>

// «−» убирает с экрана, «+» ставит обратно.
export function LayoutToggle({ shown, label, onToggle }: { shown: boolean; label: string; onToggle: () => void }) {
  return <button type="button" className={`layout-toggle${shown ? ' shown' : ''}`} aria-label={label} onClick={() => { tap(4); onToggle() }}><span aria-hidden="true"><SignIcon plus={!shown}/></span></button>
}

export const HOLD_MS = 450

// Клик, который телефон присылает, когда палец отпускают после удержания, гасится на уровне окна: под пальцем к этому
// моменту уже стоит другой экран, и клик мог бы попасть в его кнопку. Щит снимается вскоре после того, как палец отпущен.
export function shieldNextClick() {
  const swallow = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); remove() }
  const release = () => { setTimeout(remove, 400) }
  const remove = () => {
    clearTimeout(safety)
    window.removeEventListener('click', swallow, true)
    window.removeEventListener('touchend', release, true)
    window.removeEventListener('pointerup', release, true)
  }
  const safety = setTimeout(remove, 4000)
  window.addEventListener('click', swallow, true)
  window.addEventListener('touchend', release, { capture: true, once: true })
  window.addEventListener('pointerup', release, { capture: true, once: true })
}

// Удержание блока открывает настройку экрана, как на домашнем экране телефона. Палец должен стоять на месте: сдвиг
// больше 8 px — это прокрутка или свайп. Слушатель один на контейнер, а `accept` решает, с чего удержание считается
// (у записей истории своё удержание — выбор).
export function useHold(onHold: (() => void) | undefined, accept: (target: Element) => boolean = () => true) {
  const [node, setNode] = useState<HTMLElement | null>(null)
  const latest = useRef({ onHold, accept })
  latest.current = { onHold, accept }
  useEffect(() => {
    if (!node) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let start: { x: number; y: number } | null = null
    const cancel = () => { clearTimeout(timer); timer = undefined; start = null }
    const begin = (x: number, y: number, target: EventTarget | null) => {
      cancel()
      if (!latest.current.onHold || !(target instanceof Element) || !latest.current.accept(target)) return
      // Листы выбора живут внутри своих блоков, а в поле ввода удержание — это выделение текста: ни то, ни другое не блок.
      if (target.closest('.sheet-backdrop, input, textarea, select')) return
      start = { x, y }
      timer = setTimeout(() => {
        timer = undefined
        start = null
        shieldNextClick()
        tap(8)
        latest.current.onHold?.()
      }, HOLD_MS)
    }
    const move = (x: number, y: number) => { if (start && Math.hypot(x - start.x, y - start.y) > 8) cancel() }
    const touchStart = (event: TouchEvent) => { const touch = event.touches[0]; if (event.touches.length !== 1 || !touch) cancel(); else begin(touch.clientX, touch.clientY, event.target) }
    const touchMove = (event: TouchEvent) => { const touch = event.touches[0]; if (touch) move(touch.clientX, touch.clientY) }
    const pointerDown = (event: PointerEvent) => { if (event.pointerType !== 'touch' && event.button === 0) begin(event.clientX, event.clientY, event.target) }
    const pointerMove = (event: PointerEvent) => { if (event.pointerType !== 'touch') move(event.clientX, event.clientY) }
    // Долгое касание в iOS и Android зовёт системное меню; пока идёт удержание, оно не нужно.
    const contextMenu = (event: Event) => { if (start) event.preventDefault() }
    const listeners: [string, EventListener, AddEventListenerOptions?][] = [
      ['touchstart', touchStart as EventListener, { passive: true }], ['touchmove', touchMove as EventListener, { passive: true }],
      ['touchend', cancel, { passive: true }], ['touchcancel', cancel, { passive: true }],
      ['pointerdown', pointerDown as EventListener], ['pointermove', pointerMove as EventListener], ['pointerup', cancel], ['pointercancel', cancel],
      ['contextmenu', contextMenu],
    ]
    for (const [type, listener, options] of listeners) node.addEventListener(type, listener, options)
    return () => { cancel(); for (const [type, listener] of listeners) node.removeEventListener(type, listener) }
  }, [node])
  return setNode
}

/** «−» в углу блока в режиме «Настройка экрана». Нажатие не начинает перетаскивание блока, внутри которого он стоит. */
export function RemoveBadge({ name, label = `Убрать «${name}»`, onRemove }: { name: string; label?: string; onRemove: () => void }) {
  return <button type="button" className="edit-remove" aria-label={label} onPointerDown={(event) => event.stopPropagation()} onClick={() => { tap(4); onRemove() }}><span aria-hidden="true"><SignIcon/></span></button>
}

export type DragHandle = ReturnType<ReturnType<typeof useDragOrder>['handle']> & { onKeyDown: (event: React.KeyboardEvent) => void }

export const GripIcon = () => <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M2.5 3.5h7M2.5 6h7M2.5 8.5h7"/></svg>

// Блок в режиме «Настройка экрана». Стоящий виден как есть: вокруг рамка, в левом углу «−» (если блок можно убрать),
// в правом ≡ (если его можно переставить). Тело не нажимается — кроме блоков, которые раскладываются прямо здесь
// (`live`: плитки и теги). Убранный остаётся пунктирной заготовкой «+ Название» — по ней он и возвращается.
export function EditBlock({ name, hint, slotIcon, shown, onToggle = () => {}, removable = true, move, live = false, flipId, className, children }: {
  name: string; hint?: string; slotIcon?: React.ReactNode; shown: boolean; onToggle?: () => void; removable?: boolean; move?: DragHandle; live?: boolean
  /** Один и тот же у рамки и у заготовки: убранный блок плавно уезжает туда, где ждёт пунктиром (useFlip). */
  flipId?: string
  className?: string; children?: React.ReactNode
}) {
  const classes = (base: string) => className ? `${base} ${className}` : base
  if (!shown) return <button type="button" className={classes('edit-slot')} data-flip-id={flipId} aria-label={`Вернуть «${name}»`} onClick={() => { tap(4); onToggle() }}>
    <span className="edit-sign" aria-hidden="true"><SignIcon plus/></span>
    <span className="edit-slot-text"><b>{name}</b>{hint && <small>{hint}</small>}</span>
    {slotIcon}
  </button>
  return <div className={classes('edit-block')} data-flip-id={flipId}>
    <div className="edit-block-body" inert={!live}>{children}</div>
    {removable && <RemoveBadge name={name} onRemove={onToggle}/>}
    {move && <span className="edit-move" role="button" tabIndex={0} aria-label={`Переставить «${name}»`} {...move}><span aria-hidden="true"><GripIcon/></span></span>}
  </div>
}

// Что стоит за «Ещё» на «Расходе» — категории или теги, которые можно поставить обратно. «+» ставит сразу, лист
// остаётся открытым, пока не нажали «Готово».
export function MoreSheet({ title, items, onAdd, onClose }: { title: string; items: { id: string; name: string; mark: React.ReactNode }[]; onAdd: (id: string) => void; onClose: () => void }) {
  return <ListSheet title={title} onClose={onClose}>
    {items.length > 0
      ? <div className="drag-list layout-list">{items.map((item) => <div key={item.id} className="drag-row">
        <LayoutToggle shown={false} label={`Поставить «${item.name}» на «Расход»`} onToggle={() => onAdd(item.id)}/>
        {item.mark}
        <span className="category-name">{item.name}</span>
      </div>)}</div>
      : <p className="sheet-copy">Всё уже на «Расходе».</p>}
    <button type="button" className="primary sheet-action" onClick={onClose}>Готово</button>
  </ListSheet>
}

// Одно поле с кнопкой «Сохранить»: имена и названия правятся одинаково, без сохранения «после выхода из поля».
export function TextSheet({ title, value, placeholder, maxLength = 80, onClose, onSave }: { title: string; value: string; placeholder?: string; maxLength?: number; onClose: () => void; onSave: (value: string) => Promise<void> }) {
  const [draft, setDraft] = useState(value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useDialog(onClose, !busy)
  const titleId = useId()
  const submit = async () => {
    const trimmed = draft.trim()
    if (!trimmed) { setError('Поле не может быть пустым.'); return }
    if (trimmed === value) { onClose(); return }
    setBusy(true); setError('')
    try { await onSave(trimmed); onClose() }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Не удалось сохранить') }
    finally { setBusy(false) }
  }
  return <div className="sheet-backdrop" onMouseDown={() => { if (!busy) onClose() }}>
    <form ref={dialogRef as React.Ref<HTMLFormElement>} className="bottom-sheet editor" role="dialog" aria-modal="true" aria-labelledby={titleId} noValidate onSubmit={(event) => { event.preventDefault(); void submit() }} onMouseDown={(event) => event.stopPropagation()}>
      <div className="sheet-handle"/>
      <div className="sheet-title"><h2 id={titleId}>{title}</h2><button type="button" className="icon-button" disabled={busy} onClick={onClose} aria-label="Закрыть">×</button></div>
      <div className="sheet-body">
        <label>{title}<input data-dialog-initial-focus maxLength={maxLength} placeholder={placeholder} aria-invalid={Boolean(error)} value={draft} disabled={busy} onChange={(event) => { setError(''); setDraft(event.target.value) }}/></label>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <button className="primary" disabled={busy}>{busy ? 'Сохраняем…' : 'Сохранить'}</button>
    </form>
  </div>
}

/** Карточки, панели и расшифровки раскрываются, сворачиваются и меняют высоту за столько миллисекунд (GlideSlot). */
export const CARD_MOTION_MS = 200

const alwaysGlides = () => true

// Обёртки, сменившие вид в одной перерисовке, сначала все меряются и только потом все ставят себе прежнюю высоту и
// трогаются: замер после чужой записи заставлял браузер раскладывать страницу заново ради каждой обёртки. Записи идут
// пакетом в микрозадаче — после эффектов всей перерисовки и до отрисовки кадра, так что новой высоты без прежней никто
// не видит. Обёртки посреди пути меряются там же: сначала все разом снимают поставленную высоту, затем все разом
// меряются. Более поздняя смена вида отменяет ещё не начатый путь своей обёртки.
type GlideStart = { node: HTMLElement; from: number; to: number | null; go: (from: number, to: number) => void }
const glideStarts = new Map<object, GlideStart>()
let glidesQueued = false
function queueGlide(run: object, start: GlideStart) {
  glideStarts.set(run, start)
  if (glidesQueued) return
  glidesQueued = true
  queueMicrotask(() => {
    glidesQueued = false
    const starts = [...glideStarts.values()].filter((start) => start.node.isConnected)
    glideStarts.clear()
    const late = starts.filter((start) => start.to === null)
    for (const start of late) start.node.style.height = ''
    for (const start of late) start.to = start.node.getBoundingClientRect().height
    for (const start of starts) start.go(start.from, start.to ?? 0)
  })
}

// Список, где строки приходят и уходят (GlideSlot): нынешние ключи в нынешнем порядке, а ушедшие — там, где стояли:
// сразу за тем, что стоял перед ними. Так уходящая строка сворачивается на своём месте, а не прыгает в конец.
export function keepLeaving(previous: readonly string[], current: readonly string[]) {
  const result = [...current]
  let at = 0
  for (const key of previous) {
    const index = result.indexOf(key)
    if (index >= 0) { at = index + 1; continue }
    result.splice(at, 0, key)
    at += 1
  }
  return result
}

// Плавная высота по ключу. Обёртка держит одно из состояний `view` (null — обёртки нет) и, когда оно сменилось на
// показанном экране, едет по высоте от прежней к новой, а всё под ней — следом, без скачка. Так в «Истории» появляются и
// уходят карточки («Сохраните ссылку доступа», «N операций с карты ждут разбора») и панель фильтров меняет высоту при
// входе в выбор записей и выходе из него, а в «Аналитике» сворачиваются и раскрываются строки легенды с их записями и уходит карточка дней недели.
// - Содержимое меняется сразу; на время пути оно обрезано по обёртке, потом стили снимаются. Обёртка — отдельный блочный
//   контекст: отступ содержимого сверху живёт внутри неё и сворачивается вместе с ним, а в покое всё стоит там же, где
//   стояло бы без обёртки.
// - Высота меняется покадрово через requestAnimationFrame, как и блоки в настройке экрана, но по кривой ленты карточек
//   «Расхода» и сдвига строк (trackEasing), а не по их flipEasing: часы идут с первого кадра, а не с перерисовки, и
//   CSS-переходов нет — на iPhone ускоренный переход терял содержимое слоя на первом кадре. Обёртки, сменившие вид в одной
//   перерисовке, получают одно время кадра и едут одним движением.
// - Прежнюю высоту в момент смены уже не измерить: содержимое новое. Её помнит ResizeObserver — он сообщает размер после
//   раскладки, в которой тот изменился, и сам ничего не раскладывает; посреди пути прежняя высота — та, что поставлена
//   обёртке. Без ResizeObserver (старые браузеры, jsdom) обёртка меряется в момент смены: у уходящей карточки
//   содержимое прежнее, и замер верен, а смена вида панели тогда просто не едет. Новую высоту даёт одно чтение раскладки
//   в момент смены, а не в каждом рендере.
// - Уходящее содержимое досматривается с последними данными и не нажимается; вернувшееся едет обратно с той высоты, где
//   его застали. Какие смены вида едут, решает `glides(было, стало)`; остальные — сразу, как без обёртки.
// - При первом рендере, на вкладке, которую не видно, в фоне и при «уменьшении движения» — сразу в конечном виде.
//   С `appear` показанная при первом рендере обёртка раскрывается с нуля, как пришедшая: так в список, который уже
//   стоит на экране, входит новая строка.
export function GlideSlot({ view, glides = alwaysGlides, appear = false, className, children }: { view: string | null; glides?: (was: string | null, now: string | null) => boolean; appear?: boolean; className: string; children: React.ReactNode }) {
  const kept = useRef(children)
  if (view !== null) kept.current = children
  const [present, setPresent] = useState(view !== null)
  if (view !== null && !present) setPresent(true)
  const slot = useRef<HTMLDivElement>(null)
  // height — высота, поставленная обёртке в пути (null — своя); seen — последняя, о которой сообщил ResizeObserver.
  const motion = useRef({ view: appear ? null : view, frame: 0, height: null as number | null, seen: null as number | null })
  useLayoutEffect(() => {
    const node = slot.current
    const run = motion.current
    if (!present || !node) return
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => { const entry = entries[entries.length - 1]; if (entry) run.seen = entry.contentRect.height }) : null
    observer?.observe(node)
    return () => { observer?.disconnect(); run.seen = null; run.height = null }
  }, [present])
  useLayoutEffect(() => {
    const run = motion.current
    if (run.view === view) return
    const was = run.view
    run.view = view
    cancelAnimationFrame(run.frame)
    run.frame = 0
    // Путь, который ещё не начался, отменяется, но начало у нового — та же высота: промежуточного вида никто не видел.
    const at = glideStarts.get(run)?.from ?? run.height
    glideStarts.delete(run)
    const node = slot.current
    if (!node) return
    // Готово: обёртка в своей высоте, а свёрнутая уходит из дерева.
    const finish = () => {
      run.height = null
      if (node.style.height) node.style.height = ''
      if (node.style.overflow) node.style.overflow = ''
      if (view === null) setPresent(false)
    }
    if (!glides(was, view) || prefersReducedMotion() || document.hidden || node.closest('.page-slot')?.hasAttribute('inert')) { finish(); return }
    const go = (from: number, to: number) => {
      if (Math.abs(to - from) < 0.5) { finish(); return }
      node.style.overflow = 'hidden'
      node.style.height = `${from}px`
      run.height = from
      let started = 0
      const step = (time: number) => {
        started ||= time
        const progress = Math.min(1, (time - started) / CARD_MOTION_MS)
        if (progress < 1) {
          run.height = from + (to - from) * trackEasing(progress)
          node.style.height = `${run.height}px`
          run.frame = requestAnimationFrame(step)
          return
        }
        run.frame = 0
        // Свёрнутая остаётся нулевой высоты, пока React её не уберёт: иначе на кадр вернулась бы во весь рост.
        if (view === null) { run.height = 0; node.style.height = '0px'; setPresent(false); return }
        run.height = null
        node.style.height = ''
        node.style.overflow = ''
      }
      run.frame = requestAnimationFrame(step)
    }
    // Посреди пути (или до начала) прежняя высота известна, а новую, не сняв поставленную, не измерить — это сделает пакет.
    if (at !== null) { queueGlide(run, { node, from: at, to: view === null ? 0 : null, go }); return }
    const from = was === null ? 0 : run.seen ?? node.getBoundingClientRect().height
    const to = view === null ? 0 : node.getBoundingClientRect().height
    if (Math.abs(to - from) < 0.5) { finish(); return }
    queueGlide(run, { node, from, to, go })
  }, [view])
  useEffect(() => {
    const run = motion.current
    return () => { cancelAnimationFrame(run.frame); glideStarts.delete(run) }
  }, [])
  if (!present) return null
  return <div ref={slot} className={className} inert={view === null}>{view !== null ? children : kept.current}</div>
}
