import {
  animator,
  ArcElement,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Filler,
  Legend,
  LinearScale,
  LineElement,
  PointElement,
} from 'chart.js'
import type { ChartData, ChartOptions, Plugin } from 'chart.js'
import { renderText } from 'chart.js/helpers'
import { memo, useContext, useId, useLayoutEffect, useMemo, useRef } from 'react'
import { Bar, Doughnut, Line } from 'react-chartjs-2'
import { AnalyticsVisible } from './analytics-visibility'
import { ChartNumbers, useChartSelection } from './ChartPoints'
import { money } from './format'
import type { Currency } from './types'
import { prefersReducedMotion } from './ui'
import { cachedNumberFormat } from './utils'

ChartJS.register(ArcElement, BarElement, CategoryScale, Filler, Legend, LinearScale, LineElement, PointElement)

type LineChartProps = {
  kind: 'line'
  moneyMonths?: boolean
  pointLabels?: string[]
  labels: string[]
  values: number[]
  color: string
  fillColor: string
  pointRadius: number
  target: string
  textColor: string
  gridColor: string
  maxTicksLimit: number
  /** Маленькая карточка: только линия, без осей. */
  compact?: boolean
}

type DoughnutChartProps = {
  kind: 'doughnut'
  labels: string[]
  values: number[]
  colors: string[]
  total?: number
  target: string
}

type BarChartProps = {
  kind: 'bar'
  labels: string[]
  values: number[]
  color: string
  target: string
  textColor: string
  gridColor: string
  /** Маленькая карточка: столбики и буквы дней, без шкалы. */
  compact?: boolean
}

type AnalyticsChartProps = (LineChartProps | DoughnutChartProps | BarChartProps) & { currencies?: Currency[] }

type ChartAccessibility = {
  title: string
  description: string
  dimensionLabel: string
}

/** Холст графика с названием и описанием для читалки. */
type ChartMotion = Pick<ChartJS, 'stop' | 'update'>
type ChartCanvas = { ref: (chart?: ChartMotion | null) => void; onClick: React.MouseEventHandler<HTMLCanvasElement>; role: 'img'; 'aria-label': string; 'aria-describedby': string; fallbackContent: string }

/** `reduced` — телефон просит обходиться без анимации. */
type ChartSetup = { canvas: ChartCanvas; reduced: boolean }

// Переходы между наборами данных анимируются коротко; при prefers-reduced-motion графики меняются мгновенно.
function chartAnimation(reduced: boolean) {
  return reduced ? false as const : { duration: 250 }
}

// Точное значение для таблицы читалки; на экране аналитика округляет до целых (format.ts).
// Форматтеры дороги в создании, поэтому один на все числа.
function exactAmount(value: number, currency: string) {
  return `${cachedNumberFormat('ru-RU', { maximumFractionDigits: 4 }).format(value)} ${currency}`
}

function formatCompactNumber(value: number) {
  return cachedNumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}

// В типах Chart.js getMaxOverflow контроллера защищён, а _minPadding — поле, с которым update() разложил график, — не
// объявлен. Это те же значения, которыми пользуется сам update().
type OverflowController = { getMaxOverflow(): number | boolean }

// Chart.js оставляет вокруг области линии поле в половину толщины линии или крайней точки. Считает он его в начале
// update(), до того как перечитает настройки набора: в первом обновлении толщина линии ему ещё не известна (у «Месяца»
// без точек поле 0 вместо 1 px), после смены периода берутся точки прежнего периода (у «Месяца» 6 px от точек «Недели»,
// у «Недели» 1 px от «Месяца»). От поля зависят ширина области и шаг оси X — линия и подписи сдвигаются на доли пикселя,
// у маленькой линии без осей — на целый. На main поле выправляло следующее, лишнее обновление от перерисовки экрана.
// Здесь, если поле законченного обновления разошлось с настоящим, раскладка сразу повторяется — один раз, в том же
// обновлении, до первого кадра.
const settling = new WeakSet<object>()
export const settledLinePadding: Plugin<'line'> = {
  id: 'settledLinePadding',
  afterUpdate(chart, { mode }) {
    // Без этих внутренностей (другая версия Chart.js) плагин молчит, а не раскладывает график дважды на каждое обновление.
    const laidOut = (chart as unknown as { _minPadding?: unknown })._minPadding
    if (settling.has(chart) || !chart.options.layout?.autoPadding || typeof laidOut !== 'number') return
    let overflow = 0
    for (let index = 0; index < chart.data.datasets.length; index++) {
      overflow = Math.max(overflow, +(chart.getDatasetMeta(index).controller as unknown as OverflowController).getMaxOverflow())
    }
    if (overflow === laidOut) return
    settling.add(chart)
    try { chart.update(mode) } finally { settling.delete(chart) }
  },
}

