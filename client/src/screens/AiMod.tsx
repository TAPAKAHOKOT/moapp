import { useEffect, useId, useState } from 'react'
import { WorkspaceApiError as ApiError, addAiProvider, checkAiProvider, getAiSettings, moveAiProvider, removeAiProvider, updateAiProvider } from '../workspace-api'
import type { AiFormat, AiKind, AiProblem, AiProvider, AiSettings } from '../types'
import { CardMark, ChevronIcon, ListSheet, Select, tap, useConfirm } from '../ui'
import { aiProblemText, aiProviderName, errorWithDetail } from '../ai'

// Мод «Разбор с ИИ» в шите: провайдеры по порядку (первый — основной, остальные запасные) и форма одного из них.
export function AiSheet({ workspaceId, online, onSettings, onRemove, onClose }: { workspaceId:string;online:boolean;onSettings:(settings:AiSettings)=>void;onRemove:()=>Promise<void>;onClose:()=>void }) {
  const [settings,setSettings]=useState<AiSettings|null>(null)
  const [editing,setEditing]=useState<AiProvider|'new'|null>(null)
  const [kind,setKind]=useState<AiKind>('claude')
  const [format,setFormat]=useState<AiFormat>('anthropic')
  const [baseUrl,setBaseUrl]=useState('')
  const [model,setModel]=useState('')
  const [apiKey,setApiKey]=useState('')
  const [busy,setBusy]=useState<'save'|'check'|'other'|null>(null)
  const [error,setError]=useState('')
  const [feedback,setFeedback]=useState('')
  const formId=useId()
  const {confirm,confirmation}=useConfirm()
  const apply=(next:AiSettings)=>{setSettings(next);onSettings(next)}
  useEffect(()=>{
    const controller=new AbortController()
    getAiSettings(workspaceId,controller.signal).then((next)=>{if(!controller.signal.aborted)apply(next)})
      .catch((reason)=>{if(!controller.signal.aborted)setError(reason instanceof ApiError?reason.message:'Не удалось загрузить провайдеров')})
    return()=>controller.abort()
  },[workspaceId]) // eslint-disable-line react-hooks/exhaustive-deps
  const providers=settings?.providers??[]
  const preset=settings?.presets.find((item)=>item.kind===kind)
  const current=editing&&editing!=='new'?providers.find((item)=>item.id===editing.id):undefined
  const open=(provider:AiProvider|'new')=>{
    const next=provider==='new'?settings?.presets[0]:provider
    setEditing(provider);setKind(next?.kind??'claude');setFormat(next?.format??'anthropic')
    setBaseUrl(provider==='new'?'':provider.baseUrl);setModel(provider==='new'?settings?.presets[0]?.models[0]??'':provider.model)
    setApiKey('');setError('');setFeedback('')
  }
  const close=()=>{setEditing(null);setApiKey('');setError('');setFeedback('')}
  const chooseKind=(value:AiKind)=>{
    const next=settings?.presets.find((item)=>item.kind===value)
    setKind(value);setFormat(next?.format??'anthropic');setModel(next?.models[0]??'');setError('')
  }
  const run=async(what:'save'|'check'|'other',action:()=>Promise<AiSettings>,done:(next:AiSettings)=>void,fallback:string)=>{
    setBusy(what);setError('');setFeedback('')
    try{const next=await action();apply(next);done(next)}
    catch(reason){
      setError(errorWithDetail(reason,fallback))
      // Неудачная проверка могла что-то записать на сервере: перечитываем список.
      await getAiSettings(workspaceId).then(apply,()=>{})
    }
    finally{setBusy(null)}
  }
  const save=(event:React.FormEvent)=>{
    event.preventDefault()
    if(!model.trim()||(kind==='custom'&&!baseUrl.trim()))return setError('Заполните адрес и модель.')
    if(editing==='new'&&!apiKey.trim())return setError('Введите API-ключ.')
    const draft={model:model.trim(),...(kind==='custom'?{format,baseUrl:baseUrl.trim()}:{}),...(apiKey.trim()?{apiKey:apiKey.trim()}:{})}
    void run('save',()=>editing==='new'
      ?addAiProvider(workspaceId,{kind,...draft,apiKey:apiKey.trim()})
      :updateAiProvider(workspaceId,current!.id,draft),()=>{close();tap(6)},'Не удалось сохранить провайдера')
  }
  const remove=async()=>{
    if(!current||!await confirm({title:'Удалить провайдера?',message:'Ключ забудется.',confirmLabel:'Удалить',danger:true}))return
    void run('other',()=>removeAiProvider(workspaceId,current.id),close,'Не удалось удалить провайдера')
  }
  const removeMod=async()=>{
    if(!await confirm({title:'Убрать разбор с ИИ?',message:'Ключи и полученные ответы забудутся. Операции и расходы не изменятся.',confirmLabel:'Убрать',danger:true}))return
    setBusy('other');setError('')
    try{await onRemove()}
    catch(reason){setError(reason instanceof ApiError?reason.message:'Не удалось убрать мод')}
    finally{setBusy(null)}
  }
  const index=current?providers.indexOf(current):-1
  const role=(provider:AiProvider)=>{
    if(!provider.enabled)return 'Выключен'
    if(provider.problem)return aiProblemText[provider.problem as AiProblem]
    const place=providers.filter((item)=>item.enabled).indexOf(provider)
    return place===0?'Основной':`Запасной ${place}`
  }
  return <ListSheet title="Разбор с ИИ" tall={Boolean(editing)} dismissible={!busy} onClose={onClose}>
    {!editing?<>
      <p className="sheet-copy">«Что это?» в разборе ищет продавца в интернете. Спрашиваем первого провайдера; не ответил — следующего.</p>
      {!settings&&!error&&<p className="management-state" role="status">{online?'Загружаем…':'Нужна сеть'}</p>}
      {providers.length>0&&<div className="settings-list ai-providers"><div className="settings-rows">{providers.map((provider)=><button type="button" className="mod-row" key={provider.id} onClick={()=>{tap(4);open(provider)}}>
        <CardMark source="ai"/>
        <span><b>{aiProviderName(provider)}</b><small className={provider.enabled&&provider.problem?'warn':undefined}>{role(provider)} · {provider.model}</small></span>
        <ChevronIcon/>
      </button>)}</div></div>}
      {settings&&providers.length<settings.maxProviders&&<button type="button" className="primary sheet-action" disabled={!online||Boolean(busy)} onClick={()=>open('new')}>{providers.length?'Добавить запасного':'Добавить провайдера'}</button>}
      {error&&<p className="form-error" role="alert">{error}</p>}
      <button type="button" className="danger-link sheet-action" disabled={!online||Boolean(busy)} onClick={()=>void removeMod()}>Убрать мод</button>
    </>:<>
      <div className="sheet-body">
        {current?.problem&&<p className="form-error" role="alert">{aiProblemText[current.problem]}</p>}
        <form id={formId} className="integration-form" onSubmit={save}>
          {editing==='new'&&<label>Провайдер<Select label="Провайдер" value={kind} disabled={Boolean(busy)} onChange={(value)=>chooseKind(value as AiKind)} options={[...(settings?.presets??[]).map((item)=>({value:item.kind as string,label:item.label})),{value:'custom',label:'Свой адрес'}]}/></label>}
          {kind==='custom'?<>
            <label>Формат<Select label="Формат" value={format} disabled={Boolean(busy)} onChange={(value)=>setFormat(value as AiFormat)} options={[{value:'anthropic',label:'Как Claude (Messages)'},{value:'openai',label:'Как OpenAI (Responses)'}]}/></label>
            <label>Адрес<input type="url" inputMode="url" autoCapitalize="none" autoComplete="off" placeholder={format==='openai'?'https://example.com/v1':'https://example.com'} value={baseUrl} disabled={Boolean(busy)} maxLength={300} onChange={(event)=>setBaseUrl(event.target.value)}/></label>
            <label>Модель<input autoCapitalize="none" autoComplete="off" value={model} disabled={Boolean(busy)} maxLength={100} onChange={(event)=>setModel(event.target.value)}/></label>
          </>:<label>Модель<Select label="Модель" value={model} disabled={Boolean(busy)} onChange={setModel} options={(preset?.models??[]).map((item)=>({value:item,label:item}))}/></label>}
          <label>API-ключ<input type="password" autoComplete="new-password" placeholder={editing==='new'?'':'Пусто — оставить прежний'} value={apiKey} disabled={Boolean(busy)} maxLength={500} onChange={(event)=>setApiKey(event.target.value)}/></label>
        </form>
        <small className="integration-meta">При сохранении делаем пробный запрос с поиском: он платный, как обычный вопрос.</small>
        {current&&<div className="ai-actions">
          <button type="button" disabled={!online||Boolean(busy)} onClick={()=>void run('check',()=>checkAiProvider(workspaceId,current.id),(next)=>setFeedback(next.providers.find((item)=>item.id===current.id)?.problem?'':'Работает'),'Не удалось проверить')}>{busy==='check'?'Проверяем…':'Проверить'}</button>
          <button type="button" disabled={!online||Boolean(busy)} onClick={()=>void run('other',()=>updateAiProvider(workspaceId,current.id,{enabled:!current.enabled}),()=>{},'Не удалось изменить провайдера')}>{current.enabled?'Выключить':'Включить'}</button>
          {index>0&&<button type="button" disabled={!online||Boolean(busy)} onClick={()=>void run('other',()=>moveAiProvider(workspaceId,current.id,'up'),()=>{},'Не удалось переставить')}>Выше</button>}
          {index<providers.length-1&&<button type="button" disabled={!online||Boolean(busy)} onClick={()=>void run('other',()=>moveAiProvider(workspaceId,current.id,'down'),()=>{},'Не удалось переставить')}>Ниже</button>}
          <button type="button" className="danger" disabled={!online||Boolean(busy)} onClick={()=>void remove()}>Удалить</button>
        </div>}
        {feedback&&<p className="inline-feedback" role="status">{feedback}</p>}
        {error&&<p className="form-error" role="alert">{error}</p>}
      </div>
      <button form={formId} className="primary" disabled={Boolean(busy)||!online}>{busy==='save'?'Проверяем…':'Сохранить'}</button>
      <button type="button" className="sheet-cancel" disabled={Boolean(busy)} onClick={close}>Назад</button>
    </>}
    {confirmation}
  </ListSheet>
}
