import { useEffect, useRef, useState } from 'react'
import { WorkspaceApiError as ApiError, lookupMerchant } from '../workspace-api'
import type { CardTransaction, Category, MerchantLookup } from '../types'
import { ListSheet } from '../ui'
import { aiProblemText, aiProviderName } from '../ai'

const FAILURES: Record<string, string> = {
  AI_NO_MONEY: aiProblemText['no-money'], AI_KEY_REJECTED: aiProblemText['bad-key'], AI_PROVIDER_BROKEN: aiProblemText.broken, AI_PROVIDER_FAILED: 'Не ответил',
}

const host = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url } }

function failureText(reason: unknown): string {
  if (!(reason instanceof ApiError)) return 'Не удалось спросить'
  const failures = (reason.details as { failures?: Array<{ kind: MerchantLookup['provider']['kind']; model: string; code: string }> } | undefined)?.failures
  if (!failures?.length) return reason.message
  return failures.map((item) => `${item.kind === 'custom' ? item.model : aiProviderName(item)}: ${(FAILURES[item.code] ?? 'Не ответил').toLowerCase()}`).join('. ') + '.'
}

// «Что это?»: ответ ИИ о продавце. Категорию он только подсказывает — выбирает человек.
export function MerchantSheet({ workspaceId, transaction, categories, onPick, onAsked, onClose }: { workspaceId:string;transaction:CardTransaction;categories:Category[];onPick:(categoryId:string)=>void;onAsked:()=>void;onClose:()=>void }) {
  const [result,setResult]=useState<MerchantLookup|null>(null)
  const [busy,setBusy]=useState(true)
  const [error,setError]=useState('')
  const request=useRef<AbortController|null>(null)
  const ask=(refresh:boolean)=>{
    request.current?.abort()
    const controller=new AbortController();request.current=controller
    setBusy(true);setError('')
    lookupMerchant(workspaceId,transaction.id,refresh,controller.signal)
      .then((next)=>{if(controller.signal.aborted)return;setResult(next);setBusy(false);if(!next.cached)onAsked()})
      .catch((reason)=>{if(controller.signal.aborted)return;setError(failureText(reason));setBusy(false);onAsked()})
  }
  useEffect(()=>{setResult(null);ask(false);return()=>request.current?.abort()},[workspaceId,transaction.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const answer=result?.answer
  const category=answer?.categoryId?categories.find((item)=>item.id===answer.categoryId):undefined
  const place=answer?[answer.city,answer.country].filter(Boolean).join(', '):''
  return <ListSheet title="Что это?" onClose={onClose}>
    <p className="sheet-copy">{transaction.merchantName}</p>
    {busy&&<p className="management-state" role="status">Ищем в интернете…</p>}
    {!busy&&answer&&<div className="ai-answer">
      <p>{answer.found?answer.summary:`Надёжно определить не получилось. ${answer.summary}`}</p>
      {place&&<p className="ai-place">{place}</p>}
      {answer.found&&answer.confidence!=='high'&&<p className="ai-doubt">Уверенность {answer.confidence==='low'?'низкая':'средняя'} — проверьте.</p>}
      {!answer.searched&&<p className="ai-doubt">Ответ без поиска в интернете — проверьте.</p>}
      {answer.sources.length>0&&<p className="ai-sources">{answer.sources.map((url)=><a key={url} href={url} target="_blank" rel="noreferrer noopener">{host(url)}</a>)}</p>}
    </div>}
    {!busy&&category&&<button type="button" className="primary sheet-action" onClick={()=>{onPick(category.id);onClose()}}>Выбрать «{category.name}»</button>}
    {!busy&&error&&<p className="form-error" role="alert">{error}</p>}
    {!busy&&<button type="button" className="sheet-cancel sheet-action" onClick={()=>ask(Boolean(result))}>{result?'Спросить заново':'Повторить'}</button>}
    {!busy&&result&&<p className="ai-by">Ответил {result.provider.kind==='custom'?result.provider.model:`${aiProviderName(result.provider)} · ${result.provider.model}`}{result.cached?' · из памяти':''}</p>}
  </ListSheet>
}
