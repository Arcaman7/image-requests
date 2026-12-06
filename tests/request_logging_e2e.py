"""Mobile viewport regression test with intercepted Supabase responses."""
import json, os, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[1]
server=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=str(root/'dist')))
threading.Thread(target=server.serve_forever,daemon=True).start()
owner='33333333-3333-4333-8333-333333333333'
host='https://zundgwnomxsecbktmtkm.supabase.co'
headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,OPTIONS'}
rows={};objects={};writes=[];events=[];flags={'drop_upload':True,'lost_patch':True,'refreshes':0}
def handle(r):
    req=r.request
    u=urlsplit(req.url);p=u.path;m=req.method;q=parse_qs(u.query)
    def respond(data, status=200):
        return r.fulfill(json=data,status=status,headers=headers)
    if m=='OPTIONS':return r.fulfill(status=204,headers=headers)
    if p=='/auth/v1/token':
        flags['refreshes']+=1
        assert q['grant_type']==['refresh_token']
        return respond({'user':{'id':owner},'access_token':'fresh','refresh_token':'next','expires_at':4102444800})
    assert req.headers['authorization']=='Bearer fresh',req.headers['authorization']
    if p=='/rest/v1/image_request_events':
        entry=req.post_data_json
        assert set(entry)<=set('request_id attempt_id step event attachment_no error_kind http_status'.split())
        assert entry['request_id'] in rows
        events.append(entry)
        # Simulate the logging endpoint being unavailable after the explicit retry.
        if entry['event']=='submission_resumed':return r.abort('failed')
        return r.fulfill(status=201,headers=headers)
    if p=='/storage/v1/object/list/image-request-inputs':
        d=req.post_data_json;assert d['prefix']==owner
        return respond([{'name':k.split('/')[1]} for k in objects if d['search'] in k])
    if p.startswith('/storage/v1/object/image-request-inputs/'):
        key=p.removeprefix('/storage/v1/object/image-request-inputs/')
        writes.append(('upload',key))
        if flags['drop_upload'] and key.endswith('-2.txt'):
            return r.abort('failed')
        assert key not in objects,('duplicate attempt',key)
        objects[key]=req.post_data_buffer
        return respond({})
    if p=='/rest/v1/image_requests':
        rid=q.get('id',['eq.'])[0][3:];flt=q.get('status',[''])[0]
        if m=='GET':
            return respond([v for k,v in rows.items() if (not rid or k==rid) and (not flt or (v['status']=='draft')==(flt=='eq.draft'))])
        if m=='POST':
            d=req.post_data_json;assert d['id'] not in rows
            writes.append(('insert',d['id']));rows[d['id']]={**d,'created_at':'2026-12-06T10:00:00Z'}
            return respond({},201)
        d=rows[rid];assert m=='PATCH' and d['status']=='draft'
        assert all(path in objects for path in [d['input_path'],*d.get('extra_input_paths',[])])
        d['status']='pending';writes.append(('queue',rid))
        if flags['lost_patch']:return r.abort('failed')
        return respond([d])
    raise AssertionError((p,m))
def png():return {'name':'style.png','mimeType':'image/png','buffer':b'fixture-image'}
def txt():return {'name':'copy.txt','mimeType':'text/plain','buffer':b'fixture-text'}
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_BIN','/usr/bin/chromium'),args=['--no-sandbox'])
    p=browser.new_page(viewport={'width':390,'height':844})
    session={'user':{'id':owner},'access_token':'stale','refresh_token':'refresh','expires_at':1}
    p.add_init_script('if(!sessionStorage.getItem("illustration-bureau-session"))sessionStorage.setItem("illustration-bureau-session",'+json.dumps(json.dumps(session))+')')
    p.route(host+'/**',handle);p.goto(f'http://127.0.0.1:{server.server_port}/')
    expect(p.locator('#jobs')).to_contain_text('Заявок пока нет')
    p.locator('#file').set_input_files([png(),txt()]);p.locator('#prompt').fill('Два исходных файла')
    p.locator('#submit').click()
    expect(p.locator('#jobs')).to_contain_text('Не отправлена: загрузка не завершена')
    expect(p.locator('#message')).to_contain_text('Загрузка прервалась')
    assert len(rows)==len(objects)==1 and flags['refreshes']==1
    rid=next(iter(rows)); assert rows[rid]['status']=='draft'
    p.wait_for_function('document.querySelector("#jobs").textContent.includes("№ "+'+json.dumps(rid[:8])+')')
    assert any(e['event']=='file_failed' and e['attachment_no']==2 and e['error_kind']=='network_or_cors' for e in events)
    first_attempt=events[0]['attempt_id']
    assert [e['event'] for e in sorted(events,key=lambda e:e['step'])]==['submission_started','file_read_started','file_upload_started','file_uploaded','file_read_started','file_upload_started','file_failed']
    p.reload();expect(p.locator('#jobs')).to_contain_text('Не отправлена')
    p.locator('#jobs').get_by_role('button',name='Продолжить отправку').click()
    expect(p.locator('#resume-hint')).to_have_text('Нужны исходные файлы № 2 (.txt) в этом порядке.')
    p.locator('#file').set_input_files(png());p.locator('#submit').click()
    expect(p.locator('#message')).to_contain_text('в указанном порядке и формате')
    p.locator('#files').get_by_role('button').click()
    flags['drop_upload']=False
    p.locator('#file').set_input_files(txt());p.locator('#submit').click()
    expect(p.locator('#message')).to_contain_text('Заявка принята')
    expect(p.locator('#jobs')).to_contain_text('Ожидает')
    assert len(rows)==1 and rows[rid]['status']=='pending' and len(objects)==2
    resumed=[e for e in events if e['attempt_id']!=first_attempt]
    assert len({e['attempt_id'] for e in resumed})==1
    assert [e['event'] for e in sorted(resumed,key=lambda e:e['step'])]==['submission_resumed','file_read_started','file_upload_started','file_uploaded','confirmation_started','confirmation_failed']
    assert all(e.get('attachment_no',2)==2 and e['request_id']==rid for e in resumed)
    assert writes==[('insert',rid),('upload',owner+'/'+rid+'.png'),('upload',owner+'/'+rid+'-2.txt'),('upload',owner+'/'+rid+'-2.txt'),('queue',rid)]
    assert objects[owner+'/'+rid+'-2.txt']==b'fixture-text'
    p.locator('#prompt').fill('Без вложений');p.locator('#submit').click()
    expect(p.locator('#jobs')).to_contain_text('Без вложений')
    assert len(rows)==2 and len(objects)==2 and list(rows.values())[-1]['status']=='pending'
print('PASS: interruption and retries logged by actual file number; no PII in payload; logging outage does not block queue.')
