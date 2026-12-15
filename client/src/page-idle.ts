// Большая страница не должна отнять кадр у жеста. На iPhone pointercancel приходит при
// переходе в прокрутку, когда палец ещё на экране, поэтому следим и за самими касаниями.
export function afterQuiet(delay: number, run: () => void, idle = false) {
  let timer = 0
  let request: number | undefined
  let touching = false
  let pointing = false
  const cancel = () => {
    window.clearTimeout(timer)
    if (request !== undefined) window.cancelIdleCallback?.(request)
    request = undefined
  }
  const wait = () => {
    cancel()
    if (touching || pointing || document.hidden) return
    timer = window.setTimeout(() => {
      if (!idle || !window.requestIdleCallback) { run(); return }
      const id = window.requestIdleCallback(() => {
        if (request !== id) return
        request = undefined
        run()
      })
      request = id
    }, delay)
  }
  const touch = (event: Event) => { touching = ((event as TouchEvent).touches?.length ?? 0) > 0; wait() }
  const point = (event: Event) => {
    if (event.type === 'pointerdown') pointing = true
    else if (event.type !== 'pointermove') pointing = false
    wait()
  }
  const inputs: [string, (event: Event) => void][] = [
    ['touchstart', touch], ['touchmove', touch], ['touchend', touch], ['touchcancel', touch],
    ['pointerdown', point], ['pointermove', point], ['pointerup', point], ['pointercancel', point],
    ['keydown', wait], ['wheel', wait], ['scroll', wait],
  ]
  for (const [type, listener] of inputs) window.addEventListener(type, listener, { capture: true, passive: true })
  document.addEventListener('visibilitychange', wait)
  wait()
  return () => {
    cancel()
    for (const [type, listener] of inputs) window.removeEventListener(type, listener, { capture: true })
    document.removeEventListener('visibilitychange', wait)
  }
}

// У пространства одна отложенная работа — первый показ данных или обновление уже
// смонтированной страницы. Сохранений может быть несколько, они заканчиваются вразнобой.
// Ожидание не требует опроса и не будит App в конце полёта.
export function analyticsIdle() {
  let saving = 0
  let cancel: (() => void) | undefined
  let work: (() => void) | undefined
  const wait = () => {
    if (!saving && work) cancel = afterQuiet(1000, work, true)
  }
  const finish = () => { saving--; wait() }
  return {
    holdUntil(done: Promise<void>) {
      saving++
      cancel?.()
      done.then(finish, finish)
    },
    schedule(run: () => void) {
      work = run
      wait()
      return () => { cancel?.(); cancel = undefined; work = undefined }
    },
  }
}
