// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const style = document.createElement('style')
style.textContent = ['../../server/src/shared/moapp.css', 'styles.css', 'workspace-layout.css', 'floating.css']
  .map((file) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), file), 'utf8')).join('\n')
beforeEach(() => { document.head.append(style) })
afterEach(() => {
  delete document.documentElement.dataset.theme
  style.remove()
  document.body.replaceChildren()
})

const css = (selector: string) => getComputedStyle(document.querySelector(selector)!)

it.each(['expense', 'income'])('расширяет касание чипа до 44 px без роста ряда в %s', (kind) => {
  document.body.innerHTML = `
    <div class="entry-view ${kind}"><div class="entry-rows">
      <div class="entry-usual"><button class="usual-chip"></button></div>
    </div></div>`
  const chip = css('.usual-chip')
  expect(chip.minHeight).toBe('32px')
  expect(chip.position).toBe('relative')
  expect(css('.entry-usual').paddingBlock).toBe('6px')
  const hit = Array.from(style.sheet!.cssRules).find((rule) => rule.cssText.startsWith('.usual-chip::after')) as CSSStyleRule
  expect(hit.style.inset).toBe('-7px 0')
})

it('нижний край «Как обычно» остаётся над прозрачным полем следующего ряда тегов', () => {
  document.body.innerHTML = `
    <div class="entry-rows">
      <div><div class="entry-usual"><button class="usual-chip"></button></div></div>
      <div class="extras-row"><div class="tag-strip"></div></div>
    </div>`
  const usual = css('.entry-usual')
  expect(usual.position).toBe('relative')
  expect(Number(usual.zIndex)).toBeGreaterThan(parseInt(css('.extras-row').zIndex, 10) || 0)
})

it('отдаёт поля вкладкам цели', () => {
  document.body.innerHTML = `
    <div class="goal-planner"><div class="analytics-period"><button class="selected"></button></div></div>`
  expect(css('.analytics-period button').minHeight).toBe('44px')
})

it.each(['light', 'dark'])('годовой график сохраняет цвета столбиков и отметок в теме %s', (theme) => {
  document.documentElement.dataset.theme = theme
  document.body.innerHTML = `
    <div class="chart-card year-card"><div class="balance-months"><button>
      <span class="balance-bars"><i class="out"></i><i class="in"></i></span>
      <small></small><span class="goal-mark"></span>
    </button></div></div>`
  expect(css('i.out').background).toBe('var(--text-tertiary)')
  expect(css('i.in').background).toBe('var(--income)')
  expect(css('.goal-mark').color).toBe('var(--income)')
  expect(css('small').color).toBe('var(--muted)')
})

it.each(['light', 'dark'])('подписи используют цвет основного пояснения в теме %s', (theme) => {
  document.documentElement.dataset.theme = theme
  document.body.innerHTML = `
    <div class="chart-card"><p></p></div>
    <div class="week-text"><small></small></div>
    <div class="balance-months"><small></small></div>
    <div class="kind-switch"><button></button></div>
    <span class="obligatory-check"></span>
    <output class="amount-value empty"></output>`
  for (const selector of ['.week-text small', '.balance-months small', '.kind-switch button']) {
    expect(css(selector).color).toBe(css('.chart-card p').color)
  }
  expect(css('.obligatory-check').boxShadow).toContain('var(--muted)')
  expect(css('output').color).toBe('var(--empty)')
})