// Chart.js прореживает даты. Показываем и пропущенную дату, убирая только подписи,
// которые на неё наложились бы. Раскладка осей и положение точек остаются прежними.
const selectedDate: Plugin<'line'> = {
  id: 'selectedDate',
  afterDraw(chart) {
    const [active] = chart.getActiveElements()
    const axis = chart.scales.x
    if (!active || !axis.options.display) return
    const ticks = axis.getLabelItems()
    const first = ticks[0]
    const label = chart.data.labels?.[active.index]
    if (!first?.options.translation || typeof label !== 'string') return
    const ctx = chart.ctx
    ctx.save()
    ctx.font = first.font.string
    // На узком экране Chart.js наклоняет даты и выравнивает их по правому краю.
    const align = first.options.textAlign === 'right' ? 1 : .5
    const [firstX, y] = first.options.translation
    const x = active.element.x + firstX - axis.getPixelForTick(0)
    const width = ctx.measureText(label).width
    const left = Math.max(0, Math.min(chart.width - width, x - width * align))
    ctx.clearRect(0, y - 2, chart.width, chart.height - y + 2)
    for (const tick of ticks) {
      if (!tick.options.translation) continue
      const tickWidth = ctx.measureText(String(tick.label)).width
      const tickLeft = tick.options.translation[0] - tickWidth * align
      if (tickLeft + tickWidth + 4 < left || tickLeft > left + width + 4) {
        renderText(ctx, tick.label, 0, tick.textOffset, tick.font, tick.options)
      }
    }
    const color = getComputedStyle(chart.canvas).getPropertyValue('--ink').trim()
    renderText(ctx, label, 0, first.textOffset, first.font, {
      ...first.options, color, translation: [left + width * align, y],
    })
    ctx.restore()
  },
}
const linePlugins = [settledLinePadding, selectedDate]

// Берём готовые дуги Chart.js с теми же цветами, размерами и промежутками.
const dimOtherArcs: Plugin<'doughnut'> = {
  id: 'dimOtherArcs',
  beforeDatasetDraw(chart, { meta }) {
    const [active] = chart.getActiveElements()
    if (!active) return
    const ctx = chart.ctx
    ctx.save()
    for (const arc of meta.data) {
      if (!(arc instanceof ArcElement)) continue
      ctx.globalAlpha = arc === active.element ? 1 : .35
      arc.draw(ctx)
    }
    ctx.restore()
    return false
  },
}
const doughnutPlugins = [dimOtherArcs]

function chartAccessibility(props: AnalyticsChartProps): ChartAccessibility {
  if (props.kind === 'doughnut') {
    const total = props.values.reduce((sum, value) => sum + value, 0)
    return {
      title: `Расходы по категориям в валюте ${props.target}`,
      description: `Кольцевая диаграмма содержит ${props.labels.length} категорий на общую сумму ${exactAmount(total, props.target)}. Точные значения доступны в таблице после графика.`,
      dimensionLabel: 'Категория',
    }
  }

  const values = props.values.length ? props.values : [0]
  const minimum = Math.min(...values)
  const maximum = Math.max(...values)
  const range = minimum === maximum
    ? `Все значения: ${exactAmount(minimum, props.target)}.`
    : `Значения от ${exactAmount(minimum, props.target)} до ${exactAmount(maximum, props.target)}.`

  if (props.kind === 'line') {
    return {
      title: `${props.moneyMonths ? 'Деньги по месяцам' : 'Динамика расходов'} в валюте ${props.target}`,
      description: `Линейный график содержит ${props.labels.length} значений. ${range} Точные значения доступны в таблице после графика.`,
      dimensionLabel: 'Период',
    }
  }

  return {
    title: `Средние расходы по дням недели в валюте ${props.target}`,
    description: `Столбчатая диаграмма содержит ${props.labels.length} значений. ${range} Точные значения доступны в таблице после графика.`,
    dimensionLabel: 'День недели',
  }
}

