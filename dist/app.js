import {config} from './config.js';
const $=id=>document.getElementById(id);
const form=$('request'), login=$('login'), submit=$('submit'), prompt=$('prompt');
const enabled=Boolean(config.url&&config.key);
let session=null, attachments=[], sending=false, resume=null, authRefresh=null, preparing=false;
const maxFiles=5, fileInput=$('file');
const storageKey='illustration-bureau-session';
const statuses={draft:'Не отправлена: загрузка не завершена',pending:'Ожидает',processing:'В работе',done:'Готово',failed:'Ошибка'};
const types={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',pdf:'application/pdf',txt:'text/plain'};
function message(s='',error=false){$('message').textContent=s;$('message').classList.toggle('error',error);}
const authLock=storageKey+'-refresh';
const invalidSessionCodes=new Set(['refresh_token_not_found','refresh_token_already_used','session_not_found','session_expired','user_not_found','user_banned']);
let persistent=false;
try { const probe=storageKey+'-probe';localStorage.setItem(probe,'1');localStorage.removeItem(probe);persistent=true; }catch{}
function decodeSession(raw){
  try{
    const s=JSON.parse(raw);
    return s?.user?.id&&s.access_token&&(s.refresh_token||s.expires_at>Date.now()/1000)?s:null;
  }catch{return null;}
}
function storedSession(){return decodeSession(localStorage.getItem(storageKey));}
function state(s,persist=true){
  const old=session;session=s;
  if(persist){
    try { if(s&&persistent)localStorage.setItem(storageKey,JSON.stringify(s));else if(persistent)localStorage.removeItem(storageKey); }catch{persistent=false;}
    try { sessionStorage.removeItem(storageKey); }catch{}
  }
  login.hidden=!enabled||!!s; form.hidden=enabled&&!s;
  $('history').hidden=!s; $('logout').hidden=!s; submit.disabled=!enabled||sending||preparing;
  if(!s||(old&&old.user.id!==s.user.id)){$('jobs').replaceChildren();leaveResume();}
}
function sameToken(a,b){return a?.access_token===b?.access_token&&a?.refresh_token===b?.refresh_token;}
function syncSession(){
  if(!persistent)return;
  try { const s=storedSession();if(!sameToken(session,s))state(s,false); }catch{}
}
function withAuthLock(fn){return navigator.locks?.request?navigator.locks.request(authLock,fn):fn();}
function headersFor(s){return {apikey:config.key,...(s?.access_token?{Authorization:'Bearer '+s.access_token}:{})};}
const json=(method,data,prefer)=>({method,body:JSON.stringify(data),type:'application/json',prefer});
function normalizedSession(s){
  const until=Number(s.expires_at)|| (s.expires_in?Math.floor(Date.now()/1000)+Number(s.expires_in):0);
  return {...s,expires_at:until};
}
function due(s){return !!s?.expires_at&&s.expires_at<=Date.now()/1000+30;}
async function renew(s){
  if(authRefresh?.from===s)return authRefresh.promise;
  if(!sameToken(session,s))return session?.user?.id===s.user.id;
  const entry={from:s};
  entry.promise=withAuthLock(async()=>{
    syncSession();
    if(!sameToken(session,s))return session?.user?.id===s.user.id;
    if(!s.refresh_token){state(null);return false;}
    const r=await fetch(config.url+'/auth/v1/token?grant_type=refresh_token',{method:'POST',headers:{apikey:config.key,'Content-Type':'application/json'},body:JSON.stringify({refresh_token:s.refresh_token}),signal:AbortSignal.timeout(15000)});
    syncSession();
    if(!sameToken(session,s))return session?.user?.id===s.user.id;
    if(!r.ok){
      const err=await r.json().catch(()=>({}));
      if([400,401,403].includes(r.status)&&invalidSessionCodes.has(err.error_code||err.code)){
        syncSession();if(sameToken(session,s))state(null);
      }
      return session?.user?.id===s.user.id&&!sameToken(session,s);
    }
    const next=await r.json();
    syncSession();
    if(!sameToken(session,s)||next.user?.id!==s.user.id||!next.access_token||!next.refresh_token)return false;
    state(normalizedSession(next));return true;
  }).finally(()=>{if(authRefresh===entry)authRefresh=null;});
  authRefresh=entry;return entry.promise;
}
async function request(path,opts={}){
  const before=session;const auth=path.startsWith('/auth/');
  if(!auth&&due(before)&&!await renew(before))throw Error(session?'auth_unavailable':'session_expired');
  if(!auth&&before?.user?.id!==session?.user?.id)throw Error('session_expired');
  async function send(s){
    const headers=headersFor(s);
    if(opts.type)headers['Content-Type']=opts.type;
    if(opts.prefer)headers.Prefer=opts.prefer;
    return fetch(config.url+path,{method:opts.method||'GET',headers,body:opts.body,signal:opts.signal});
  }
  const used=session;let r=await send(used);
  if(!auth&&r.status===401&&used&&await renew(used)&&session?.user?.id===used.user.id)r=await send(session);
  if(!r.ok){
    const err=await r.json().catch(()=>({}));const error=Error(err.message||err.msg||err.error_description||'Не удалось выполнить запрос.');
    error.status=r.status;throw error;
  }
  return r;
}
async function api(path,opts={}){
  const r=await request(path,opts);
  const body=await r.text();return body?JSON.parse(body):null;
}
const fields='id,prompt,status,result_path,created_at,input_path,extra_input_paths';
const requestUrl='/rest/v1/image_requests';
const requestById=id=>requestUrl+'?id=eq.'+encodeURIComponent(id);
const readJob=async id=>(await api(requestById(id)+'&select='+fields))?.[0];
function classifyRequestError(error,stage){
  if(error?.status>=400&&error.status<=599)return {error_kind:'http',http_status:error.status};
  if(error?.message==='session_expired')return {error_kind:'session'};
  if(stage==='file_read')return {error_kind:'file_read'};
  if(error?.name==='TimeoutError'||error?.name==='AbortError')return {error_kind:'timeout'};
  if(error?.name==='TypeError')return {error_kind:'network_or_cors'};
  if(error?.message==='not confirmed')return {error_kind:'not_confirmed'};
  return {error_kind:'unknown'};
}
function requestLogger(id,owner){
  const attempt=crypto.randomUUID();let step=0;
  return (event,detail={})=>{
    if(session?.user?.id!==owner||!session.access_token)return;
    const body=JSON.stringify({request_id:id,attempt_id:attempt,step:++step,event,...detail});
    // Diagnostics are best effort: never delay upload or change authentication state.
    void fetch(config.url+'/rest/v1/image_request_events',{
      method:'POST',headers:{...headersFor(session),'Content-Type':'application/json',Prefer:'return=minimal'},body,keepalive:true
    }).catch(()=>{});
  };
}
function expectedPaths(row){return [row.input_path,...(row.extra_input_paths||[])].filter(Boolean);}
function extension(path){return path.split('.').pop();}
async function missingPaths(row){
  const prefix=session.user.id;
  const objects=await api('/storage/v1/object/list/image-request-inputs',json('POST',{prefix,search:row.id,limit:10,offset:0}));
  const uploaded=new Set(objects.map(o=>prefix+'/'+o.name));
  return expectedPaths(row).filter(path=>!uploaded.has(path));
}
async function startResume(row){
  if(!session||sending||preparing)return;
  preparing=true;submit.disabled=true;
  message('Проверяю, какие файлы сохранились…');
  const owner=session.user.id;
  try{
    const latest=await readJob(row.id);
    if(!latest||latest.status!=='draft'){await refreshSafely();message('Заявка больше не является черновиком. Проверь её статус в списке.');return;}
    const missing=await missingPaths(latest);
    if(session?.user?.id!==owner)return;
    resume={job:latest,missing}; attachments=[];prompt.value=latest.prompt;prompt.readOnly=true;
    prompt.dispatchEvent(new Event('input'));renderFiles();
    message(missing.length?'Добавь недостающие файлы и нажми «Продолжить отправку».':'Все файлы уже сохранены. Нажми «Продолжить отправку», чтобы поставить заявку в очередь.');
    prompt.scrollIntoView({block:'center'});
  }catch{message('Не удалось проверить черновик. Обнови список и попробуй снова.',true);}
  finally{preparing=false;submit.disabled=!enabled;}
}
function leaveResume(){
  resume=null;attachments=[];form.reset();prompt.readOnly=false;
  prompt.dispatchEvent(new Event('input'));renderFiles();
}
async function refresh(){
  if(!session)return;
  const owner=session.user.id;
  const [submitted,drafts]=await Promise.all([
    api(requestUrl+'?select='+fields+'&status=neq.draft&order=created_at.desc,id.desc&limit=20'),
    api(requestUrl+'?select='+fields+'&status=eq.draft&order=created_at.desc,id.desc&limit=20')
  ]);
  if(session?.user?.id!==owner)return;
  const rows=[...submitted,...drafts].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)||b.id.localeCompare(a.id));
  $('jobs').replaceChildren(...(rows.length?rows.map(row=>{
    const li=document.createElement('li'), title=document.createElement('span'), small=document.createElement('small');
    title.textContent=row.prompt.length>130?row.prompt.slice(0,130)+'…':row.prompt;
    small.textContent=(statuses[row.status]||'Ожидает')+' · '+new Date(row.created_at).toLocaleString('ru')+' · № '+row.id.slice(0,8);
    li.append(title,small);
    if(row.status==='draft'){
      const retry=document.createElement('button');retry.type='button';retry.className='link';
      retry.textContent='Продолжить отправку';retry.onclick=()=>startResume(row);li.append(retry);
    }
    if(row.status==='done'&&row.result_path){
      const download=document.createElement('button');download.type='button';download.className='link';download.textContent='Скачать картинку';
      download.onclick=async()=>{
        download.disabled=true;message();
        try{
          const path=row.result_path;
          if(!session||!path.startsWith(session.user.id+'/')||!/^[-a-f0-9]+\/[-a-f0-9]+[.](png|jpg|webp)$/.test(path))throw Error('invalid path');
          const response=await request('/storage/v1/object/authenticated/image-request-results/'+path);
          if(!response.ok)throw Error('download failed');
          const blob=await response.blob();if(!['image/png','image/jpeg','image/webp'].includes(blob.type))throw Error('invalid result');
          const url=URL.createObjectURL(blob), a=document.createElement('a');a.href=url;a.download='illustration.'+path.split('.').pop();document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
        }catch{message('Не удалось скачать картинку. Обнови список и попробуй снова.',true);}finally{download.disabled=false;}
      };
      li.append(download);
    }
    return li;
  }):[Object.assign(document.createElement('li'),{textContent:'Заявок пока нет.'})]));
}
function refreshSafely(){return refresh().catch(()=>{
  message(session?'Не удалось обновить список заявок. Проверь интернет и нажми «Обновить».':'Сеанс закончился. Войди снова.',true);
});}
login.addEventListener('submit',async e=>{
  e.preventDefault();message();const data=new FormData(login), buttons=[...login.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
  try{const signup=e.submitter?.value==='signup';const s=await api(signup?'/auth/v1/signup?redirect_to='+encodeURIComponent(location.origin+location.pathname):'/auth/v1/token?grant_type=password',json('POST',{email:data.get('email'),password:data.get('password')}));if(s.access_token){state(normalizedSession(s));login.reset();await refreshSafely();}else if(signup){message('Проверь почту: подтверди адрес, затем войди с тем же паролем.');}}
  catch{message(e.submitter?.value==='signup'?'Не удалось зарегистрироваться. Проверь почту и выбери пароль не короче 8 символов.':'Не удалось войти. Проверь почту и пароль.',true);}
  finally{buttons.forEach(b=>b.disabled=false);}
});
function renderFiles(){
  const list=$('files');
  list.hidden=!attachments.length;
  list.replaceChildren(...attachments.map(({file},i)=>{
    const row=document.createElement('li'), name=document.createElement('span'), remove=document.createElement('button');
    name.textContent=(i+1)+'. '+file.name;
    remove.type='button';remove.className='link';remove.textContent='Убрать';remove.disabled=sending;
    remove.setAttribute('aria-label','Убрать файл '+(i+1)+': '+file.name);
    remove.onclick=()=>{attachments.splice(i,1);renderFiles();message();(list.querySelectorAll('button')[i]||fileInput).focus();};
    row.append(name,remove);return row;
  }));
  const needed=resume?.missing.length;
  $('file-count').textContent=attachments.length+' из '+(needed??maxFiles);
  $('cancel-resume').hidden=!resume;$('cancel-resume').disabled=sending;
  fileInput.disabled=sending||needed===0;
  if(!sending)submit.textContent=resume?'Продолжить отправку':'Отправить заявку';
  $('resume-hint').hidden=!resume;
  $('resume-hint').textContent=resume?(needed?'Нужны исходные файлы № '+resume.missing.map(path=>{
    const slot=expectedPaths(resume.job).indexOf(path)+1;return slot+' (.'+extension(path)+')';
  }).join(', ')+' в этом порядке.':'Все файлы уже загружены.'):'';

}
fileInput.onchange=()=>{
  const selected=[...fileInput.files];fileInput.value='';
  if(sending||!selected.length)return;
  const incoming=selected.map(file=>({file,ext:file.name.split('.').pop()?.toLowerCase()}));
  const limit=resume?.missing.length??maxFiles;
  if(attachments.length+incoming.length>limit){message(resume?'Добавь только перечисленные недостающие файлы.':'Можно прикрепить не больше 5 файлов к одной заявке.',true);return;}
  if(incoming.some(({file,ext})=>!Object.hasOwn(types,ext)||file.size<1||file.size>10*1024*1024)){
    message('Поддерживаются JPG, PNG, WebP, PDF и TXT. Каждый файл должен быть не пустым и не больше 10 МБ.',true);return;
  }
  attachments.push(...incoming);renderFiles();message();
};
$('logout').onclick=()=>{
  // Clear this browser immediately, also invalidating outstanding refresh responses.
  state(null);message();
};
$('cancel-resume').onclick=()=>{leaveResume();message('Черновик сохранён в «Моих заявках».');};
$('refresh').onclick=refreshSafely;
prompt.oninput=()=>$('count').textContent=prompt.value.length+' / 4000';
form.addEventListener('submit',async e=>{
  e.preventDefault();if(!session||sending||preparing)return;
  const description=prompt.value.trim();
  if(!description){message('Добавь описание задачи.',true);return;}
  if(resume&&(attachments.length!==resume.missing.length||attachments.some(({ext},i)=>{
    const normalize=x=>x==='jpeg'?'jpg':x;return normalize(ext)!==normalize(extension(resume.missing[i]));
  }))){message('Добавь недостающие исходные файлы в указанном порядке и формате.',true);return;}
  sending=true;submit.disabled=true;$('logout').disabled=true;prompt.readOnly=true;
  submit.textContent='Отправляю…';renderFiles();message();
  const id=resume?.job.id??crypto.randomUUID(), owner=session.user.id;
  const names=resume?.missing??attachments.map(({ext},i)=>owner+'/'+id+(i?'-'+(i+1):'')+'.'+ext);
  const files=attachments.map(({file,ext},i)=>({file,ext,path:names[i]}));
  const request={id,prompt:description,input_path:files[0]?.path??null,status:files.length?'draft':'pending'};
  if(files.length>1)request.extra_input_paths=files.slice(1).map(f=>f.path);
  let confirmed=false, stage='record', fileNumber=null;
  const log=requestLogger(id,owner);
  try{
    if(!resume)await api(requestUrl,json('POST',request,'return=minimal'));
    log(resume?'submission_resumed':'submission_started');
    for(const [i,{file,ext,path}] of files.entries()){
      message('Загружаю файл '+(i+1)+' из '+files.length+'…');
      fileNumber=resume?expectedPaths(resume.job).indexOf(path)+1:i+1;
      stage='file_read';log('file_read_started',{attachment_no:fileNumber});
      const body=await file.arrayBuffer();
      stage='file_upload';log('file_upload_started',{attachment_no:fileNumber});
      await api('/storage/v1/object/image-request-inputs/'+path,{method:'POST',body,type:types[ext],signal:AbortSignal.timeout?.(90000)});
      log('file_uploaded',{attachment_no:fileNumber});
    }
    if(resume||files.length){
      stage='confirm';log('confirmation_started');
      const rows=await api(requestById(id),json('PATCH',{status:'pending'},'return=representation'));
      if(rows?.[0]?.status!=='pending')throw Error('not confirmed');
    }
    confirmed=true;
  }catch(err){
    if(stage==='file_read'||stage==='file_upload')log('file_failed',{attachment_no:fileNumber,...classifyRequestError(err,stage)});
    if(stage==='confirm')log('confirmation_failed',classifyRequestError(err,stage));
    let saved, missing;
    if(session?.user.id===owner){
      try{saved=await readJob(id);if(saved?.status==='draft')missing=await missingPaths(saved);}catch{}
    }
    if(saved&&saved.status!=='draft')confirmed=true;
    else if(saved?.status==='draft'){
      resume={job:saved,missing:missing??expectedPaths(saved)};
      if(missing)attachments=files.filter(f=>missing.includes(f.path)).map(({file,ext})=>({file,ext}));
      else attachments=[];
      message('Загрузка прервалась. Черновик виден в «Моих заявках». Проверь недостающие файлы и продолжи отправку.',true);
    }else if(!session)message('Сеанс закончился. Войди снова и проверь «Мои заявки» перед повторной отправкой.',true);
    else message(err.message==='daily_request_limit'?'На сегодня достигнут лимит заявок.':'Отправка не подтверждена. Проверь «Мои заявки» перед повторной попыткой.',true);
  }finally{
    sending=false;submit.disabled=!enabled;$('logout').disabled=false;
    if(confirmed)leaveResume();else prompt.readOnly=!!resume;
    renderFiles();
    if(confirmed)message('Заявка принята и добавлена в очередь. Текущий статус смотри в «Моих заявках».');
    if(session?.user.id===owner){
      try{await refresh();}catch{
        if(confirmed)message('Заявка принята, но список пока не обновился. Не отправляй её повторно. Нажми «Обновить».');
      }
    }
  }
});
$('setup').hidden=enabled;
let savedSession=null;
if(enabled){
  try{if(persistent)savedSession=storedSession();}catch{}
  if(!savedSession)try{savedSession=decodeSession(sessionStorage.getItem(storageKey));}catch{}
}
state(savedSession,!!savedSession);
window.addEventListener('storage',e=>{
  if(!persistent||e.storageArea!==localStorage||(e.key!==storageKey&&e.key!==null))return;
  const old=session?.user?.id;syncSession();
  if(!session){try{sessionStorage.removeItem(storageKey);}catch{}message();}
  else if(old!==session.user.id)void refreshSafely();
});
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible'&&due(session))void refreshSafely();
});
window.addEventListener('online',()=>{if(session)void refreshSafely();});
if(savedSession)refreshSafely();
