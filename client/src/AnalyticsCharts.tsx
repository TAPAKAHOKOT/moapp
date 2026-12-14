import {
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
import { memo, useId, useLayoutEffect, useMemo } from 'react'
import { Bar, Doughnut, Line } from 'react-chartjs-2'
import { ChartNumbers, useChartSelection } from './ChartPoints'
import { money } from './format'
import type { Currency } from './types'
import { prefersReducedMotion } from './ui'
import { cachedNumberFormat } from './utils'

ChartJS.register(ArcElement, BarElement, CategoryScale, Filler, Legend, LinearScale, LineElement, PointElement)

type LineChartProps = {
  kind: 'line'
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
type ChartCanvas = { onClick: React.MouseEventHandler<HTMLCanvasElement>; role: 'img'; 'aria-label': string; 'aria-describedby': string; fallbackContent: string }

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
const linePlugins = [settledLinePadding]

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
      title: `Динамика расходов в валюте ${props.target}`,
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
}: ChartAccessibility & {
  descriptionId: string
  labels: string[]
  values: number[]
  target: string
}) {
  return <>
    <p id={descriptionId} className="sr-only">{description}</p>
    <table className="sr-only">
      <caption>{title}. Точные значения</caption>
      <thead><tr><th scope="col">{dimensionLabel}</th><th scope="col">Расходы, {target}</th></tr></thead>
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

// Данные и настройки собираются заново только от своих пропсов. Новый объект на каждый рендер обёртка react-chartjs-2
// принимает за новые данные и зовёт chart.update(), а Chart.js на каждый такой вызов заново запускает анимацию.
function LineChart({ labels, values, color, fillColor, pointRadius, target, textColor, gridColor, maxTicksLimit, compact, canvas, reduced }: LineChartProps & ChartSetup) {
  const data = useMemo<ChartData<'line'>>(() => ({ labels, datasets: [{ data: values, borderColor: color, backgroundColor: fillColor, fill: true, tension: .38, pointRadius, pointBackgroundColor: color, borderWidth: 2 }] }), [labels, values, color, fillColor, pointRadius])
  const options = useMemo<ChartOptions<'line'>>(() => ({
    ...chartOptions,
    animation: chartAnimation(reduced),
    scales: compact ? { x: { display: false }, y: { display: false, beginAtZero: true } } : {
      x: { grid: { display: false }, ticks: { maxTicksLimit, color: textColor } },
      y: {
        beginAtZero: true,
        border: { display: false },
        grid: { color: gridColor },
        ticks: { color: textColor, maxTicksLimit: 4, callback: (value) => formatCompactNumber(Number(value)) },
      },
    },
  }), [reduced, target, compact, maxTicksLimit, textColor, gridColor])
  return <Line data={data} options={options} plugins={linePlugins} {...canvas}/>
}

function DoughnutChart({ labels, values, colors, target, canvas, reduced }: DoughnutChartProps & ChartSetup) {
  const data = useMemo<ChartData<'doughnut'>>(() => ({
    labels,
    datasets: [{
      data: values, backgroundColor: colors, borderWidth: 0, spacing: 3,
      borderAlign: 'inner', hoverBorderWidth: 2,
      hoverBorderColor: ({ chart }) => getComputedStyle(chart.canvas).getPropertyValue('--accent-muted'),
    }],
  }), [labels, values, colors])
  const options = useMemo<ChartOptions<'doughnut'>>(() => ({
    ...chartOptions,
    animation: chartAnimation(reduced),
    cutout: '72%',
  }), [reduced, target])
  return <Doughnut data={data} options={options} {...canvas}/>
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

function selectionStyle({ chart, id, x, y }: ChartHit, compact = false) {
  const pad = 8
  const points = chart.getDatasetMeta(0).data
  const point = points[id]
  if (point instanceof BarElement) {
    // Под буквами на холсте уже есть около 2 px в маленькой карточке и 5 px в большой.
    const bar = point.getProps(['width', 'y'], true)
    const paddedWidth = bar.width + 2 * pad
    const width = compact ? Math.min(paddedWidth, chart.chartArea.width / points.length) : paddedWidth
    return { left: x - width / 2, width, top: (bar.y ?? y) - pad, bottom: (compact ? 2 : 5) - pad }
  }

  // На линии даты подписаны через несколько точек. Оставляем ряд подписей за рамкой.
  const area = chart.chartArea
  const margin = PointElement.defaults.hoverRadius + pad
  const step = points.length > 1 ? area.width / (points.length - 1) : 0
  const half = Math.max(margin, step / 2)
  // У первой точки слева до цифр оси Y всего 11 px.
  return {
    left: Math.max(x - half, area.left - (compact ? pad : 10)),
    right: chart.width - Math.min(x + half, area.right + (compact ? pad : margin)),
    top: compact ? -pad : Math.min(0, y - margin),
    bottom: compact ? -pad : chart.height - Math.max(area.bottom, y + margin),
  }
}

function chartNumbers(props: AnalyticsChartProps, hit: ChartHit) {
  const { values, labels, target, currencies = [] } = props
  const value = values[hit.id]
  if (value === undefined) return null
  const decimals = currencies.find((item) => item.code === target)?.decimals ?? 2
  const amount = money(Math.round(value * 10 ** decimals), target, currencies)
  const rows: [string, string][] = [[props.kind === 'bar' ? 'В среднем' : 'Ушло', amount]]
  if (props.kind === 'doughnut') {
    const total = props.total ?? values.reduce((sum, item) => sum + item, 0)
    rows.push(['Доля', `${Math.round(value / total * 100)}%`])
  }
  const label = props.kind === 'bar' ? weekdays[hit.id] : props.kind === 'line' ? props.pointLabels?.[hit.id] : undefined
  return <ChartNumbers label={label ?? labels[hit.id]} values={rows} anchor={hit}
    right={props.kind !== 'doughnut' && hit.x < hit.chart.width / 2}/>
}

function AnalyticsChart(props: AnalyticsChartProps) {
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
    onClick(event) {
      const target = event.currentTarget
      const chart = ChartJS.getChart(target)
      if (!chart) return
      // Для дней учитываем весь холст, включая подписи обеих осей. У круга центр пуст.
      const mode = props.kind === 'doughnut' ? { intersect: true } : { axis: 'x', intersect: false, includeInvisible: true }
      const [hit] = chart.getElementsAtEventForMode(event.nativeEvent, 'nearest', mode, false)
      toggle(hit ? { id: hit.index, target, chart, x: hit.element.x, y: hit.element.y } : null)
    },
    role: 'img',
    'aria-label': accessibility.title,
    'aria-describedby': descriptionId,
    fallbackContent: `${accessibility.title}. ${accessibility.description}`,
  }
  const reduced = prefersReducedMotion()
  const dataAlternative = <ChartDataAlternative
    {...accessibility}
    descriptionId={descriptionId}
    labels={props.labels}
    values={props.values}
    target={props.target}
  />

  return <>
    {selected && props.kind !== 'doughnut' && <div className="chart-selection" aria-hidden="true"
      style={selectionStyle(selected, props.compact)}/>}
    {props.kind === 'line' ? <LineChart {...props} canvas={canvas} reduced={reduced}/>
      : props.kind === 'doughnut' ? <DoughnutChart {...props} canvas={canvas} reduced={reduced}/>
      : <BarChart {...props} canvas={canvas} reduced={reduced}/>}
    {dataAlternative}
    {selected && chartNumbers(props, selected)}
  </>
}

// Экран аналитики перерисовывается часто и каждый раз собирает подписи и суммы в новые массивы. Массивы поэтому
// сравниваются по значениям, остальное — строго: график рисуется и обновляется от новых чисел, цвета, валюты, а не
// от нового массива с теми же числами.
function sameChart(previous: AnalyticsChartProps, next: AnalyticsChartProps) {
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

export default memo(AnalyticsChart, sameChart)