function ChartDataAlternative({
  descriptionId,
  title,
  description,
  dimensionLabel,
  labels,
  values,
  target,
  amountLabel,
}: ChartAccessibility & {
  descriptionId: string
  labels: string[]
  values: number[]
  target: string
  amountLabel: string
}) {
  return <>
    <p id={descriptionId} className="sr-only">{description}</p>
    <table className="sr-only">
      <caption>{title}. Точные значения</caption>
      <thead><tr><th scope="col">{dimensionLabel}</th><th scope="col">{amountLabel}, {target}</th></tr></thead>
      <tbody>{labels.map((label, index) => <tr key={`${label}-${index}`}><th scope="row">{label}</th><td>{exactAmount(values[index] ?? 0, target)}</td></tr>)}</tbody>
    </table>
  </>
}

// Chart.js отвечает за попадание и подсветку. Сам слушает только изменения размера:
// движение пальца не выбирает точку и не запускает встроенные подсказки.
const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  events: [],
  transitions: { active: { animation: { duration: 0 } } },
  plugins: { legend: { display: false } },
}

// В «Деньгах по месяцам» шкала охватывает изменение суммы. В маленьком виде линия занимает всю высоту.
function moneyScales(values: number[], labels: string[], compact: boolean, color: string, gridColor: string): ChartOptions<'line'>['scales'] {
  const low = Math.min(...values)
  const high = Math.max(...values)
  const unit = 10 ** Math.floor(Math.log10((high - low) / 2 || high || 1))
  const min = Math.max(0, (Math.ceil(low / unit) - 1) * unit)
  const max = Math.max(min + unit, Math.ceil(high / unit) * unit)
  if (compact) return { x: { display: false }, y: { display: false, min: low === high ? min : low, max: low === high ? max : high } }
  const last = labels.length - 1
  // Отступаем от «сейчас» через месяц, чтобы рядом с длинной подписью всегда было место.
  const font = { size: 10 }
  return {
    x: { grid: { display: false }, border: { display: false }, ticks: {
      color, font, autoSkip: false, maxRotation: 0, align: 'inner', padding: 2,
      callback: (_, index) => (last - index) % 2 === 0 ? labels[index] : '',
    } },
    y: { min, max, border: { display: false }, grid: { color: gridColor, drawTicks: false }, ticks: {
      color, font, count: 3, autoSkip: false, padding: 2,
      callback: (value) => cachedNumberFormat('ru-RU', { notation: 'compact', minimumFractionDigits: Number(value) >= 1_000_000 ? 1 : 0,
        maximumFractionDigits: 3 }).format(Number(value)),
    } },
  }
}

// Данные и настройки собираются заново только от своих пропсов. Новый объект на каждый рендер обёртка react-chartjs-2
// принимает за новые данные и зовёт chart.update(), а Chart.js на каждый такой вызов заново запускает анимацию.
function LineChart({ labels, values, moneyMonths, color, fillColor, pointRadius, target, textColor, gridColor, maxTicksLimit, compact, canvas, reduced }: LineChartProps & ChartSetup) {
  const data = useMemo<ChartData<'line'>>(() => ({ labels, datasets: [{
    data: values, borderColor: color, backgroundColor: fillColor, fill: true, pointRadius, pointBackgroundColor: color,
    borderWidth: 2, ...(moneyMonths ? { tension: 0, pointBorderWidth: 0 } : { tension: .38 }),
  }] }), [labels, values, color, fillColor, pointRadius, moneyMonths])
  const options = useMemo<ChartOptions<'line'>>(() => ({
    ...chartOptions,
    animation: chartAnimation(reduced),
    layout: moneyMonths ? { padding: { top: compact ? 6 : 16, right: 4, bottom: compact ? 4 : 0, left: compact ? 4 : 0 } } : {},
    scales: moneyMonths ? moneyScales(values, labels, !!compact, textColor, gridColor)
      : compact ? { x: { display: false }, y: { display: false, beginAtZero: true } } : {
      x: { grid: { display: false }, ticks: { maxTicksLimit, color: textColor } },
      y: {
        beginAtZero: true,
        border: { display: false },
        grid: { color: gridColor },
        ticks: { color: textColor, maxTicksLimit: 4, callback: (value) => formatCompactNumber(Number(value)) },
      },
    },
  }), [reduced, target, compact, maxTicksLimit, textColor, gridColor, moneyMonths, values, labels])
  return <Line data={data} options={options} plugins={linePlugins} {...canvas}/>
}

