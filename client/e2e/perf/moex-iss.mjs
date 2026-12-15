// Локальные ответы ISS для стенда. Коды настоящие, имена и цены выдуманы.
const papers = [
  { name: 'Акция A', secid: 'SBER', board: 'TQBR', group: 'stock_shares', currency: 'SUR', price: 1840.35 },
  { name: 'Фонд C', secid: 'TMOS', board: 'TQBR', group: 'stock_ppif', currency: 'SUR', price: 27.10 },
  { name: 'Акция D', secid: 'SBERP', board: 'TQBR', group: 'stock_shares', currency: 'SUR', price: 43.25 },
]

const previous = (day) => {
  const date = new Date(day)
  do { date.setUTCDate(date.getUTCDate() - 1) } while ([0, 6].includes(date.getUTCDay()))
  return date.toISOString().slice(0, 10)
}

export function moexFixture(input) {
  const { pathname, searchParams } = new URL(input)
  if (pathname === '/iss/securities.json') {
    const q = searchParams.get('q').toLowerCase()
    if (q === 'сбой') return new Response(null, { status: 503 })
    const group = searchParams.get('group_by_filter')
    const matches = papers.filter((p) => p.group === group && `${p.name} ${p.secid}`.toLowerCase().includes(q))
    return Response.json({ securities: {
      columns: ['secid', 'shortname', 'isin', 'is_traded', 'primary_boardid'],
      data: matches.map((p) => [p.secid, p.name, null, 1, p.board]),
    } })
  }
  const paper = papers.find((p) => pathname.endsWith(`/boards/${p.board}/securities/${p.secid}.json`))
  if (pathname.startsWith('/iss/history/')) {
    const day = searchParams.get('from')
    const data = paper && day && ![0, 6].includes(new Date(day).getUTCDay()) ? [[day, paper.price, paper.price]] : []
    return Response.json({
      history: { columns: ['TRADEDATE', 'CLOSE', 'LEGALCLOSEPRICE'], data },
      'history.cursor': { columns: ['INDEX', 'TOTAL', 'PAGESIZE'], data: [[0, data.length, 100]] },
    })
  }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const live = ![0, 6].includes(new Date(today).getUTCDay())
  return Response.json({
    securities: { columns: ['SECID', 'PREVPRICE', 'PREVDATE', 'CURRENCYID', 'LOTSIZE'],
      data: paper ? [[paper.secid, paper.price, previous(today), paper.currency, 10]] : [] },
    marketdata: { columns: ['SECID', 'LAST', 'MARKETPRICE', 'UPDATETIME', 'SYSTIME'],
      data: paper ? [[paper.secid, live ? paper.price : null, null, '16:00:00', today + ' 16:15:00']] : [] },
  })
}
