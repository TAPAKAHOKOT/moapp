// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const style = document.createElement('style')
style.textContent = ['styles.css', 'workspace-layout.css', 'floating.css']
  .map((file) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), file), 'utf8')).join('\n')
beforeEach(() => { document.head.append(style) })
afterEach(() => {
  style.remove()
  document.body.replaceChildren()
})

const css = (selector: string) => getComputedStyle(document.querySelector(selector)!)

it('отдаёт поля вкладкам цели', () => {
  document.body.innerHTML = `
    <div class="goal-planner"><div class="analytics-period"><button class="selected"></button></div></div>`
  expect(css('.analytics-period button').minHeight).toBe('44px')
})