function DoughnutChart({ labels, values, colors, target, canvas, reduced }: DoughnutChartProps & ChartSetup) {
  const data = useMemo<ChartData<'doughnut'>>(() => ({
    labels,
    datasets: [{
      data: values, backgroundColor: colors, borderWidth: 0, spacing: 3,
      borderAlign: 'inner', hoverBorderWidth: 0, hoverBackgroundColor: colors,
    }],
  }), [labels, values, colors])
  const options = useMemo<ChartOptions<'doughnut'>>(() => ({
    ...chartOptions,
    animation: chartAnimation(reduced),
    cutout: '72%',
  }), [reduced, target])
  return <Doughnut data={data} options={options} plugins={doughnutPlugins} {...canvas}/>
}

function BarChart({ labels, values, color, target, textColor, gridColor, compact, canvas, reduced }: BarChartProps & ChartSetup) {
  const data = useMemo<ChartData<'bar'>>(() => ({ labels, datasets: [{ data: values, backgroundColor: color, borderRadius: 6, borderSkipped: false }] }), [labels, values, color])
  const options = useMemo<ChartOptions<'bar'>>(() => ({
    ...chartOptions,
    animation: chartAnimation(reduced),
    scales: {
      x: { grid: { display: false }, border: { display: !compact }, ticks: { color: textColor, ...(compact ? { font: { size: 10 }, padding: 0 } : {}) } },
      y: compact ? { display: false, beginAtZero: true } : {
        beginAtZero: true,
        border: { display: false },
        grid: { color: gridColor },
        ticks: { color: textColor, maxTicksLimit: 4, callback: (value) => formatCompactNumber(Number(value)) },
      },
    },
  }), [reduced, target, compact, textColor, gridColor])
  return <Bar data={data} options={options} {...canvas}/>
}

type ChartHit = { id: number; target: HTMLCanvasElement; chart: ChartJS; x: number; y: number }
const weekdays = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']

function barSelectionStyle({ chart, id, x, y }: ChartHit, compact = false) {
  const pad = 8
  const points = chart.getDatasetMeta(0).data
  const point = points[id]
  if (!(point instanceof BarElement)) return
  // Под буквами на холсте уже есть около 2 px в маленькой карточке и 5 px в большой.
  const bar = point.getProps(['width', 'y'], true)
  const paddedWidth = bar.width + 2 * pad
  const width = compact ? Math.min(paddedWidth, chart.chartArea.width / points.length) : paddedWidth
  return { left: x - width / 2, width, top: (bar.y ?? y) - pad, bottom: (compact ? 2 : 5) - pad }
}

function chartNumbers(props: AnalyticsChartProps, hit: ChartHit) {
  const { values, labels, target, currencies = [] } = props
  const value = values[hit.id]
  if (value === undefined) return null
  const decimals = currencies.find((item) => item.code === target)?.decimals ?? 2
  const amount = money(Math.round(value * 10 ** decimals), target, currencies)
  const name = props.kind === 'bar' ? 'В среднем' : props.kind === 'line' && props.moneyMonths ? 'Всего' : 'Ушло'
  const rows: [string, string][] = [[name, amount]]
  if (props.kind === 'doughnut') {
    const total = props.total ?? values.reduce((sum, item) => sum + item, 0)
    rows.push(['Доля', `${Math.round(value / total * 100)}%`])
  }
  const label = props.kind === 'bar' ? weekdays[hit.id] : props.kind === 'line' ? props.pointLabels?.[hit.id] : undefined
  return <ChartNumbers label={label ?? labels[hit.id]} values={rows} anchor={hit}
    right={props.kind !== 'doughnut' && hit.x < hit.chart.width / 2}/>
}

