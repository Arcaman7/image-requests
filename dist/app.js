import {config} from './config.js';
const $=id=>document.getElementById(id);
const form=$('request'), login=$('login'), submit=$('submit'), prompt=$('prompt');
const enabled=Boolean(config.url&&config.key);
let session=null, attachments=[], sending=false;
const maxFiles=5, fileInput=$('file');
const storageKey='illustration-bureau-session';
const statuses={pending:'Ожидает',processing:'В работе',done:'Готово',failed:'Ошибка'};
const types={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',pdf:'application/pdf',txt:'text/plain'};
function message(s='',error=false){$('message').textContent=s;$('message').classList.toggle('error',error);}
function state(s){
  session=s;
  try { if(s)sessionStorage.setItem(storageKey,JSON.stringify(s));else sessionStorage.removeItem(storageKey); }catch{}
  login.hidden=!enabled||!!s; form.hidden=enabled&&!s;
  $('history').hidden=!s; $('logout').hidden=!s; submit.disabled=!enabled;
  if(!s)$('jobs').replaceChildren();
}
async function api(path,opts={}){
  const headers={apikey:config.key};
  if(session?.access_token)headers.Authorization='Bearer '+session.access_token;
  if(opts.type)headers['Content-Type']=opts.type;
  if(opts.prefer)headers.Prefer=opts.prefer;
  const r=await fetch(config.url+path,{method:opts.method||'GET',headers,body:opts.body});
  if(!r.ok){const err=await r.json().catch(()=>({}));if(r.status===401&&session)state(null);throw Error(err.message||err.msg||err.error_description||'Не удалось выполнить запрос. Попробуй ещё раз.');}
  const body=await r.text();return body?JSON.parse(body):null;
}
const json=(method,data,prefer)=>({method,body:JSON.stringify(data),type:'application/json',prefer});
async function refresh(){
  if(!session)return;
  const rows=await api('/rest/v1/image_requests?select=id,prompt,status,result_path,created_at&status=neq.draft&order=created_at.desc&limit=20');
  $('jobs').replaceChildren(...(rows.length?rows.map(row=>{
    const li=document.createElement('li'), title=document.createElement('span'), small=document.createElement('small');
    title.textContent=row.prompt.length>130?row.prompt.slice(0,130)+'…':row.prompt;
    small.textContent=(statuses[row.status]||'Ожидает')+' · '+new Date(row.created_at).toLocaleString('ru');
    li.append(title,small);
    if(row.status==='done'&&row.result_path){
      const download=document.createElement('button');download.type='button';download.className='link';download.textContent='Скачать картинку';
      download.onclick=async()=>{
        download.disabled=true;message();
        try{
          const path=row.result_path;
          if(!session||!path.startsWith(session.user.id+'/')||!/^[-a-f0-9]+\/[-a-f0-9]+[.](png|jpg|webp)$/.test(path))throw Error('invalid path');
          const response=await fetch(config.url+'/storage/v1/object/authenticated/image-request-results/'+path,{headers:{apikey:config.key,Authorization:'Bearer '+session.access_token}});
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
function refreshSafely(){return refresh().catch(()=>message('Не удалось обновить список заявок. Попробуй ещё раз.',true));}
login.addEventListener('submit',async e=>{
  e.preventDefault();message();const data=new FormData(login), buttons=[...login.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
  try{const signup=e.submitter?.value==='signup';const s=await api(signup?'/auth/v1/signup?redirect_to='+encodeURIComponent(location.origin+location.pathname):'/auth/v1/token?grant_type=password',json('POST',{email:data.get('email'),password:data.get('password')}));if(s.access_token){state(s);login.reset();await refreshSafely();}else if(signup){message('Проверь почту: подтверди адрес, затем войди с тем же паролем.');}}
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
  $('file-count').textContent=attachments.length+' из '+maxFiles;
}
fileInput.onchange=()=>{
  const selected=[...fileInput.files];fileInput.value='';
  if(sending||!selected.length)return;
  const incoming=selected.map(file=>({file,ext:file.name.split('.').pop()?.toLowerCase()}));
  if(attachments.length+incoming.length>maxFiles){message('Можно прикрепить не больше 5 файлов к одной заявке.',true);return;}
  if(incoming.some(({file,ext})=>!Object.hasOwn(types,ext)||file.size<1||file.size>10*1024*1024)){
    message('Поддерживаются JPG, PNG, WebP, PDF и TXT. Каждый файл должен быть не пустым и не больше 10 МБ.',true);return;
  }
  attachments.push(...incoming);renderFiles();message();
};
$('logout').onclick=()=>{state(null);form.reset();attachments=[];renderFiles();prompt.dispatchEvent(new Event('input'));message();};
$('refresh').onclick=refreshSafely;
prompt.oninput=()=>$('count').textContent=prompt.value.length+' / 4000';
form.addEventListener('submit',async e=>{
  e.preventDefault();if(!session||sending)return;
  const description=prompt.value.trim();
  if(!description){message('Добавь описание задачи.',true);return;}
  sending=true;submit.disabled=true;fileInput.disabled=true;$('logout').disabled=true;prompt.readOnly=true;
  submit.textContent='Отправляю…';renderFiles();message();
  const id=crypto.randomUUID(), owner=session.user.id;
  const files=attachments.map(({file,ext},i)=>({file,ext,path:owner+'/'+id+(i?'-'+(i+1):'')+'.'+ext}));
  const request={id,prompt:description,input_path:files[0]?.path??null,status:files.length?'draft':'pending'};
  if(files.length>1)request.extra_input_paths=files.slice(1).map(f=>f.path);
  try{
    await api('/rest/v1/image_requests',json('POST',request,'return=minimal'));
    for(const [i,{file,ext,path}] of files.entries()){
      message('Загружаю файл '+(i+1)+' из '+files.length+'…');
      await api('/storage/v1/object/image-request-inputs/'+path,{method:'POST',body:file,type:types[ext]});
    }
    if(files.length){
      const rows=await api('/rest/v1/image_requests?id=eq.'+id,json('PATCH',{status:'pending'},'return=representation'));
      if(rows?.[0]?.status!=='pending')throw Error('not confirmed');
    }
    form.reset();attachments=[];prompt.dispatchEvent(new Event('input'));message('Заявка отправлена и добавлена в очередь.');await refreshSafely();
  }catch(err){
    message(err.message==='daily_request_limit'?'На сегодня достигнут лимит заявок.':'Отправка не подтверждена. Обнови список заявок перед повторной попыткой.',true);
  }finally{
    sending=false;submit.textContent='Отправить заявку';submit.disabled=!enabled;fileInput.disabled=false;$('logout').disabled=false;prompt.readOnly=false;renderFiles();
  }
});
$('setup').hidden=enabled;
let savedSession=null;
if(enabled){try{const saved=JSON.parse(sessionStorage.getItem(storageKey));if(saved?.user?.id&&saved.expires_at>Date.now()/1000)savedSession=saved;}catch{}}
state(savedSession);
if(savedSession)refreshSafely();
