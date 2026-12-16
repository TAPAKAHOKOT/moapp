import { LoansCard } from './Loans'
import { countsInTotals } from '../../../server/src/shared/debts'
import { Suspense, lazy, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { WorkspaceApiError as ApiError, getAnalytics, readReport, saveMemberSettings } from '../workspace-api'
import { AnalyticsVisible } from '../analytics-visibility'
import { patchSettings } from '../settings'
import type { SettingsPatch } from '../settings'
import type { Accent, AccountSettings, AnalyticsData, AnalyticsPeriod, AnalyticsRange, BlockLayout, Expense, Income, IncomeCategory, Tag } from '../types'
import { accentInfo, chartColors } from '../appearance'
import { appTimeZone, cachedNumberFormat, convertExpense, countCalendarWeekdays, hasRate, localDateKey, monthDateRange, shiftDateKey, startOfWeekDateKey, weekDateRange, weekdayFromDateKey, workspaceCurrency } from '../utils'
import { expenseTagNames } from '../history'
import { BREAKDOWN_REST, breakdownColors, categoryBreakdown, expenseGroupKeys } from '../breakdown'
import { CategoryMark, ChevronIcon, CurrencySheet, DragList, EditBlock, GlideSlot, RemoveBadge, animateFrames, keepLeaving, prefersReducedMotion, tap, useFlip, useHold } from '../ui'
import type { Theme } from '../ui'
import { formatAnalyticsAmount, formatCompactNumber, formatDateRange, formatShortDate, formatWeekRange, money, pluralRu } from '../format'
import type { Bootstrap } from '../format'
import { hideBlock, isShown, isSmall, readyBlocks, reorderBlocks, screenBlocks, showBlock, toBlockLayout, toggleSize } from '../screen-blocks'
import type { BlockScreen, Blocks } from '../screen-blocks'
import { CalendarSheet } from './History'
import { ChartNumbers, useChartSelection } from '../ChartPoints'
import { BalanceCard, useBalance, useBalanceReport, useQueuedChanges } from './AnalyticsBalance'
import { balancePeriod, inMonth, monthOf, shortMonth, yearPeriod } from '../balance'
import { changeTone, formatChange, formatCompactChange, formatDayMonth, moneyMonths } from '../places'
import { currentMonth, goalMonths, monthPlan, sharedMonth, splitFromMonth, tempo, weekFromMonth } from '../money-math'
import { weekCaption } from './Week'
import { GoalSheet } from './Goal'
import { IncomesCard } from './AnalyticsIncomes'
import { YearCard } from './AnalyticsYear'
import { SplitCard } from './AnalyticsSplit'
import { MoneyCard, MoneySheets } from './Money'
import type { MoneySheet } from './Money'

export const AnalyticsChart = lazy(() => import('../AnalyticsCharts'))

export { keepLeaving }

export type { AnalyticsPeriod }

// Вкладка не размонтируется, пока открыто пространство, поэтому она не должна перерисовываться от чужих изменений
// состояния приложения — только от своих данных и колбэков (все они стабильны у родителя).
export const AnalyticsView = memo(function AnalyticsView({ userId, workspaceId, bootstrap, setBootstrap = () => {}, theme, accent = 'sage', online, timeZone = appTimeZone(), today = localDateKey(new Date(), timeZone), blocks, period: savedPeriod, range: savedRange, editing = false, onEditScreen = () => {}, onScreensChange = () => {}, onNewIncome, checkDay, refreshPending }: { refreshPending?: () => void; userId: string; workspaceId: string; bootstrap: Bootstrap; setBootstrap?: React.Dispatch<React.SetStateAction<Bootstrap>>; theme: Theme; accent?: Accent; online: boolean; timeZone?: string
  /** Сегодняшний день по календарю телефона. Его ведёт приложение: мемоизированный экран сам после полуночи не
   *  перерисуется, и без этого «Текущая неделя» осталась бы вчерашней. */
  today?: string
  onNewIncome?: () => void
  /** Какие карточки человек оставил и в каком порядке, неделя, месяц или свои даты — всё это помнит аккаунт.
   *  Карточки он убирает, возвращает и переставляет сам, в режиме «Настройка экрана» (`editing`). */
  blocks?: BlockLayout; period?: AnalyticsPeriod; range?: AnalyticsRange; editing?: boolean; onEditScreen?: (screen: BlockScreen, how?: 'hold' | 'tap') => void; onScreensChange?: (patch: SettingsPatch<AccountSettings>) => void
  /** Для «Денег»: сверить календарь приложения с часами телефона (Money.tsx). */
  checkDay?: () => void }) {
  // Валюта аналитики — выбранная человеком (её помнит аккаунт), а пока он не выбирал, валюта пространства,
  // в том числе после её смены в настройках.
  const target = bootstrap.settings?.analyticsCurrency || workspaceCurrency(bootstrap)
  // Неделю, месяц или свои даты аналитика открывает такими, какими их оставили, в том числе на другом устройстве.
  const [periodChoice, setPeriodChoice] = useState<AnalyticsPeriod>(savedPeriod ?? 'week')
  useEffect(() => { if (savedPeriod) setPeriodChoice(savedPeriod) }, [savedPeriod])
  const [range, setRange] = useState<AnalyticsRange | null>(savedRange ?? null)
  useEffect(() => { if (savedRange) setRange(savedRange) }, [savedRange])
  const period: AnalyticsPeriod = periodChoice === 'range' && !range ? 'week' : periodChoice
  const [rangeSheet, setRangeSheet] = useState(false)
  // «Даты» открывают запомненные даты, а пока их нет — календарь. Нажатие на уже выбранные «Даты» тоже открывает
  // календарь: так даты меняют.
  const setPeriod = (next: AnalyticsPeriod) => {
    if (next === 'range' && (!range || period === 'range')) { tap(4); setRangeSheet(true); return }
    setPeriodChoice(next)
    if (next !== (savedPeriod ?? 'week')) onScreensChange({ analyticsPeriod: next })
  }
  const pickRange = (from: string, to: string) => {
    const next = { from, to }
    setRangeSheet(false); setRange(next); setPeriodChoice('range')
    onScreensChange({ analyticsPeriod: 'range', analyticsRange: next })
  }
  // Стрелки листают свои даты отрезками той же длины: перед «3–17 сент.» — 15 дней до них.
  const shiftRange = (direction: number) => {
    if (!range) return
    const offset = spanDays(range.from, range.to) * direction
    const next = { from: shiftDateKey(range.from, offset), to: shiftDateKey(range.to, offset) }
    setRange(next)
    onScreensChange({ analyticsRange: next })
  }
  // Ждущая карточка встаёт сама, когда ей есть что показать в этом пространстве (screen-blocks.ts).
  const readyCards = useMemo(() => readyBlocks('analytics', bootstrap, today), [bootstrap, today])
  const analyticsBlocks = useMemo(() => screenBlocks('analytics', blocks, readyCards), [blocks, readyCards])
  // Шторка «Денег» живёт выше карточки: карточка сама уходит в пунктир (пропало последнее место) — открытая шторка с тем,
  // что в неё ввели, остаётся. Явно убранная карточка (здесь или на другом телефоне) и другое пространство закрывают её
  // насовсем, и её сохранение останавливается (Money.tsx).
  const [moneySheet, setMoneySheet] = useState<{ workspaceId: string; sheet: MoneySheet } | null>(null)
  const moneyKept = isShown(analyticsBlocks, 'money') || analyticsBlocks.undecided.includes('money')
  const openMoney = moneyKept && moneySheet?.workspaceId === workspaceId ? moneySheet.sheet : null
  useEffect(() => { if (moneySheet && !openMoney) setMoneySheet(null) }, [moneySheet, openMoney])
  const showMoneySheet = (sheet: MoneySheet | null) => setMoneySheet(sheet && { workspaceId, sheet })
  const pageRef = useRef<HTMLElement | null>(null)
  // Свёрнутые карточки стоят сразу под шапкой, поэтому настройка открывается с начала страницы.
  useEffect(() => {
    if (!editing) return
    const slot = pageRef.current?.closest<HTMLElement>('.page-slot')
    if (slot) slot.scrollTop = 0
  }, [editing])
  const [weekOffset, setWeekOffset] = useState(0)
  const [monthOffset, setMonthOffset] = useState(0)
  // Фокус на категории: тап по строке легенды сужает всё выше до неё и раскрывает её записи, второй тап возвращает всё.
  // Отдельного селекта нет — легенда и есть список категорий. Фокус живёт только до перезахода: сохранённый фильтр удивлял бы.
  const [focusedCategoryId,setFocusedCategoryId]=useState<string|null>(null)
  // Фокус на теге работает так же и вместе с фокусом на категории: «Подписки · #впн». UNTAGGED — записи без тегов.
  const [focusedTagId,setFocusedTagId]=useState<string|null>(null)
  const [allTagDetails,setAllTagDetails]=useState(false)
  const [currencySheet, setCurrencySheet] = useState(false)
  const [allDetails,setAllDetails]=useState(false)
  // Доля внутри раскрытой категории: тап по ней оставляет в списке только её записи, второй тап — все.
  const [groupKey,setGroupKey]=useState<string|null>(null)
  const [rateInfo,setRateInfo]=useState(false)
  const [retryEpoch,setRetryEpoch]=useState(0)
  const selectedWeek=weekDateRange(today,weekOffset)
  const selectedMonth=monthDateRange(today,monthOffset)
  // Фокус живёт в легенде большой карточки: убрали карточку или сделали маленькой — фокус не действует, иначе итог
  // сужался бы без видимой причины.
  const categoriesShown=isShown(analyticsBlocks,'categories')&&!isSmall(analyticsBlocks,'categories')
  const tagsShown=isShown(analyticsBlocks,'tags')&&!isSmall(analyticsBlocks,'tags')
  const categoryId=categoriesShown&&focusedCategoryId&&bootstrap.categories.some((category)=>category.id===focusedCategoryId)?focusedCategoryId:null
  const tagId=tagsShown&&(focusedTagId===UNTAGGED||focusedTagId&&(bootstrap.tags??[]).some((tag)=>tag.id===focusedTagId))?focusedTagId:null
  const selectedRange=period==='week'?selectedWeek:period==='month'?selectedMonth:range??selectedWeek
  const from=selectedRange.from
  // График обрывается на сегодняшнем дне: ещё не наступившие дни — не нули. От дат целиком в будущем остаётся их первый день.
  const analyticsTo=selectedRange.to<=today?selectedRange.to:from>today?from:today
  const periodDays=spanDays(from,analyticsTo)
  const periodLength=spanDays(from,selectedRange.to)
  // Сравнение с прошлым периодом — за те же дни, пока текущий период не закончился; и для недели, и для месяца.
  // Свои даты сравниваются с таким же числом дней прямо перед ними.
  const partial=analyticsTo<selectedRange.to
  const previousRange=period==='week'?weekDateRange(today,weekOffset-1):period==='month'?monthDateRange(today,monthOffset-1):{from:shiftDateKey(from,-periodLength),to:shiftDateKey(from,-1)}
  const previousSameDays=shiftDateKey(previousRange.from,periodDays-1)
  const previousFrom=period==='range'?shiftDateKey(from,-periodDays):previousRange.from
  const previousTo=period==='range'?previousRange.to:partial&&previousSameDays<previousRange.to?previousSameDays:previousRange.to
  // Расчёт опирается только на расходы, курсы и справочники пространства. Рядом в тех же данных лежат личные
  // настройки — фильтры «Истории», последняя валюта, — и их смена не должна заново проходить по всем расходам.
  const source=useMemo<AnalyticsSource>(()=>({expenses:bootstrap.expenses,categories:bootstrap.categories,tags:bootstrap.tags,currencies:bootstrap.currencies,rates:bootstrap.rates}),[bootstrap.expenses,bootstrap.categories,bootstrap.tags,bootstrap.currencies,bootstrap.rates])
  // После возврата IndexedDB и сервер отдают новые объекты. Для отчётов важны сами курсы.
  const { rates } = bootstrap
  const latestRates = useMemo(() => JSON.stringify([rates.base, rates.date, sortedRates(rates.ratesToRsd)]), [rates])
  const onPhoneFrom = bootstrap.olderExpenses && bootstrap.expensesSince ? bootstrap.expensesSince : null
  // Отметка обязательной категории, в отличие от переименования, отчёты о расходах не меняет.
  const labels = useMemo(() => JSON.stringify([bootstrap.categories, bootstrap.tags ?? []].map((list) =>
    list.map(({ id, name, color }) => [id, name, color]))), [bootstrap.categories, bootstrap.tags])
  const cache = useMemo(() => new Map<string, AnalyticsData>(), [userId, workspaceId, latestRates, labels])
  const revisions = useMemo(() => {
    if (!online) return null
    const current: Expense[] = [], previous: Expense[] = []
    for (const expense of source.expenses) {
      if (!countsInTotals(expense) || expense.deletedAt || expense.voidedAt || (categoryId && categoryId !== expense.categoryId)) continue
      const date = localDateKey(expense.occurredAt, timeZone)
      const list = date >= from && date <= analyticsTo ? current : date >= previousFrom && date <= previousTo ? previous : null
      if (list && hasTag(expense, tagId, source.tags ?? [])) list.push(expense)
    }
    return { current: expensesRevision(current, true), previous: expensesRevision(previous, true) }
  }, [online, source.expenses, source.tags, timeZone, categoryId, tagId, from, analyticsTo, previousFrom, previousTo])
  const report = { cache, workspaceId, target, timeZone, categoryId, tagId, online, retryEpoch,
    daily: rates.daily, onPhoneFrom, serverTime: bootstrap.serverTime }
  const current = useExpenseReport(report, from, analyticsTo, revisions?.current)
  const previous = useExpenseReport(report, previousFrom, previousTo, revisions?.previous)
  const analyticsError = current.error ?? previous.error
  const analyticsOffline = !online || Boolean(analyticsError)
  const analyticsLoading = current.loading || previous.loading
  const data = useMemo(() => current.data ?? fallbackAnalytics(source, target, from, analyticsTo, categoryId, tagId, timeZone),
    [current.data, source, target, from, analyticsTo, categoryId, tagId, timeZone])
  const previousTotalMinor = useMemo(() => previous.data?.totalMinor ?? expenseTotal(source, target, previousFrom, previousTo, categoryId, tagId, timeZone),
    [previous.data, source, target, previousFrom, previousTo, categoryId, tagId, timeZone])
  const decimals=bootstrap.currencies.find((currency)=>currency.code===target)?.decimals??2
  const divisor=10**decimals
  const days=useMemo(()=>Array.from({length:periodDays},(_,index)=>shiftDateKey(from,index)),[from,periodDays])
  const dailyMap=new Map(data.daily.map((point)=>[point.date,point.amountMinor/divisor]))
  const byDay=days.map((date)=>dailyMap.get(date)||0)
  const byCategory=data.categories.filter((item)=>item.amountMinor>0).map((item)=>({...item,value:item.amountMinor/divisor}))
  useEffect(()=>{setAllDetails(false);setAllTagDetails(false);setGroupKey(null)},[period,from,categoryId,tagId])
  // Записи периода под обоими фокусами — из них раскрываются и категория, и тег, и из них же «Крупные траты».
  // Без фокуса и без этой карточки они не нужны, и лишнего прохода по всем расходам нет.
  const topShown=isShown(analyticsBlocks,'top')
  const focusedDetails=useMemo(()=>{
    const rows: ExpenseDetail[]=[]
    if (!categoryId && !tagId && !topShown) return rows
    for (const expense of bootstrap.expenses) {
      if (!countsInTotals(expense) || expense.deletedAt || expense.voidedAt || (categoryId && expense.categoryId!==categoryId)) continue
      const parts=tagParts(expense,tagId,bootstrap.tags??[])
      if (!parts) continue
      const date=localDateKey(expense.occurredAt,timeZone)
      if (date>=from && date<=analyticsTo) rows.push({expense,date,parts})
    }
    return rows.sort((left,right)=>right.expense.occurredAt.localeCompare(left.expense.occurredAt))
  },[bootstrap.expenses,bootstrap.tags,categoryId,tagId,from,analyticsTo,topShown,timeZone])
  const categoryDetails=categoryId?focusedDetails:[]
  const tagDetails=tagId?focusedDetails:[]
  const byTag=(data.tags??[]).filter((item)=>item.amountMinor>0).map((item)=>({...item,id:item.tagId??UNTAGGED,label:item.tagId?`#${item.name}`:'Без тега',value:item.amountMinor/divisor})).sort((left,right)=>Number(!left.tagId)-Number(!right.tagId))
  // Графики — в своём цвете человека; теги без цвета получают его оттенки.
  const chart=chartColors(accent,theme)
  const tagShades=breakdownColors(chart.line,byTag.filter((item)=>item.tagId).map((item)=>({key:item.id})))
  const tagColors=byTag.map((item)=>item.tagId?item.color||tagShades[byTag.filter((other)=>other.tagId).indexOf(item)]:'#a9afa5')
  const showTags=Boolean(tagId||byTag.some((item)=>item.tagId))
  const focusedColor=categoryId?bootstrap.categories.find((category)=>category.id===categoryId)?.color||'#a9afa5':'#a9afa5'
  // При выбранном теге доля уже определена. Повторно делить её по всем тегам покупки нельзя.
  const breakdown=useMemo(()=>categoryBreakdown(tagId && tagId!==UNTAGGED ? [] : categoryDetails.filter(({expense,date})=>hasRate(bootstrap.rates,expense.currency,target,date)).map(({expense,date})=>({expense,value:convertExpense(expense,target,bootstrap.currencies,bootstrap.rates,date)})),bootstrap.tags??[]),[categoryDetails,bootstrap.rates,bootstrap.currencies,bootstrap.tags,target,tagId])
  // Одна доля из одной записи повторяет саму запись — такую разбивку не показываем. «#кофе · 2 — 100%» уже говорит, на что ушли деньги.
  const groups=breakdown.groups.length>1||breakdown.groups[0]?.count>1?breakdown.groups:[]
  const groupColors=breakdownColors(focusedColor,groups)
  const groupTotal=groups.reduce((sum,group)=>sum+group.value,0)
  const activeGroup=groups.some((group)=>group.key===groupKey)?groupKey:null
  const inGroup=(expense:Expense)=>{if(!activeGroup)return true;const keys=expenseGroupKeys(expense,bootstrap.tags??[]).map((item)=>item.key);return activeGroup===BREAKDOWN_REST?keys.some((key)=>breakdown.rest.includes(key)):keys.includes(activeGroup)}
  const pickGroup=(key:string)=>{tap(4);setAllDetails(false);setGroupKey((current)=>current===key?null:key)}
  const donut=groups.length?groups.map((group,index)=>({name:group.label,value:group.value,color:groupColors[index]})):byCategory.map((x)=>({name:x.name,value:x.value,color:x.color||'#a9afa5'}))
  // Запись подписана тегом — своим словом. Название продавца из выписки карты («OPENAI *CHATGPT SUBSCR») —
  // подпись на крайний случай: она годится, только когда своего слова у записи нет.
  const detailCaption=(expense:Expense)=>{const names=expenseTagNames(expense,bootstrap.tags??[]);if(names.length)return ` · ${names.map((name)=>`#${name}`).join(' ')}`;return expense.note?` · ${expense.note}`:''}
  // В теге запись подписана категорией — тег и так известен; остальные теги и продавец помогают узнать запись.
  const tagCaption=(expense:Expense)=>{const others=expenseTagNames(expense,bootstrap.tags??[]).filter((name)=>tagId===UNTAGGED||(bootstrap.tags??[]).find((tag)=>tag.id===tagId)?.name!==name);return ` · ${[categoryName(expense.categoryId),others.map((name)=>`#${name}`).join(' '),others.length?'':expense.note??''].filter(Boolean).join(' · ')}`}
  const serverWeekdays=new Map(data.weekdays.map((point)=>[point.weekday,point.amountMinor/divisor]))
  const weekdayCounts=countCalendarWeekdays(from,analyticsTo)
  const weekdays=[1,2,3,4,5,6,0].map((day)=>Math.round((serverWeekdays.get(day)||0)/(weekdayCounts[day]||1)))
  const total=data.totalMinor/divisor
  const previousTotal=(previousTotalMinor??0)/divisor
  const elapsedDays=Math.max(1,periodDays)
  const weekRange=formatWeekRange(selectedWeek.from,selectedWeek.to)
  const monthLabel=new Date(`${selectedMonth.from}T12:00:00Z`).toLocaleDateString('ru-RU',{timeZone:'UTC',month:'long',year:'numeric'})
  const rangeLabel=formatDateRange(from,selectedRange.to)
  const focusedTagLabel=tagId?tagId===UNTAGGED?'Без тега':`#${(bootstrap.tags??[]).find((tag)=>tag.id===tagId)?.name}`:null
  const focusedName=[categoryId?bootstrap.categories.find((category)=>category.id===categoryId)?.name:null,focusedTagLabel].filter(Boolean).join(' · ')||null
  const categoryName=(id:string)=>bootstrap.categories.find((category)=>category.id===id)?.name??''
  // О пересчёте валют говорим только когда он есть: в периоде встретились расходы не в валюте аналитики.
  const hasForeign=useMemo(()=>bootstrap.expenses.some((expense)=>{if(!countsInTotals(expense)||expense.deletedAt||expense.voidedAt||expense.currency===target)return false;const date=localDateKey(expense.occurredAt,timeZone);return date>=from&&date<=analyticsTo}),[bootstrap.expenses,target,from,analyticsTo,timeZone])
  const focus=(id:string)=>{tap(4);setAllDetails(false);setRateInfo(false);setFocusedCategoryId((current)=>current===id?null:id)}
  const focusTag=(id:string)=>{tap(4);setAllTagDetails(false);setRateInfo(false);setFocusedTagId((current)=>current===id?null:id)}
  const clearFilters=()=>{
    tap(4)
    setFocusedCategoryId(null)
    setFocusedTagId(null)
    setRateInfo(false)
  }
  const purchaseValue=({expense,date,parts,full:convertedFull}:ExpenseDetail & {full?:number})=>{
    const {currencies,rates}=bootstrap
    const full=money(expense.amountMinor,expense.currency,currencies)
    const converted=expense.currency===target ? null : convertedFull ?? (hasRate(rates,expense.currency,target,date)
      ? convertExpense(expense,target,currencies,rates,date) : null)
    const part=expense.currency===target ? shareMinor(expense.amountMinor/divisor,parts,divisor) : Math.round(expense.amountMinor/parts)
    return <span className={parts>1?'legend-value purchase-share':'legend-value'}>
      <b>{parts>1 && <>{money(part,expense.currency,currencies,false)} из </>}{full}</b>
      {converted!==null && <small>≈ {parts>1?money(shareMinor(converted,parts,divisor),target,currencies):formatAnalyticsAmount(converted,target)}</small>}
    </span>
  }
  const detailRow=(item:ExpenseDetail,caption:string)=><div key={item.expense.id} className="legend-detail"><span><b>{detailDate(item.date)}</b>{caption}</span>{purchaseValue(item)}</div>
  // Пустое пространство и пустой период — разные случаи: в первом человек ещё не знает, что тут вообще будет.
  const anyExpenses=bootstrap.expenses.some((expense)=>countsInTotals(expense)&&!expense.deletedAt)
  // «Итог» встаёт сам с первым доходом. Поставленный раньше показывает, что ушло, и «пока ничего» в строке «Пришло».
  const incomes=bootstrap.incomes??NO_INCOMES
  const incomesShown=isShown(analyticsBlocks,'incomes')
  const balanceShown=isShown(analyticsBlocks,'balance')
  const splitShown=isShown(analyticsBlocks,'split')
  const balanceRange=useMemo(()=>balancePeriod(analyticsTo,today),[analyticsTo,today])
  const balanceSource=useMemo(()=>({expenses:bootstrap.expenses,incomes,incomeCategories:bootstrap.incomeCategories??NO_INCOME_CATEGORIES,currencies:bootstrap.currencies,rates:bootstrap.rates}),[bootstrap.expenses,incomes,bootstrap.incomeCategories,bootstrap.currencies,bootstrap.rates])
  const [goalOpen,setGoalOpen]=useState(false)
  const hasIncomes=incomes.some((item)=>countsInTotals(item)&&!item.deletedAt)
  const goals=useMemo(()=>balanceShown&&hasIncomes&&bootstrap.goal?.plans.length
    ?goalMonths(bootstrap,target,today,timeZone,sharedMonth):[],[balanceShown,hasIncomes,balanceSource,bootstrap.goal,target,today,timeZone])
  const paceShown=isShown(analyticsBlocks,'pace')
  const monthPace=paceShown&&period==='month'&&monthOffset===0&&!categoryId&&!tagId
  const showWeekHint=Boolean(goals.at(-1)?.goal)&&balanceRange.from.slice(0,7)===today.slice(0,7)
  const plan=useMemo(()=>{
    if (splitShown&&balanceRange.to<today) return monthPlan(bootstrap,target,today,timeZone,balanceRange.to)
    return monthPace||showWeekHint||splitShown?currentMonth(bootstrap,target,today,timeZone,sharedMonth):null
  },[monthPace,showWeekHint,splitShown,balanceSource,bootstrap.categories,bootstrap.goal,bootstrap.olderExpenses,bootstrap.expensesSince,target,today,timeZone,balanceRange.to])
  const phoneSplit=useMemo(()=>splitShown?splitFromMonth(plan):null,[splitShown,plan])
  // Текущий месяц всегда совпадает с «Расходом». За прошлый запрашиваем только недостающие данные.
  const withSplit=Boolean(plan?.closed&&phoneSplit&&(phoneSplit.kind!=='split'||phoneSplit.partial))
  const needsBalance=balanceShown||incomesShown||withSplit
  const yearShown=isShown(analyticsBlocks,'year')
  const needsRevision=needsBalance||yearShown
  const expenseRevision=useMemo(()=>needsRevision?expensesRevision(bootstrap.expenses):'',[needsRevision,bootstrap.expenses])
  const incomeRevision=useMemo(()=>needsRevision?expensesRevision(incomes):'',[needsRevision,incomes])
  const changes=useQueuedChanges(userId,workspaceId,needsRevision)
  const balanceOptions={userId,workspaceId,online,source:balanceSource,target,revision:`${expenseRevision}:${incomeRevision}`,snapshot:bootstrap.serverTime,timeZone,changes}
  const balance=useBalance({...balanceOptions,shown:needsBalance,withSources:incomesShown,withSplit,period:balanceRange})
  const yearRange=useMemo(()=>yearPeriod(today),[today])
  const year=useBalanceReport({...balanceOptions,shown:yearShown,period:yearRange})
  const remoteSplit=withSplit?balance?.data.split:undefined
  const split=useMemo(()=>remoteSplit?splitFromMonth(monthPlan(bootstrap,target,today,timeZone,balanceRange.to,remoteSplit)):phoneSplit,
    [remoteSplit,bootstrap,target,today,timeZone,balanceRange.to,phoneSplit])
  const weekHint=useMemo(()=>showWeekHint?weekCaption(weekFromMonth(plan),bootstrap.currencies):null,[showWeekHint,plan,bootstrap.currencies])
  const pace=monthPace?tempo(plan):null
  const canOpenGoal=hasIncomes&&balanceRange.from>=monthDateRange(today,-12).from
  const balanceCard=(small:boolean)=>balance&&<BalanceCard key="balance" goals={goals} weekHint={weekHint} onGoal={canOpenGoal?()=>setGoalOpen(true):undefined} data={balance.data} local={balance.local} failed={balance.failed} waits={balance.waits} queued={balance.queued} onRetry={balance.retry} onPhoneFrom={bootstrap.olderExpenses&&bootstrap.expensesSince?bootstrap.expensesSince:null} online={online} small={small} today={today} currencies={bootstrap.currencies} categories={bootstrap.incomeCategories??NO_INCOME_CATEGORIES}/>
  // Удержание любой карточки открывает настройку экрана — и в пустом пространстве: «Деньгам» записи не нужны.
  const holdRef=useHold(!editing?()=>onEditScreen('analytics','hold'):undefined,(target)=>Boolean(target.closest('.chart-card')))
  const sectionRef=useCallback((node:HTMLElement|null)=>{pageRef.current=node;holdRef(node)},[holdRef])
  // В настройке плашки доезжают до новых мест плавно, убранная уезжает к пунктиру внизу.
  useFlip(pageRef,editing)
  // Граница может проходить и внутри периода. Сумма известных дней не заменяет весь отчёт.
  const periodOnPhone=!onPhoneFrom||from>=onPhoneFrom
  const periodKnown=periodOnPhone||Boolean(current.data)
  // У пустого периода итог нулевой. Если курс есть лишь для части трат,
  // показываем их сумму, как в категориях, и предупреждаем о пропусках.
  const totalKnown=periodKnown&&(data.expenseCount===0||data.convertedCount>0)
  const unavailable=!periodKnown?(current.loading?'Загружаем…':'Не все записи на телефоне'):!totalKnown?'Нет курса':null
  const emptyPeriod=unavailable??(anyExpenses?'В этом периоде ещё нет расходов':'Появится после первых трат: сколько за месяц и на что')
  const chartColor=chart.line
  const chartText=chartLabelColor(theme)
  const chartGrid=theme==='dark'?'rgba(255,255,255,.06)':'rgba(32,37,31,.06)'
  // «Крупные траты»: записи периода под тем же фокусом, что и сумма в шапке, от самой большой в валюте аналитики.
  const topExpenses=useMemo(()=>!topShown?[]:focusedDetails
    .filter(({expense,date})=>hasRate(bootstrap.rates,expense.currency,target,date))
    .map((item)=>{
      const full=convertExpense(item.expense,target,bootstrap.currencies,bootstrap.rates,item.date)
      return {...item,full,value:tagId && tagId!==UNTAGGED ? shareMinor(full,item.parts,divisor)/divisor : full}
    }).sort((left,right)=>right.value-left.value).slice(0,5),[topShown,focusedDetails,bootstrap.rates,bootstrap.currencies,target,divisor,tagId])
  const categoryOf=(id:string)=>bootstrap.categories.find((category)=>category.id===id)
  // Телефон хранит записи за последний год; более ранние лежат только на сервере, пока их не подгрузили в «Истории».
  const previousOnPhone=!onPhoneFrom||previousRange.from>=onPhoneFrom
  // Прошлые дни, которых нет на телефоне, досчитывает сервер. Пока его ответа нет, сравнение молчит, а не пишет «— 0»;
  // строка остаётся, чтобы шапка не прыгала.
  const comparisonKnown=totalKnown&&(previous.data?!previous.data.missingCurrencies.length:!onPhoneFrom||previousFrom>=onPhoneFrom)
  const notOnPhone='Записи этого периода ещё не загружены на телефон — их можно подгрузить в конце «Истории»'
  // Без обязательных, под фильтром и вне текущего месяца у «Темпа» остаётся прогноз по всем тратам периода.
  const forecast=partial?total/Math.max(1,periodDays)*periodLength:total
  // Прошлый период целиком показывает только большая карточка «Темп»; без неё третий проход по расходам не нужен.
  const comparePace=paceShown&&!pace&&!isSmall(analyticsBlocks,'pace')
  const previousFullMinor=useMemo(()=>comparePace?expenseTotal(source,target,previousRange.from,previousRange.to,categoryId,tagId,timeZone):0,[comparePace,source,target,previousRange.from,previousRange.to,categoryId,tagId,timeZone])
  const previousFull=previousFullMinor/divisor
  const periodEnd=period==='week'?'недели':period==='month'?'месяца':'периода'
  const periodCaption=period==='week'?'За неделю':period==='month'?'За месяц':'За выбранные дни'
  // «По дням недели» нужно хотя бы две недели: за одну каждый день встречается один раз.
  const weekdaysShown=period==='month'||period==='range'&&periodDays>=14
  const calendarCard = (small: boolean) => <CalendarCard key="calendar" small={small} from={from} to={selectedRange.to}
    byMonth={period==='range' && periodLength>62} today={today} color={chartColor} days={data.calendar}
    target={target} currencies={bootstrap.currencies}/>
  // Маленькая карточка — в полширины, две в ряд: только главное, без легенды и фокуса.
  const emptyShort=unavailable??(anyExpenses?'Нет трат за период':'Пока пусто')
  // «Динамика» своих дат: до двух месяцев — по дням, до года — по неделям, дольше — по месяцам. Год по дням — частокол
  // из 365 точек. Неделя или месяц, попавшие в даты не целиком, начинаются с первого дня дат.
  const trendStep=period!=='range'||periodDays<=62?'day':periodDays<=366?'week':'month'
  // Подписи одни на большую и маленькую «Динамику»; даты форматируются дорого, поэтому только при смене периода.
  const trend=useMemo(()=>{
    const starts:string[]=[]
    const slots=days.map((day)=>{
      const start=trendStep==='day'?day:trendStep==='week'?startOfWeekDateKey(day):`${day.slice(0,8)}01`
      const key=start<from?from:start
      if(starts[starts.length-1]!==key)starts.push(key)
      return starts.length-1
    })
    const years=starts[0]?.slice(0,4)!==starts[starts.length-1]?.slice(0,4)
    const format:Intl.DateTimeFormatOptions=period==='week'?{weekday:'short'}:trendStep==='month'?{month:'short',...(years?{year:'2-digit'}:{})}:{day:'numeric',month:'short'}
    const pointLabels = starts.map((start, index) => {
      if (trendStep === 'day') return formatShortDate(start)
      const end = starts[index + 1] ? shiftDateKey(starts[index + 1], -1) : days[days.length - 1]
      const range = formatDateRange(start, end)
      return years && start !== end && start.slice(0, 4) === end.slice(0, 4) ? `${range} ${start.slice(0, 4)}` : range
    })
    return {slots,pointLabels,labels:starts.map((start)=>new Date(`${start}T12:00`).toLocaleDateString('ru-RU',format).replace(' г.',''))}
  },[days,period,trendStep,from])
  const trendValues=trend.labels.map(()=>0)
  byDay.forEach((value,index)=>{trendValues[trend.slots[index]!]+=value})
  const trendCaption=period==='week'?'Понедельник — воскресенье':period==='month'?'По дням выбранного месяца':trendStep==='day'?'По дням':trendStep==='week'?'По неделям':'По месяцам'
  const topShares=(items:{key:string;label:string;color:string;value:number}[])=>{
    const sorted=[...items].sort((left,right)=>right.value-left.value)
    return <div className="mini-list">{sorted.slice(0,3).map((item)=><div key={item.key}><i style={{background:item.color}}/><span>{item.label}</span><b>{Math.round(item.value/(total||1)*100)}%</b></div>)}{sorted.length>3&&<small>и ещё {sorted.length-3}</small>}</div>
  }
  const smallCard=(id:string)=>id==='trend'?<div key="trend" className="chart-card small"><h2>Динамика</h2>{data.convertedCount?<div className="mini-chart"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="line" compact labels={trend.labels} pointLabels={trend.pointLabels} values={trendValues} color={chartColor} fillColor={chart.fill} pointRadius={0} target={target} currencies={bootstrap.currencies} textColor={chartText} gridColor={chartGrid} maxTicksLimit={7}/></Suspense></div>:<p className="mini-empty">{data.expenseCount?'Нет курса':emptyShort}</p>}</div>
    :id==='categories'?<div key="categories" className="chart-card small"><h2>Категории</h2>{byCategory.length?topShares(byCategory.map((item)=>({key:item.categoryId,label:item.name,color:item.color||'#a9afa5',value:item.value}))):<p className="mini-empty">{emptyShort}</p>}</div>
    :id==='tags'?(showTags&&<div key="tags" className="chart-card small"><h2>Теги</h2>{byTag.length?topShares(byTag.map((item,index)=>({key:item.id,label:item.label,color:tagColors[index]!,value:item.value}))):<p className="mini-empty">{emptyShort}</p>}</div>)
    :id==='pace'?<div key="pace" className="chart-card small"><h2>Темп</h2><p className="pace-value small">{totalKnown?(partial?'≈ ':'')+formatCompactNumber(forecast):'—'}</p><p className="mini-empty">{partial?`к концу ${periodEnd}`:'за весь период'}</p></div>
    :id==='top'?<div key="top" className="chart-card small"><h2>Крупные траты</h2>{!periodOnPhone?<p className="mini-empty">Не загружено</p>:topExpenses.length?<div className="mini-list">{topExpenses.slice(0,3).map(({expense,value,parts,full})=><div key={expense.id}><i style={{background:categoryOf(expense.categoryId)?.color??'#a9afa5'}}/><span>{categoryName(expense.categoryId)||'Скрытая категория'}</span><b className={parts>1?'mini-share':undefined}>{formatCompactNumber(value)}{parts>1 && ` из ${formatCompactNumber(full)}`}</b></div>)}</div>:<p className="mini-empty">{emptyShort}</p>}</div>
    :id==='calendar'?calendarCard(true)
    :id==='weekdays'?(weekdaysShown&&<div key="weekdays" className="chart-card small"><h2>По дням недели</h2>{data.convertedCount?<div className="mini-chart"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="bar" compact labels={['П','В','С','Ч','П','С','В']} values={weekdays} color={chartColor} target={target} currencies={bootstrap.currencies} textColor={chartText} gridColor={chartGrid}/></Suspense></div>:<p className="mini-empty">{emptyShort}</p>}</div>)
    :null
  const rateWarning=data.missingCurrencies.length?`Нет курса: ${data.missingCurrencies.join(', ')} — эти расходы не посчитаны`:null
  const statusLine=analyticsOffline?<>{rateWarning && <>{rateWarning}. </>}{analyticsError?'Не удалось обновить. ':''}Показаны сохранённые данные на {new Date(bootstrap.serverTime).toLocaleString('ru-RU')}{online&&<button type="button" onClick={()=>setRetryEpoch((value)=>value+1)}>Повторить</button>}</>:rateWarning
  return <section ref={sectionRef} className={`page analytics${editing?' arranging':''}`}><ReportProgress loading={analyticsLoading}/><div className="analytics-fixed" inert={editing}>
    <header className="page-header analytics-title">
      <div>
        {focusedName
          ? <button type="button" className="eyebrow" aria-label={`Сбросить фильтры, ${focusedName}`} onClick={clearFilters}><span>{focusedName}</span> <span aria-hidden="true">×</span></button>
          : <p className="eyebrow">Все расходы</p>}
        <h1>{totalKnown?<TweenedAmount value={total}/>:'—'}{totalKnown&&hasForeign&&<button type="button" className="rate-info" aria-label="Как посчитана сумма" aria-expanded={rateInfo} onClick={()=>setRateInfo((value)=>!value)}>i</button>}</h1>
        <p className="analytics-comparison">{!periodKnown?unavailable:<>{totalKnown&&<><TweenedAmount value={total/elapsedDays} currency={target}/> в день · </>}{data.expenseCount} {pluralRu(data.expenseCount,['операция','операции','операций'])}</>}</p>
        <p className="analytics-comparison">{comparisonKnown?comparisonLabel(total,previousTotal,partial,period,periodDays):'\u00a0'}</p>
      </div>
      <button className="currency-choice" onClick={()=>setCurrencySheet(true)}>{target}<ChevronIcon/></button>
    </header>
    {totalKnown&&rateInfo&&hasForeign&&<p className="rate-caption" role="note">Расходы в других валютах пересчитаны в {target} по курсу на день покупки.</p>}
    <div className="analytics-period" role="group" aria-label="Период аналитики"><button type="button" aria-pressed={period==='week'} className={period==='week'?'selected':''} onClick={()=>setPeriod('week')}>Неделя</button><button type="button" aria-pressed={period==='month'} className={period==='month'?'selected':''} onClick={()=>setPeriod('month')}>Месяц</button><button type="button" aria-pressed={period==='range'} aria-haspopup="dialog" className={period==='range'?'selected':''} onClick={()=>setPeriod('range')}>Даты</button></div>
    {period==='week'&&<div className="week-navigator"><button type="button" onClick={()=>setWeekOffset((value)=>value-1)} aria-label="Предыдущая неделя">‹</button><div><b>{weekOffset===0?'Текущая неделя':weekOffset===-1?'Прошлая неделя':'Выбранная неделя'}</b><span>{weekRange}</span></div><button type="button" onClick={()=>setWeekOffset((value)=>Math.min(0,value+1))} disabled={weekOffset===0} aria-label="Следующая неделя">›</button></div>}
    {period==='month'&&<div className="week-navigator"><button type="button" onClick={()=>setMonthOffset((value)=>value-1)} aria-label="Предыдущий месяц">‹</button><div><b>{monthOffset===0?'Текущий месяц':monthOffset===-1?'Прошлый месяц':'Выбранный месяц'}</b><span>{monthLabel}</span></div><button type="button" onClick={()=>setMonthOffset((value)=>Math.min(0,value+1))} disabled={monthOffset===0} aria-label="Следующий месяц">›</button></div>}
    {period==='range'&&<div className="week-navigator"><button type="button" onClick={()=>shiftRange(-1)} aria-label={capitalize(daysAround('предыдущ',periodLength))}>‹</button><button type="button" className="range-dates" aria-haspopup="dialog" aria-label={`Даты: ${rangeLabel}. Выбрать другие`} onClick={()=>{tap(4);setRangeSheet(true)}}><b>{periodLength} {pluralRu(periodLength,['день','дня','дней'])}</b><span>{rangeLabel}<ChevronIcon/></span></button><button type="button" onClick={()=>shiftRange(1)} disabled={selectedRange.to>=today} aria-label={capitalize(daysAround('следующ',periodLength))}>›</button></div>}
    {statusLine&&<div className={`rate-caption${analyticsOffline?' cached':''}`} role="status">{statusLine}</div>}</div>
    {editing?<AnalyticsBlocksEditor blocks={analyticsBlocks} onChange={(next)=>onScreensChange({analyticsBlocks:toBlockLayout(next)})}/>:<div className="analytics-cards">{analyticsBlocks.shown.map((block)=>block.id==='balance'?balanceCard(isSmall(analyticsBlocks,'balance'))
      :block.id==='year'?<YearCard key="year" data={year.data} bootstrap={bootstrap} currency={target} timeZone={timeZone} today={today} small={isSmall(analyticsBlocks,'year')}/>
      :block.id==='incomes'?balance&&<IncomesCard key="incomes" data={balance.data} source={balanceSource} timeZone={timeZone} today={today} small={isSmall(analyticsBlocks,'incomes')} onNewIncome={onNewIncome}/>
      :block.id==='money-months'?<MoneyMonthsCard key="money-months" bootstrap={bootstrap} today={today} small={isSmall(analyticsBlocks,block.id)} theme={theme} accent={accent}/>
      :block.id==='split'?<SplitCard key="split" data={split} small={isSmall(analyticsBlocks,'split')} period={balanceRange} today={today} currency={target} currencies={bootstrap.currencies} onGoal={()=>setGoalOpen(true)} pending={withSplit&&online&&balance?.local&&!balance.failed} queued={balance?.queued} retry={withSplit&&balance?.failed?balance.retry:undefined}/>
      :block.id==='pace'&&pace?<MonthPace key="pace" pace={pace} small={isSmall(analyticsBlocks,'pace')} target={target} divisor={divisor} currencies={bootstrap.currencies}/>
      :block.id==='money'?<MoneyCard key={`money:${workspaceId}`} bootstrap={bootstrap} online={online} today={today} small={isSmall(analyticsBlocks,'money')} selected={target} onOpen={showMoneySheet}/>
      :block.id==='loans'?<LoansCard key={`loans:${workspaceId}`} bootstrap={bootstrap} setBootstrap={setBootstrap} userId={userId}
        refreshPending={refreshPending} today={today} timeZone={timeZone} small={isSmall(analyticsBlocks,block.id)}/>
      :isSmall(analyticsBlocks,block.id)?smallCard(block.id)
      :block.id==='trend'?<div key="trend" className="chart-card"><div><h2>Динамика</h2><p>{trendCaption}</p></div>{data.convertedCount?<div className="line-chart"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="line" labels={trend.labels} pointLabels={trend.pointLabels} values={trendValues} color={chartColor} fillColor={chart.fill} pointRadius={trendValues.length<=14?3:0} target={target} currencies={bootstrap.currencies} textColor={chartText} gridColor={chartGrid} maxTicksLimit={period==='week'?7:6}/></Suspense></div>:<AnalyticsEmpty>{data.expenseCount?'Нет курса для выбранной валюты':emptyPeriod}</AnalyticsEmpty>}</div>
      :block.id==='categories'?<div key="categories" className={`chart-card${byCategory.length?' split':''}`}><div><h2>Категории</h2><p>{categoryId?'Только эта категория':tagId?`Только ${focusedTagLabel}`:periodCaption}</p></div>{byCategory.length?<><div className="donut-wrap"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="doughnut" labels={donut.map((x)=>x.name)} values={donut.map((x)=>x.value)} colors={donut.map((x)=>x.color)} target={target} total={groups.length?groupTotal:total} currencies={bootstrap.currencies}/></Suspense><span>{formatCompactNumber(total)}</span></div><div className="legend"><LegendRows items={byCategory.map((x)=>{const focused=categoryId===x.categoryId;const rows=focused?categoryDetails.filter(({expense})=>inGroup(expense)):[];const shown=allDetails?rows:rows.slice(0,LEGEND_DETAIL_LIMIT);return {key:x.categoryId,node:<div className={`legend-item${focused?' open':''}`}><button type="button" className="legend-row" aria-expanded={focused} onClick={()=>focus(x.categoryId)}><i style={{background:x.color||'#a9afa5'}}/><span>{x.name}</span><span className="legend-value"><b>{formatAnalyticsAmount(x.value,target)}</b><small className={focused?'ghost':undefined} aria-hidden={focused||undefined}>{Math.round(x.value/total*100)||0}%</small></span>{focused?<span className="legend-close" aria-hidden="true">×</span>:<ChevronIcon/>}</button><GlideSlot view={focused?`${activeGroup??''}:${allDetails}`:null} className="legend-details-slot">{focused&&<div className="legend-details">{groups.length>0&&<div className="legend-groups" role="group" aria-label="Из чего сложилась категория">{groups.map((group,index)=><button key={group.key} type="button" className={`legend-group${activeGroup===group.key?' selected':''}${activeGroup&&activeGroup!==group.key?' dim':''}`} aria-pressed={activeGroup===group.key} onClick={()=>pickGroup(group.key)}><i style={{background:groupColors[index]}}/><span>{group.label}{group.count>1&&<small> · {group.count}</small>}</span><span className="legend-value"><b>{formatAnalyticsAmount(group.value,target)}</b><small>{Math.round(group.value/(groupTotal||1)*100)}%</small></span></button>)}</div>}{rows.length?<>{shown.map((item)=>detailRow(item,detailCaption(item.expense)))}{rows.length>shown.length&&<button type="button" className="legend-more" onClick={()=>setAllDetails(true)}>Показать все · {rows.length}</button>}</>:<p className="legend-empty">На этом устройстве нет записей этой категории за период.</p>}</div>}</GlideSlot></div>}})}/></div></>:<AnalyticsEmpty>{emptyPeriod}</AnalyticsEmpty>}</div>
      :block.id==='tags'?(showTags&&<div key="tags" className={`chart-card${byTag.length?' split':''}`}><div><h2>Теги</h2><p>{tagId?'Только этот тег':categoryId?'В этой категории':periodCaption}</p></div>{byTag.length?<><div className="donut-wrap"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="doughnut" labels={byTag.map((x)=>x.label)} values={byTag.map((x)=>x.value)} colors={tagColors} target={target} total={total} currencies={bootstrap.currencies}/></Suspense><span>{formatCompactNumber(total)}</span></div><div className="legend tag-legend"><LegendRows items={byTag.map((x,index)=>{const focused=tagId===x.id;const shown=allTagDetails?tagDetails:tagDetails.slice(0,LEGEND_DETAIL_LIMIT);return {key:x.id,node:<div className={`legend-item${focused?' open':''}`}><button type="button" className="legend-row" aria-expanded={focused} onClick={()=>focusTag(x.id)}><i style={{background:tagColors[index]}}/><span>{x.label}</span><span className="legend-value"><b>{formatAnalyticsAmount(x.value,target)}</b><small className={focused?'ghost':undefined} aria-hidden={focused||undefined}>{Math.round(x.value/total*100)||0}%</small></span>{focused?<span className="legend-close" aria-hidden="true">×</span>:<ChevronIcon/>}</button><GlideSlot view={focused?String(allTagDetails):null} className="legend-details-slot">{focused&&<div className="legend-details">{tagDetails.length?<>{shown.map((item)=>detailRow(item,tagCaption(item.expense)))}{tagDetails.length>shown.length&&<button type="button" className="legend-more" onClick={()=>setAllTagDetails(true)}>Показать все · {tagDetails.length}</button>}</>:<p className="legend-empty">На этом устройстве нет записей с этим тегом за период.</p>}</div>}</GlideSlot></div>}})}/></div></>:<AnalyticsEmpty>{emptyPeriod}</AnalyticsEmpty>}</div>)
      :block.id==='weekdays'?<GlideSlot key="weekdays" view={weekdaysShown?'shown':null} className="analytics-slot">{weekdaysShown&&<div className="chart-card"><div><h2>По дням недели</h2><p>Средние траты за календарный день</p></div>{data.convertedCount?<div className="bar-chart"><Suspense fallback={<ChartSkeleton/>}><AnalyticsChart kind="bar" labels={['Пн','Вт','Ср','Чт','Пт','Сб','Вс']} values={weekdays} color={chartColor} target={target} currencies={bootstrap.currencies} textColor={chartText} gridColor={chartGrid}/></Suspense></div>:<AnalyticsEmpty>Недостаточно данных для сравнения</AnalyticsEmpty>}</div>}</GlideSlot>
      :block.id==='pace'?<div key="pace" className="chart-card"><div><h2>Темп</h2><p>{partial?`Если тратить как сейчас, к концу ${periodEnd}`:'За весь период'}</p></div>{totalKnown&&(data.expenseCount||previousFull)?<><p className="pace-value">{partial?'≈ ':''}{formatAnalyticsAmount(forecast,target)}</p>{previousOnPhone&&<p className="pace-compare">{previousFull?`${period==='week'?'Прошлая неделя':period==='month'?'Прошлый месяц':capitalize(daysAround('предыдущ',periodLength))} целиком — ${formatAnalyticsAmount(previousFull,target)}`:`${period==='week'?'На прошлой неделе':period==='month'?'В прошлом месяце':`За ${daysAround('предыдущ',periodLength)}`} трат не было`}</p>}</>:<AnalyticsEmpty>{emptyPeriod}</AnalyticsEmpty>}</div>
      :block.id==='top'?<div key="top" className="chart-card"><div><h2>Крупные траты</h2><p>{focusedName?`Только ${focusedName}`:periodCaption}</p></div>{!periodOnPhone?<AnalyticsEmpty>{notOnPhone}</AnalyticsEmpty>:topExpenses.length?<div className="top-list">{topExpenses.map((item)=>{const {expense,date}=item;return <div key={expense.id} className="top-row"><CategoryMark category={categoryOf(expense.categoryId)}/><span><b>{categoryName(expense.categoryId)||'Скрытая категория'}</b><small>{detailDate(date)}{detailCaption(expense)}</small></span>{purchaseValue(item)}</div>})}</div>:<AnalyticsEmpty>{emptyPeriod}</AnalyticsEmpty>}</div>
      :block.id==='calendar'?calendarCard(false)
      :null)}</div>}
    {goalOpen && <GoalSheet bootstrap={bootstrap} setBootstrap={setBootstrap} today={today} timeZone={timeZone} online={online} onClose={()=>setGoalOpen(false)}/>}
    {openMoney && <MoneySheets sheet={openMoney} onSheet={showMoneySheet} workspaceId={workspaceId} bootstrap={bootstrap} setBootstrap={setBootstrap} online={online} today={today} checkDay={checkDay}/>}
    {rangeSheet && <CalendarSheet from={from} to={selectedRange.to} onClose={()=>setRangeSheet(false)} onPick={pickRange}/>}
    {currencySheet && <CurrencySheet currencies={bootstrap.currencies} used={[...new Set([...bootstrap.expenses,...incomes].filter((item)=>countsInTotals(item)&&!item.deletedAt).map((item)=>item.currency))]} selected={target} onClose={()=>setCurrencySheet(false)} onSelect={(code)=>{setBootstrap((data)=>({...data,settings:patchSettings(data.settings,{analyticsCurrency:code})}));saveMemberSettings(userId,workspaceId,{analyticsCurrency:code});setCurrencySheet(false)}}/>}
  </section>
})

// Canvas не читает CSS-переменные. Те же цвета, что у подписей --muted в обеих темах.
const chartLabelColor = (theme: Theme) => theme === 'dark' ? '#b3b3ae' : '#62685f'

function MoneyMonthsCard({ bootstrap, today, small, theme, accent }: {
  bootstrap: Bootstrap; today: string; small: boolean; theme: Theme; accent: Accent
}) {
  const { places, placeAmounts, positions, positionDays, rates, currencies } = bootstrap
  const currency = workspaceCurrency(bootstrap)
  const { firstMonth, series, rateDay, hasCoins } = useMemo(() => moneyMonths({ places, placeAmounts, positions, positionDays, rates }, currency, today),
    [places, placeAmounts, positions, positionDays, rates, currency, today])
  const caption = series?.since ? `с ${monthOf(series.since)}` : 'за год'
  const description = small ? caption : 'Все кошельки вместе, на конец месяца и сейчас'
  const quote = rateDay && (rateDay < today ? formatDayMonth(rateDay, today) : 'сегодня')
  const color = accentInfo(accent)[theme]
  return <div className={`chart-card money-months-card${small ? ' small' : ''}`}>
    <h2>Деньги по месяцам</h2>
    <GlideSlot className="money-body" view={series ? 'line' : firstMonth ? 'first' : 'empty'}>
      {!series ? <>
        {firstMonth && <p>Кошельки завели в {inMonth(firstMonth)}</p>}
        <p className="balance-empty">Линия появится, когда наберётся два месяца.</p>
      </> : <>
        <p className="money-months-caption" data-caption={hasCoins ? description : undefined}>
          <span><span>{description}</span>{quote && <> · <span>по курсу на {quote}</span></>}</span>
        </p>
        <p className={small ? 'money-total small' : 'money-total'}>
          <span className={`money-${changeTone(Math.round(series.change))}`}>{small ? formatCompactChange(series.change) : formatChange(series.change)}</span>
          {!small && <small> {caption}</small>}
        </p>
        <div className="line-chart">
          <Suspense fallback={<ChartSkeleton/>}>
            <AnalyticsChart key={`${today}:${series.points.length}`} kind="line" moneyMonths compact={small} target={currency} currencies={currencies}
              labels={series.points.map(({ day }) => day === today ? 'сейчас' : shortMonth(day))}
              pointLabels={series.points.map(({ day }) => day === today ? 'Сейчас' : formatDayMonth(day, today))}
              values={series.points.map(({ total }) => total)} pointRadius={small ? 0 : 2.6} maxTicksLimit={7}
              color={color} fillColor={`${color}24`} textColor={chartLabelColor(theme)}
              gridColor={theme === 'dark' ? '#303131' : '#d0cec6'}/>
          </Suspense>
        </div>
      </>}
    </GlideSlot>
  </div>
}

function MonthPace({ pace, small, target, divisor, currencies }: {
  pace: NonNullable<ReturnType<typeof tempo>>; small: boolean; target: string; divisor: number; currencies: Bootstrap['currencies']
}) {
  const className = `chart-card pace-card${small ? ' small' : ''}`
  const heading = <><h2>Темп</h2><p>{small ? 'к концу месяца' : 'Если тратить как сейчас, к концу месяца'}</p></>
  if (pace.kind === 'rates') return <div className={className}>{heading}<p className="balance-note">Нет курса</p></div>

  const { forecastMinor, obligatoryMinor, previousWeeklyMinor, savedMinor, goal, missingIncomeRate } = pace
  const total = forecastMinor / divisor
  const saved = savedMinor === null ? null : savedMinor / divisor
  const minus = saved !== null && saved < 0
  const sign = minus ? '−' : ''
  const savedClass = minus ? 'danger' : undefined
  if (small) return <div className={className}>
    {heading}
    <p className="pace-value small">≈ {formatCompactNumber(total)}</p>
    {saved !== null && <p className="mini-empty">отложится <span className={savedClass}>≈ {sign}{formatCompactNumber(Math.abs(saved))}</span></p>}
    {missingIncomeRate && <p className="mini-empty">Нет курса</p>}
  </div>

  return <div className={className}>
    {heading}
    <p className="pace-value">≈ {formatAnalyticsAmount(total, target)}</p>
    <p className="pace-compare">обязательные {formatAnalyticsAmount(obligatoryMinor / divisor)} + остальные по {formatAnalyticsAmount(previousWeeklyMinor / divisor)} в неделю</p>
    {(saved !== null || missingIncomeRate) && <div className="balance-row">
      <i className="ring" aria-hidden="true"/>
      <span>Отложится{goal && <small><i aria-hidden="true"> · </i>цель {money(goal.amountMinor, goal.currency, currencies, goal.currency !== target)}</small>}</span>
      <b className={savedClass}>{saved === null ? 'Нет курса' : `≈ ${sign}${formatAnalyticsAmount(Math.abs(saved), target)}`}</b>
    </div>}
  </div>
}

const detailDate=(date:string)=>new Date(`${date}T12:00:00Z`).toLocaleDateString('ru-RU',{timeZone:'UTC',day:'numeric',month:'short'}).replace('.','')

// Дни периода по неделям, а длинные «Даты» — маленькими сетками по месяцам.
// Выбор остаётся в карточке: касание дня не пересчитывает экран.
function CalendarCard({ small, from, to, byMonth, today, color, days, target, currencies }: {
  small: boolean; from: string; to: string; byMonth: boolean; today: string; color: string
  days: AnalyticsData['calendar']; target: string; currencies: Bootstrap['currencies']
}) {
  const { selected, toggle } = useChartSelection<{ id: string; target: HTMLButtonElement }>()
  const amounts = new Map(days.map((point) => [point.date, point.amountMinor]))
  const max = Math.max(0, ...amounts.values())
  const busiest = max ? days.find((day) => day.amountMinor === max) : null
  const divisor = 10 ** (currencies.find((item) => item.code === target)?.decimals ?? 2)
  const peak = busiest && `${detailDate(busiest.date)}, ${formatAnalyticsAmount(max / divisor, target)}`
  const heatDay = (date: string, outside: boolean) => {
    // Соседний месяц показывает свои дни сам.
    const amount = amounts.get(date) ?? 0
    const heat = !outside && amount && max ? .18 + .82 * amount / max : 0
    const style = { '--heat': String(heat) } as React.CSSProperties
    if (outside) return <span key={date} className="outside" aria-hidden="true" style={style}/>
    const classes = [date === today && 'today', date > today && 'future', heat > .55 && 'hot'].filter(Boolean).join(' ')
    return <button key={date} type="button" className={classes} style={style} aria-label={formatShortDate(date)}
      aria-current={date === today ? 'date' : undefined} aria-pressed={selected?.id === date} onClick={(event) => toggle({ id: date, target: event.currentTarget })}>
      {!small && !byMonth && Number(date.slice(8))}
    </button>
  }
  const grid = (first: string, last: string) => {
    const start = shiftDateKey(first, -weekdayFromDateKey(first))
    const length = spanDays(start, last)
    return Array.from({ length: byMonth ? length : Math.ceil(length / 7) * 7 }, (_, index) => {
      const date = shiftDateKey(start, index)
      return heatDay(date, date < first || date < from || date > to)
    })
  }
  const years = from.slice(0, 4) !== to.slice(0, 4)
  const months = (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1
  return <div className={`chart-card${small ? ' small' : ''}`}>
    {small ? <h2>Календарь</h2> : <div><h2>Календарь</h2><p>{peak ? `Больше всего — ${peak}` : 'Чем темнее день, тем больше потрачено'}</p></div>}
    <div className={`${byMonth ? 'calendar-year' : 'calendar-heat'}${small ? ' small' : ''}`}
      style={{ '--heat-color': color } as React.CSSProperties} role="group"
      aria-label={peak ? `Календарь трат: больше всего ${peak}` : 'Календарь трат: в этом периоде пусто'}>
      {byMonth ? Array.from({ length: months }, (_, index) => {
        const month = monthDateRange(from, index)
        const name = new Date(`${month.from}T12:00:00Z`).toLocaleDateString('ru-RU', {
          timeZone: 'UTC', month: 'short', ...(years && (index === 0 || month.from.slice(5, 7) === '01') ? { year: 'numeric' } : {}),
        }).replace(' г.', '')
        return <div key={month.from} className="calendar-month">{!small && <small aria-hidden="true">{name}</small>}
          <div className="calendar-heat">{grid(month.from, month.to)}</div>
        </div>
      }) : <>
        {!small && ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((day) => <small key={day} aria-hidden="true">{day}</small>)}
        {grid(from, to)}
      </>}
      {selected && <ChartNumbers label={formatShortDate(selected.id)} anchor={selected} right={weekdayFromDateKey(selected.id) < 3}
        values={[['Ушло', money(amounts.get(selected.id) ?? 0, target, currencies)]]}/>}
    </div>
  </div>
}

export const LEGEND_DETAIL_LIMIT=8

const NO_INCOMES:Income[]=[]
const NO_INCOME_CATEGORIES:IncomeCategory[]=[]

// Значки свёрнутых карточек: по ним карточку узнают, пока графики спрятаны на время настройки.
const BLOCK_ICONS:Record<string,React.ReactNode>={
  balance:<path d="M6.5 16V4.5M3.5 7.5l3-3 3 3M13.5 4v11.5M10.5 12.5l3 3 3-3"/>,
  year:<path d="M3 15l4-4 2.5 2.5L16 6M12 6h4v4"/>,
  incomes:<path d="M10 3.5v9M6.25 8.75 10 12.5l3.75-3.75M4 16.25h12"/>,
  split:<><rect x="3.5" y="4" width="13" height="4" rx="1.6"/><rect x="3.5" y="12" width="8.5" height="4" rx="1.6"/></>,
  money:<><path d="M3.5 7.5A2 2 0 0 1 5.5 5.5H15v2"/><rect x="3.5" y="7.5" width="13" height="9" rx="2.2"/><circle cx="13.2" cy="12" r="1" fill="currentColor" stroke="none"/></>,
  loans:<path d="M3 6.5h14M13.5 3 17 6.5 13.5 10M17 13.5H3M6.5 10 3 13.5 6.5 17"/>,
  trend:<path d="M3 14l4.2-4.2 3.3 3 6.5-6.8"/>,
  'money-months':<path d="M3 13l4.2-4.2 3.3 3 6.5-6.8M3 16h14"/>,
  categories:<><circle cx="10" cy="10" r="6.5"/><path d="M10 3.5V10l4.6 4.6"/></>,
  tags:<><path d="M3.5 4.3v4.9c0 .3.1.5.3.7l6.6 6.6c.4.4 1 .4 1.4 0l4.6-4.6c.4-.4.4-1 0-1.4L9.8 3.8c-.2-.2-.4-.3-.7-.3H4.3c-.4 0-.8.4-.8.8z"/><circle cx="7" cy="7" r=".9" fill="currentColor" stroke="none"/></>,
  weekdays:<path d="M4.5 16.5v-5M8.2 16.5v-9M11.8 16.5v-6.5M15.5 16.5v-11"/>,
  pace:<><path d="M3.8 14.5a6.2 6.2 0 0 1 12.4 0"/><path d="M10 14.5l3.4-3.8"/></>,
  top:<path d="M4 5h12M4 10h8.5M4 15h5"/>,
  calendar:<><rect x="3.5" y="4.5" width="13" height="12" rx="2.5"/><path d="M3.5 8.5h13M7 3v3M13 3v3"/></>,
}

function BlockIcon({ id }: { id: string }) {
  return <span className="block-icon" aria-hidden="true"><svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{BLOCK_ICONS[id]}</svg></span>
}

// Режим «Настройка экрана»: карточки свёрнуты в плашки — значок, название и что в ней. «−» в углу убирает карточку,
// ≡ переставляет, кнопка размера делает её маленькой (в полширины, две в ряд) или снова большой. Убранные ждут внизу
// пунктиром и возвращаются на своё место по касанию.

// Строки легенды не пропадают за кадр и не выскакивают. Фокус на категории или теге оставляет в легенде одну строку,
// смена периода приносит другой набор: ушедшая строка сворачивается на своём месте, пришедшая раскрывается с нуля, а строки
// ниже и карточки под легендой едут следом (GlideSlot). В первом рендере легенды строки стоят сразу. Ушедшие ключи
// остаются в порядке, пока легенда на экране: свёрнутая обёртка ничего не рисует, а строка, вернувшись, встаёт на место.
function LegendRows({items}:{items:{key:string;node:ReactNode}[]}) {
  const order=useRef<string[]>([])
  const mounted=useRef(false)
  const keys=keepLeaving(order.current,items.map((item)=>item.key))
  useLayoutEffect(()=>{order.current=keys;mounted.current=true})
  const nodes=new Map(items.map((item)=>[item.key,item.node]))
  return <>{keys.map((key)=><GlideSlot key={key} view={nodes.has(key)?'shown':null} appear={mounted.current} className="legend-item-slot">{nodes.get(key)}</GlideSlot>)}</>
}

export function AnalyticsBlocksEditor({blocks,onChange}:{blocks:Blocks;onChange:(next:Blocks)=>void}) {
  return <div className="edit-cards" role="group" aria-label="Карточки аналитики">
    <DragList className="edit-card-list" flip items={blocks.shown} onReorder={(ids)=>onChange(reorderBlocks(blocks,ids))} render={(block)=><>
      <BlockIcon id={block.id}/>
      <span className="block-name"><b>{block.name}</b><small>{block.shownHint??block.hint}</small></span>
      {block.resizable&&<button type="button" className={`size-toggle${isSmall(blocks,block.id)?' small':''}`} aria-label={`Размер «${block.name}»: ${isSmall(blocks,block.id)?'маленькая, сделать большой':'большая, сделать маленькой'}`} onPointerDown={(event)=>event.stopPropagation()} onClick={()=>{tap(4);onChange(toggleSize(blocks,block.id))}}>{isSmall(blocks,block.id)?'Маленькая':'Большая'}</button>}
      <RemoveBadge name={block.name} onRemove={()=>onChange(hideBlock(blocks,block.id))}/>
    </>}/>
    {blocks.hidden.map((block)=><EditBlock key={block.id} name={block.name} hint={block.hint} shown={false} flipId={block.id} className="edit-card" slotIcon={block.id==='loans'?<BlockIcon id={block.id}/>:undefined} onToggle={()=>onChange(showBlock(blocks,block.id))}/>)}
  </div>
}

export function AnalyticsEmpty({children}:{children:string}) {
  return <div className="analytics-empty"><span>⌁</span><p>{children}</p></div>
}

export function ChartSkeleton() {
  return <div className="chart-skeleton" role="status" aria-label="Загружаем график"><i/><i/><i/><i/><i/></div>
}

// Видимость нужна индикатору и анимациям. У готовой страницы на свайпе не
// пересобираем карточки и не повторяем запросы.
function ReportProgress({loading}:{loading:boolean}) {
  const visible=useContext(AnalyticsVisible)
  const [slow,setSlow]=useState(false)
  useEffect(()=>{
    if(!visible||!loading){setSlow(false);return}
    const timer=setTimeout(()=>setSlow(true),300)
    return()=>clearTimeout(timer)
  },[visible,loading])
  return <AnalyticsProgress on={visible&&slow}/>
}

// Полоска загрузки бежит, только пока её видно: пока её показывают (`on`) и пока она гаснет. Бег (`running`) снимается
// по концу угасания, так что в покое у прозрачной полоски анимации нет вовсе — WebKit иначе перерисовывал бы её каждый
// кадр, — а каждый показ начинается с левого края. Показанная снова до конца угасания едет дальше, без скачка.
export function AnalyticsProgress({on}:{on:boolean}) {
  const visible=useContext(AnalyticsVisible)
  const [running,setRunning]=useState(on)
  useEffect(()=>{
    if(!visible){setRunning(false);return}
    if(on&&!running)setRunning(true)
    if(on||!running)return
    // Показ и снятие в одном кадре прозрачность не меняют, и transitionend не придёт: тогда бег снимается сам, когда
    // полоска давно погасла.
    const timer=setTimeout(()=>setRunning(false),1000)
    return()=>clearTimeout(timer)
  },[on,running,visible])
  return <div className={`analytics-progress${on?' on':''}${visible&&(on||running)?' running':''}`} aria-hidden="true" onTransitionEnd={(event)=>{if(!on&&event.propertyName==='opacity')setRunning(false)}}/>
}

// Число в шапке аналитики доезжает до нового значения за четверть секунды, а не прыгает. Первое значение — сразу.
export function useTweenedNumber(value:number,duration=250) {
  const visible=useContext(AnalyticsVisible)
  const wasVisible=useRef(visible)
  const [shown,setShown]=useState(value)
  const shownRef=useRef(value)
  // В простое и на первом кадре раннего свайпа сразу ставим конечную сумму.
  // При открытии готовой страницы текстовый узел уже на месте.
  const instant=!visible||!wasVisible.current
  if(instant&&!Object.is(shown,value))setShown(value)
  useEffect(()=>{
    wasVisible.current=visible
    if(instant){shownRef.current=value;return}
    const from=shownRef.current
    if(from===value)return
    if(prefersReducedMotion()||!Number.isFinite(from)||!Number.isFinite(value)||typeof requestAnimationFrame!=='function'){shownRef.current=value;setShown(value);return}
    return animateFrames(duration,(progress)=>{
      const eased=1-Math.pow(1-progress,3)
      const next=progress<1?from+(value-from)*eased:value
      shownRef.current=next;setShown(next)
    })
  },[value,duration,visible])
  return shown
}

// Сумма в шапке — отдельный маленький компонент: кадры её анимации перерисовывают только число, а не весь экран
// с графиками. Без валюты — только число, как в заголовке.
function TweenedAmount({value,currency}:{value:number;currency?:string}) {
  const shown=useTweenedNumber(value)
  return currency?formatAnalyticsAmount(shown,currency):cachedNumberFormat('ru-RU',{maximumFractionDigits:0}).format(shown)
}

// Дни своих дат: «предыдущие 15 дней», «следующий день».
export function daysAround(stem:'предыдущ'|'следующ',count:number) {
  return count===1?`${stem}ий день`:`${stem}ие ${count} ${pluralRu(count,['день','дня','дней'])}`
}

const capitalize=(text:string)=>text.charAt(0).toUpperCase()+text.slice(1)

// Сколько дней от одной даты до другой, обе включительно.
function spanDays(from:string,to:string) {
  return Math.round((Date.parse(`${to}T12:00:00Z`)-Date.parse(`${from}T12:00:00Z`))/86400000)+1
}

// Одна строка при любых числах: «+3252% к тем же дням прошлого месяца» не должно переносить шапку. Свои даты
// сравниваются с таким же числом дней перед ними (`days`), так что «тех же дней» у них не бывает.
export function comparisonLabel(total:number,previous:number,partial:boolean,period:AnalyticsPeriod,days=0) {
  if(period==='range')partial=false
  const same=period==='week'?'за те же дни прошлой недели':'за те же дни прошлого месяца'
  const whole=period==='week'?'на прошлой неделе':period==='month'?'в прошлом месяце':`за ${daysAround('предыдущ',days)}`
  const to=period==='range'?(days===1?'к предыдущему дню':`к предыдущим ${days} ${days%10===1&&days%100!==11?'дню':'дням'}`):period==='week'?(partial?'к тем же дням прошлой недели':'к прошлой неделе'):(partial?'к тем же дням прошлого месяца':'к прошлому месяцу')
  if(previous===0)return total===0?`Как и ${partial?same:whole}`:`${capitalize(partial?same:whole)} — 0`
  const difference=Math.round(Math.abs(total-previous)/previous*100)
  if(difference===0)return `Как ${partial?same:whole}`
  return `${total>previous?'+':'−'}${difference}% ${to}`
}

export const UNTAGGED='none'

// Теги, которых уже нет, не считаются — как и на сервере, где связь с удалённым тегом исчезает.
function liveTagIds(expense:Pick<Expense,'tagIds'>,tags:Tag[]) {
  return [...new Set(expense.tagIds??[])].filter((id)=>tags.some((tag)=>tag.id===id))
}

type ExpenseDetail = { expense: Expense; date: string; parts: number }

// Ноль — вне выборки, единица — вся покупка. Один и тот же делитель для обеих расшифровок и сортировки.
function tagParts(expense:Pick<Expense,'tagIds'>,tagId:string|null,tags:Tag[]) {
  if (!tagId) return 1
  const ids=liveTagIds(expense,tags)
  if (tagId===UNTAGGED) return ids.length ? 0 : 1
  return ids.includes(tagId) ? ids.length : 0
}

export function hasTag(expense:Pick<Expense,'tagIds'>,tagId:string|null,tags:Tag[]) {
  return tagParts(expense,tagId,tags)>0
}

// Как на сервере, округляем один раз, после пересчёта по курсу дня и деления.
function shareMinor(value:number,parts:number,scale:number) {
  return Math.round(value * (1 / parts) * scale)
}

// Для расчёта нужны только расходы, курсы и справочники — не весь bootstrap с личными настройками.
export type AnalyticsSource=Pick<Bootstrap,'expenses'|'categories'|'tags'|'currencies'|'rates'>

// Порядок кодов в объекте зависит от порядка записей при сборке снимка.
function sortedRates(table: Record<string, number>) {
  return Object.keys(table).sort().map((code) => [code, table[code]])
}

type ReportOptions = {
  daily: Bootstrap['rates']['daily']; onPhoneFrom: string | null; serverTime: string
  cache: Map<string, AnalyticsData>; workspaceId: string; target: string; timeZone: string
  categoryId: string | null; tagId: string | null; online: boolean; retryEpoch: number
}

// У каждого периода своя загрузка. Готовый ответ доступен сразу, даже если сравнение ещё в пути.
// Стрелка может сделать прошлый период текущим, поэтому оба читают один ограниченный кэш.
function useExpenseReport({ cache, workspaceId, target, timeZone, categoryId, tagId, online, retryEpoch,
  daily, onPhoneFrom, serverTime }: ReportOptions,
  from: string, to: string, revision?: string) {
  // Только за пределами окна телефона нельзя заметить правку другого участника по самим расходам.
  const snapshot = onPhoneFrom && from < onPhoneFrom ? serverTime : null
  const periodRates = useMemo(() => {
    if (!daily) return '[]'
    const days = Object.keys(daily).filter((day) => day >= from && day <= to).sort()
    return JSON.stringify(days.map((day) => [day, sortedRates(daily[day]!)]))
  }, [daily, from, to])
  const key = JSON.stringify([from, to, target, timeZone, categoryId, tagId, revision, snapshot]) + periodRates
  const [answer, setAnswer] = useState<{ cache: typeof cache; key: string; data?: AnalyticsData; error?: string }>()
  useEffect(() => {
    if (!online || cache.has(key)) return
    const controller = new AbortController()
    const filter = { categoryId: categoryId ?? undefined, tagId: tagId ?? undefined }
    // Ответ другого периода уже исключён по ключу. Сбрасываем только ошибку
    // при повторе, иначе пустой ответ сам вызвал бы лишний рендер.
    if (answer?.error) setAnswer(undefined)
    const load = (afterRates: boolean) => getAnalytics(workspaceId, from, to, target, filter, controller.signal, afterRates)
    readReport(load, controller.signal, (data) => {
      if (!data.ratesPending) cache.set(key, data)
      if (cache.size > 40) cache.delete(cache.keys().next().value!)
      setAnswer({ cache, key, data })
    }).catch((reason) => {
      if (!controller.signal.aborted) setAnswer({ cache, key, error: reason instanceof ApiError ? reason.message : 'Сервер аналитики недоступен' })
    })
    return () => controller.abort()
  }, [cache, key, workspaceId, from, to, target, categoryId, tagId, online, retryEpoch])
  const active = answer?.cache === cache && answer.key === key ? answer : undefined
  const data = online ? cache.get(key) ?? active?.data : undefined
  const error = online && !data ? active?.error : undefined
  return { data, error, loading: online && !data && !error }
}

// Отпечаток списка расходов для ключа кэша ответов: те же поля, что раньше склеивались в строку на сотни килобайт,
// сведены в 64-битный хэш по схеме cyrb53. Одинаковые списки, в том числе в новом массиве, дают один ключ.
function expensesRevision(expenses:Expense[], report=false) {
  let first=0xdeadbeef^expenses.length,second=0x41c6ce57^expenses.length
  for(const expense of expenses){
    // Отчёт мог прийти до применения траты на сервере. При подтверждении version часто
    // остаётся той же, а серверный updatedAt отличает запись от локальной.
    const text=report
      ? JSON.stringify([expense.id,expense.updatedAt,expense.amountMinor,expense.currency,expense.categoryId,expense.occurredAt,expense.tagIds??[]])
      : `${expense.id}:${expense.version}:${expense.updatedAt}:${expense.deletedAt||''}:${expense.voidedAt||''}:${expense.amountMinor}:${expense.currency}:${expense.categoryId}:${expense.occurredAt}|`
    for(let index=0;index<text.length;index++){const code=text.charCodeAt(index);first=Math.imul(first^code,2654435761);second=Math.imul(second^code,1597334677)}
  }
  first=Math.imul(first^(first>>>16),2246822507)^Math.imul(second^(second>>>13),3266489909)
  second=Math.imul(second^(second>>>16),2246822507)^Math.imul(first^(first>>>13),3266489909)
  return `${expenses.length}:${(first>>>0).toString(36)}:${(second>>>0).toString(36)}`
}

type Point = { amountMinor: number; count: number }

function addPoint(points: Map<string, Point>, key: string, amountMinor: number) {
  const point = points.get(key)
  if (point) {
    point.amountMinor += amountMinor
    point.count++
  } else points.set(key, { amountMinor, count: 1 })
}

// Сравнениям нужна только сумма. Для открытого периода в этом же проходе собираем все разрезы.
function expenseTotal(source: AnalyticsSource, target: string, from: string, to: string, categoryId: string | null,
  tagId: string | null, timeZone: string, detail?: {
    daily: Map<string, Point>; categories: Map<string, Point>; tags: Map<string, Point>
    missing: Set<string>; expenseCount: number; convertedCount: number
  }) {
  const scale = 10 ** (source.currencies.find((item) => item.code === target)?.decimals ?? 2)
  const live = new Set(source.tags?.map((tag) => tag.id))
  let total = 0
  for (const expense of source.expenses) {
    if (!countsInTotals(expense) || expense.deletedAt || expense.voidedAt || (categoryId && expense.categoryId !== categoryId)) continue
    const date = localDateKey(expense.occurredAt, timeZone)
    if (date < from || date > to) continue
    const ids = (tagId || detail) && expense.tagIds?.length ? [...new Set(expense.tagIds)].filter((id) => live.has(id)) : []
    if (tagId && (tagId === UNTAGGED ? ids.length : !ids.includes(tagId))) continue
    if (detail) detail.expenseCount++
    if (!hasRate(source.rates, expense.currency, target, date)) {
      detail?.missing.add(expense.currency)
      continue
    }
    // В фокусе округляем долю исходной суммы, в легенде делим уже округлённую сумму записи.
    const parts = tagId && tagId !== UNTAGGED ? ids.length : 1
    const amount = shareMinor(convertExpense(expense, target, source.currencies, source.rates, date), parts, scale)
    total += amount
    if (!detail) continue
    detail.convertedCount++
    addPoint(detail.daily, date, amount)
    addPoint(detail.categories, expense.categoryId, amount)
    const keys = tagId ? [tagId] : ids.length ? ids : [UNTAGGED]
    for (const key of keys) addPoint(detail.tags, key, Math.round(amount / keys.length))
  }
  return total
}

export function fallbackAnalytics(source: AnalyticsSource, target: string, from: string, to: string, categoryId: string | null,
  tagId: string | null = null, timeZone = appTimeZone()): AnalyticsData {
  const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, amountMinor: 0, count: 0 }))
  const detail = {
    daily: new Map<string, Point>(), categories: new Map<string, Point>(), tags: new Map<string, Point>(),
    missing: new Set<string>(), expenseCount: 0, convertedCount: 0,
  }
  const totalMinor = expenseTotal(source, target, from, to, categoryId, tagId, timeZone, detail)
  const daily = [...detail.daily].map(([date, point]) => {
    const day = weekdays[(weekdayFromDateKey(date) + 1) % 7]!
    day.amountMinor += point.amountMinor
    day.count += point.count
    return { date, ...point }
  })
  const tags = new Map(source.tags?.map((item) => [item.id, item]))
  return {
    currency: target, from, to, totalMinor, expenseCount: detail.expenseCount, convertedCount: detail.convertedCount,
    rateDate: source.rates.date, missingCurrencies: [...detail.missing], daily, calendar: daily, weekdays,
    categories: source.categories.map(({ id, name, color }) => ({
      categoryId: id, name, color, ...(detail.categories.get(id) ?? { amountMinor: 0, count: 0 }),
    })),
    tags: [...detail.tags].map(([key, point]) => {
      const tag = tags.get(key)
      return { tagId: key === UNTAGGED ? null : key, name: key === UNTAGGED ? null : tag?.name ?? '',
        color: key === UNTAGGED ? null : tag?.color ?? null, ...point }
    }).sort((left, right) => right.amountMinor - left.amountMinor),
  }
}
