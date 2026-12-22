import type { WorkspaceBootstrap } from '../types'
import { useEffect, useRef, useState } from 'react'
import { WorkspaceApiError as ApiError, classifyCardTransaction, ignoreCardTransaction, listCardTransactions, recordedSplitParts, splitCardTransaction, undoCardTransaction, unsplitCardTransaction, type RecordedSplitPart } from '../workspace-api'
import type { CardTransaction, Category, Currency, Expense, ScreenOrder, Tag } from '../types'
import { CardMark, Toast, tap, useConfirm, useToast } from '../ui'
import { amountNumber, amountSize, pluralRu } from '../format'
import { ExtrasRow, NoteSheet, TAG_COLORS, createTagOrReuse } from '../tags'
import { CategorySheet, CategoryTiles, saveButtonLabel } from './Entry'
import { SplitSheet } from './Split'
import { MerchantSheet } from './MerchantSheet'
import { categoryLayout, DEBT_CATEGORY, entryTiles, type TileCategory } from '../screen-order'

export type ReviewAction={transaction:CardTransaction;expenses?:Expense[];categoryId?:string;comment:string;tagIds:string[]}

export function CardReviewView({ bootstrap, workspaceId, categories, currencies, tags=[], categoryOrder, tagOrder, onTag=()=>{}, online, onExpenses, onExpensesUndo, onStatus, pendingCount=0, active=true, ai=false, onAiAsked=()=>{} }: {bootstrap?:WorkspaceBootstrap;workspaceId:string;categories:Category[];currencies:Currency[];tags?:Tag[];categoryOrder?:ScreenOrder;tagOrder?:ScreenOrder;onTag?:(tag:Tag)=>void;online:boolean;onExpenses:(expenses:Expense[])=>void;onExpensesUndo:(expenseIds:string[])=>void;onStatus:(status:{pendingCount:number})=>void;pendingCount?:number;active?:boolean;ai?:boolean;onAiAsked?:()=>void}) {
  const [items,setItems]=useState<CardTransaction[]>([])
  const [comment,setComment]=useState('')
  const [noteSheet,setNoteSheet]=useState(false)
  const [selectedCategoryId,setSelectedCategoryId]=useState<string|null>(null)
  const [categorySheet,setCategorySheet]=useState(false)
  const [splitSheet,setSplitSheet]=useState(false)
  const [merchantSheet,setMerchantSheet]=useState(false)
  const [splitError,setSplitError]=useState('')
  const [selectedTagIds,setSelectedTagIds]=useState<string[]>([])
  const [loadState,setLoadState]=useState<'loading'|'failed'|'ready'>('loading')
  const [attempt,setAttempt]=useState(0)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const {toast:notice,notify,dismiss}=useToast()
  const {confirm,confirmation}=useConfirm()
  const current=items[0]
  // Ряд категорий повторяет «Расход» этого человека: его плитки, остальные — в шите за «Ещё N».
  const {shown:main,more:additional}=entryTiles(categoryLayout(categories),categoryOrder,!bootstrap || bootstrap.settings?.expenseDebtHidden)
  useEffect(()=>{
    const controller=new AbortController()
    setLoadState('loading')
    listCardTransactions(workspaceId,controller.signal).then((result)=>{
      if(controller.signal.aborted)return
      setItems(result.transactions)
      setLoadState('ready')
      onStatus({pendingCount:result.pendingCount})
    }).catch(()=>{if(!controller.signal.aborted)setLoadState('failed')})
    return()=>controller.abort()
  },[workspaceId,attempt]) // eslint-disable-line react-hooks/exhaustive-deps
  // A sync elsewhere (Settings, the server scheduler) can add or settle items while this view is mounted.
  // Re-read the queue when the tab is opened or the known count outgrows what is loaded, merging so the
  // item under review, the local order and the draft note survive; only the server's newest state wins per item.
  const refreshing=useRef(false)
  useEffect(()=>{
    if(loadState!=='ready'||busy||!online||!active||refreshing.current)return
    const controller=new AbortController();refreshing.current=true
    listCardTransactions(workspaceId,controller.signal).then((result)=>{
      if(controller.signal.aborted)return
      const fresh=new Map(result.transactions.map((item)=>[item.id,item]))
      setItems((value)=>{const kept=value.filter((item)=>fresh.has(item.id)).map((item)=>fresh.get(item.id)!);const seen=new Set(kept.map((item)=>item.id));return [...kept,...result.transactions.filter((item)=>!seen.has(item.id))]})
      onStatus({pendingCount:result.pendingCount})
    }).catch(()=>{/* the queue already on screen stays usable; the next trigger retries */}).finally(()=>{refreshing.current=false})
    return()=>{controller.abort();refreshing.current=false}
  },[active,pendingCount,workspaceId]) // eslint-disable-line react-hooks/exhaustive-deps
  const chooseCategory=(category:TileCategory)=>{
    tap(6)
    setSelectedCategoryId(category.id)
    setCategorySheet(false)
  }
  const resetDraft=()=>{setComment('');setSelectedCategoryId(null);setSelectedTagIds([]);setCategorySheet(false);setNoteSheet(false);setSplitSheet(false);setSplitError('');setMerchantSheet(false)}
  const removeCurrent=(transaction:CardTransaction,pendingCount:number)=>{setItems((value)=>value.filter((item)=>item.id!==transaction.id));resetDraft();onStatus({pendingCount})}
  const undo=async(action:ReviewAction)=>{
    if(busy||!online)return;setBusy(true);setError('')
    try{const result=await undoCardTransaction(workspaceId,action.transaction.id,action.expenses);if(result.undoneExpenseIds?.length)onExpensesUndo(result.undoneExpenseIds);setItems((value)=>[result.transaction,...value.filter((item)=>item.id!==result.transaction.id)]);setComment(action.comment);setSelectedCategoryId(action.categoryId??null);setSelectedTagIds(action.tagIds);onStatus({pendingCount:result.pendingCount});tap(6)}
    catch(reason){setError(reason instanceof ApiError?reason.message:'Не удалось отменить последнее действие')}
    finally{setBusy(false)}
  }
  const classify=async(categoryId:string)=>{
    if(!current||busy||!online)return;const transaction=current;const action:ReviewAction={transaction,categoryId,comment,tagIds:selectedTagIds};setSelectedCategoryId(categoryId);setBusy(true);setError('')
    try {
      const loan = categoryId === DEBT_CATEGORY.id
      const result = await classifyCardTransaction(workspaceId, transaction.id, categoryId, comment, selectedTagIds)
      action.expenses = result.expenses
      onExpenses(result.expenses)
      removeCurrent(transaction, result.pendingCount)
      notify(loan ? 'Займ записан' : 'Расход добавлен', { label: 'Отменить', run: () => void undo(action) })
      tap(8)
    }
    catch(reason){setError(reason instanceof ApiError?reason.message:'Не удалось сохранить расход')}
    finally{setBusy(false)}
  }
  /*
   * «Разделить» ничего не записывает: платёж заменяется своими частями, и каждая встаёт в очередь
   * обычной строкой — категорию, теги и заметку она получает на этой же карточке, как любая операция.
   */
  const split=async(amounts:number[])=>{
    if(!current||busy||!online)return;const transaction=current;setBusy(true);setSplitError('')
    try{
      const result=await splitCardTransaction(workspaceId,transaction.id,amounts)
      setItems((value)=>[...result.transactions,...value.filter((item)=>item.id!==transaction.id)])
      resetDraft();onStatus({pendingCount:result.pendingCount});tap(8)
      notify(`Платёж разделён на ${result.transactions.length} ${pluralRu(result.transactions.length,['часть','части','частей'])}`)
    }
    catch(reason){setSplitError(reason instanceof ApiError?reason.message:'Не удалось разделить платёж')}
    finally{setBusy(false)}
  }
  /*
   * «Собрать части» возвращает платёж целиком: части исчезают вместе со своими черновиками.
   * Записанная часть не пропадает молча — шит снизу называет её и предлагает удалить запись тут же,
   * а повторный запрос несёт расходы с версиями, чтобы правку с другого устройства не снесло вслепую.
   */
  const unsplit=async(expenses:Array<{id:string;version:number}>=[])=>{
    if(!current||busy||!online)return;const transaction=current;setBusy(true);setError('')
    let recorded:RecordedSplitPart[]=[]
    try{
      const result=await unsplitCardTransaction(workspaceId,transaction.id,expenses)
      if(result.undoneExpenseIds.length)onExpensesUndo(result.undoneExpenseIds)
      setItems((value)=>[result.transaction,...value.filter((item)=>!result.removedTransactionIds.includes(item.id))])
      resetDraft();onStatus({pendingCount:result.pendingCount});tap(6)
      if(result.undoneExpenseIds.length)notify(`Платёж собран, ${result.undoneExpenseIds.length>1?'записи частей удалены':'запись части удалена'}`)
    }
    catch(reason){
      recorded=recordedSplitParts(reason)
      if(!recorded.length)setError(reason instanceof ApiError?reason.message:'Не удалось собрать части платежа')
    }
    finally{setBusy(false)}
    if(recorded.length)await askRecorded(recorded)
  }
  const askRecorded=async(recorded:RecordedSplitPart[])=>{
    const claims=recorded.flatMap((part)=>part.expenses.map((expense)=>({id:expense.id,version:expense.version})))
    const listing=recorded.flatMap((part)=>part.expenses.map((expense)=>{
      const category=expense.categoryId===DEBT_CATEGORY.id ? DEBT_CATEGORY : categories.find((item)=>item.id===expense.categoryId)
      return `часть ${part.splitIndex} — ${amountNumber(expense.amountMinor,expense.currency,currencies)} ${expense.currency}${category?`, ${category.name}`:''}`
    })).join('; ')
    const many=claims.length>1
    if(await confirm({
      title:many?'Части уже записаны':'Часть уже записана',
      message:`В истории ${many?'лежат':'лежит'}: ${listing}. Чтобы собрать платёж целиком, ${many?'эти записи':'эту запись'} придётся удалить.`,
      confirmLabel:many?'Удалить записи и собрать':'Удалить запись и собрать',
      danger:true
    }))await unsplit(claims)
  }
  const ignore=async()=>{
    if(!current||busy||!online||!await confirm({title:'Это не расход?',message:'Операция исчезнет из очереди и не попадёт в историю. Сразу после этого её можно вернуть.',confirmLabel:'Это не расход',danger:true}))return
    const transaction=current;const action:ReviewAction={transaction,comment,categoryId:selectedCategoryId??undefined,tagIds:selectedTagIds};setBusy(true);setError('');try{const result=await ignoreCardTransaction(workspaceId,transaction.id);removeCurrent(transaction,result.pendingCount);notify('Операция не записана как расход',{label:'Вернуть',run:()=>void undo(action)})}catch(reason){setError(reason instanceof ApiError?reason.message:'Не удалось пропустить операцию')}finally{setBusy(false)}
  }
  // «Пропустить» просто ставит операцию в конец очереди: отдельного понятия «отложено» нет.
  const skip=()=>{if(!current||busy||items.length<2)return;setItems((value)=>[...value.slice(1),value[0]!]);resetDraft();tap(5)}
  const save=current?saveButtonLabel({amount:String(current.amountMinor/10**(currencies.find((item)=>item.code===current.currency)?.decimals??2)),currency:current.currency,categoryId:selectedCategoryId,editing:false,dirty:true,currencies}):null
  return <><section className="page card-review-page" aria-labelledby="card-review-title">
    <h1 className="sr-only" id="card-review-title">Операции с карт</h1>
    {loadState==='failed'?<div className="review-done">
      <h3 role="alert">Не удалось загрузить платежи</h3>
      <button type="button" className="primary" disabled={!online} onClick={()=>setAttempt((value)=>value+1)}>Повторить</button>
    </div>:loadState==='loading'?<p className="management-state" role="status">Загружаем операции…</p>:current?(()=>{const amountText=amountNumber(current.amountMinor,current.currency,currencies);return <>
      <header className="topline review-topline"><div><p className="eyebrow">В очереди · {items.length}</p><p className="review-date">{new Date(current.occurredAt).toLocaleString('ru-RU',{weekday:'short',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'})}</p></div>{current.splitIndex&&current.splitCount?<span className="review-part">Часть {current.splitIndex} из {current.splitCount}</span>:null}</header>
      <div className="amount-row"><output className="amount-value" data-size={amountSize(amountText)} aria-label="Сумма">{amountText}</output><span className="review-currency">{current.currency}</span></div>
      <div className="review-scroll">
      {/* Мерчант и предупреждение делят слот постоянной высоты: очередь разбирают пачкой, и
          кнопка сохранения не должна ездить от операции к операции. */}
      <div className="review-operation">
        <article className={ai&&current.merchantName?'review-merchant askable':'review-merchant'}>
          <CardMark source={current.source}/><div><h3>{current.merchantName||'Без названия продавца'}</h3><p>{current.type==='atm'?'Снятие наличных':current.merchantCategory||'Покупка'}{current.merchantCity?` · ${[current.merchantCity,current.merchantCountry].filter(Boolean).join(', ')}`:''}</p></div>
          {ai&&current.merchantName&&<button type="button" className="review-ask" disabled={busy||!online} onClick={()=>{tap(4);setMerchantSheet(true)}}>Что это?</button>}
        </article>
        {!current.settled&&<p className="review-pending-note">Ожидает списания · сумма может уточниться после расчёта</p>}
      </div>
      <CategoryTiles main={main} additional={additional} selectedId={selectedCategoryId} disabled={busy}
        onPick={chooseCategory} onMore={()=>setCategorySheet(true)}/>
      <ExtrasRow tags={tags} order={tagOrder} selected={selectedTagIds} note={comment} disabled={busy} online={online} onChange={setSelectedTagIds} onNote={()=>setNoteSheet(true)} onCreate={(name)=>createTagOrReuse(workspaceId,name,TAG_COLORS[tags.length%TAG_COLORS.length]??null,onTag)}/>
      </div>
      <button type="button" className="primary review-save" disabled={busy||!online||!save?.canSave} onClick={()=>{if(selectedCategoryId)void classify(selectedCategoryId)}}>{busy?'Сохраняем…':save?.label}</button>
      {/* Одним платежом закрывают сразу две категории. У части первая кнопка предлагает обратное действие:
          собрать платёж целиком, если разделили не так. Делить часть ещё раз нельзя — сначала собрать. */}
      <div className="review-secondary three">{current.splitIndex
        ?<button type="button" disabled={busy||!online} onClick={()=>void unsplit()}>Собрать части</button>
        :<button type="button" disabled={busy||!online} onClick={()=>{tap(6);setSplitError('');setSplitSheet(true)}}>Разделить</button>}<button type="button" disabled={busy||items.length<2} onClick={skip}>Пропустить</button><button type="button" disabled={busy||!online} onClick={()=>void ignore()}>Это не расход</button></div>
      {categorySheet&&<CategorySheet categories={additional} selectedId={selectedCategoryId??undefined} onClose={()=>setCategorySheet(false)} onPick={chooseCategory}/>}
      {merchantSheet&&<MerchantSheet workspaceId={workspaceId} transaction={current} categories={[...main,...additional].filter((item):item is Category=>item.id!==DEBT_CATEGORY.id)} onPick={setSelectedCategoryId} onAsked={onAiAsked} onClose={()=>setMerchantSheet(false)}/>}
      {noteSheet&&<NoteSheet value={comment} onClose={()=>setNoteSheet(false)} onSave={(note)=>{setComment(note);setNoteSheet(false)}}/>}
      {splitSheet&&<SplitSheet totalMinor={current.amountMinor} currency={current.currency} currencies={currencies} busy={busy} error={splitError} onClose={()=>{setSplitSheet(false);setSplitError('')}} onSubmit={(amounts)=>void split(amounts)}/>}
    </>})():<div className="review-done"><span>✓</span><h3>Всё разобрано</h3><p>Новые операции появятся после обновления карты или новой выписки.</p></div>}
    {!online&&<p className="management-state" role="status">Для сохранения нужна сеть</p>}
    {error&&<p className="form-error" role="alert">{error}</p>}
  </section>{notice&&<Toast toast={notice} onDismiss={dismiss}/>} {confirmation}</>
}