// При уходе завершаем только ещё идущую анимацию. Один stop оставил бы на холсте промежуточные числа.
function FinishAnimation({ chart }: { chart: React.RefObject<ChartMotion | null> }) {
  const visible = useContext(AnalyticsVisible)
  useLayoutEffect(() => {
    const active = chart.current
    if (!visible && active && animator.running(active)) {
      active.stop()
      active.update('none')
    }
  }, [visible, chart])
  return null
}

function AnalyticsChart({ props, visible }: { props: AnalyticsChartProps; visible: boolean }) {
  const chart = useRef<ChartMotion | null>(null)
  const { selected, toggle } = useChartSelection<ChartHit>()
  useLayoutEffect(() => {
    if (!selected) return
    const { chart, id } = selected
    chart.setActiveElements([{ datasetIndex: 0, index: id }])
    chart.draw()
    return () => {
      chart.setActiveElements([])
      chart.draw()
    }
  }, [selected])
  const descriptionId = useId()
  const accessibility = chartAccessibility(props)
  const canvas: ChartCanvas = {
    ref: (instance) => { chart.current = instance ?? null },
    onClick(event) {
      const target = event.currentTarget
      const chart = ChartJS.getChart(target)
      if (!chart) return
      // Для дней учитываем весь холст, включая подписи обеих осей. У круга центр пуст.
      const mode = props.kind === 'doughnut' ? { intersect: true } : { axis: 'x', intersect: false, includeInvisible: true }
      const [hit] = chart.getElementsAtEventForMode(event.nativeEvent, 'nearest', mode, false)
      if (!hit) return toggle(null)
      const { x, y } = hit.element.getProps(['x', 'y'], props.kind === 'line')
      toggle({ id: hit.index, target, chart, x, y })
    },
    role: 'img',
    'aria-label': accessibility.title,
    'aria-describedby': descriptionId,
    fallbackContent: `${accessibility.title}. ${accessibility.description}`,
  }
  const reduced = !visible || prefersReducedMotion()
  const dataAlternative = <ChartDataAlternative
    {...accessibility}
    descriptionId={descriptionId}
    labels={props.kind === 'line' && props.moneyMonths ? props.pointLabels ?? props.labels : props.labels}
    amountLabel={props.kind === 'line' && props.moneyMonths ? 'Всего' : 'Расходы'}
    values={props.values}
    target={props.target}
  />

  return <>
    {selected && props.kind === 'bar' && <div className="chart-selection" aria-hidden="true"
      style={barSelectionStyle(selected, props.compact)}/>}
    {props.kind === 'line' ? <LineChart {...props} canvas={canvas} reduced={reduced}/>
      : props.kind === 'doughnut' ? <DoughnutChart {...props} canvas={canvas} reduced={reduced}/>
      : <BarChart {...props} canvas={canvas} reduced={reduced}/>}
    {selected && props.kind === 'line' && <span className="chart-day" aria-hidden="true"
      style={{ left: selected.x, top: selected.y, height: selected.chart.chartArea.bottom - selected.y, color: props.color }}/>}
    <FinishAnimation chart={chart}/>
    {dataAlternative}
    {selected && chartNumbers(props, selected)}
  </>
}

// Экран аналитики перерисовывается часто и каждый раз собирает подписи и суммы в новые массивы. Массивы поэтому
// сравниваются по значениям, остальное — строго: график рисуется и обновляется от новых чисел, цвета, валюты, а не
// от нового массива с теми же числами.
function sameChart(previous: AnalyticsChartProps, next: AnalyticsChartProps) {
  if (previous === next) return true
  const before: Record<string, unknown> = previous
  const after: Record<string, unknown> = next
  const keys = Object.keys(after)
  return keys.length === Object.keys(before).length && keys.every((key) => {
    const left = before[key]
    const right = after[key]
    return Array.isArray(left) && Array.isArray(right)
      ? left.length === right.length && left.every((item, index) => Object.is(item, right[index]))
      : Object.is(left, right)
  })
}

// Движение выбираем при смене данных. Сам переход к готовому графику не
// должен менять options и запускать ещё один chart.update().
const Plot = memo(AnalyticsChart, (before, after) => sameChart(before.props, after.props))

export default function Chart(props: AnalyticsChartProps) {
  return <Plot props={props} visible={useContext(AnalyticsVisible)}/>
}
