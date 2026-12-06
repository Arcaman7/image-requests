"""Mobile browser auth regression: restart, rotation, network loss and logout."""
import json, os, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

root=Path(__file__).resolve().parents[1]
server=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=str(root/'dist')))
threading.Thread(target=server.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{server.server_port}/'
host='https://zundgwnomxsecbktmtkm.supabase.co'
headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*'}
owner='33333333-3333-4333-8333-333333333333'
key='illustration-bureau-session'
calls={'login':0,'refresh':0}
mode='ok'
def token(a,b):
    return {'user':{'id':owner},'access_token':a,'refresh_token':b,'expires_in':3600}
def handle(r):
    req=r.request;u=urlsplit(req.url)
    def reply(data,status=200):return r.fulfill(json=data,status=status,headers=headers)
    if req.method=='OPTIONS':return r.fulfill(status=204,headers=headers)
    if u.path=='/auth/v1/token':
        if u.query=='grant_type=password':
            calls['login']+=1
            return reply(token('first','r1'))
        assert u.query=='grant_type=refresh_token'
        calls['refresh']+=1
        if mode=='offline':return r.abort('failed')
        if mode=='revoked':return reply({'error_code':'session_not_found'},400)
        return reply(token('second','r2'))
    if u.path=='/rest/v1/image_requests':
        assert req.headers.get('authorization') in ('Bearer first','Bearer second')
        return reply([])
    raise AssertionError(u.path)
def expire(p):
    p.evaluate("""key=>{const s=JSON.parse(localStorage.getItem(key));s.expires_at=1;localStorage.setItem(key,JSON.stringify(s));}""",key)
def ready(p):
    expect(p.locator('#jobs')).to_contain_text('Заявок пока нет')
    expect(p.locator('#login')).to_be_hidden()

with TemporaryDirectory() as profile,sync_playwright() as pw:
    def browser():
        ctx=pw.chromium.launch_persistent_context(profile,executable_path=os.getenv('CHROMIUM_BIN','/usr/bin/chromium'),args=['--no-sandbox'],viewport={'width':390,'height':844})
        ctx.route(host+'/**',handle);return ctx
    ctx=browser();p=ctx.pages[0];p.goto(url)
    p.locator('#login input[name=email]').fill('qa@example.com')
    p.locator('#login input[name=password]').fill('long-test-password')
    p.locator('#login button[value=login]').click();ready(p)
    assert p.evaluate('(k)=>localStorage.getItem(k)',key)
    assert p.evaluate('(k)=>sessionStorage.getItem(k)',key) is None
    ctx.close()
    ctx=browser();p=ctx.pages[0];p.goto(url);ready(p)
    assert calls=={'login':1,'refresh':0},calls
    expire(p);mode='offline';p.reload()
    expect(p.locator('#message')).to_contain_text('Проверь интернет')
    expect(p.locator('#login')).to_be_hidden()
    assert p.evaluate('(k)=>localStorage.getItem(k)',key)
    mode='ok'
    # Two tabs try to resume the same expired token. Only one rotates it.
    start=calls['refresh']
    q=ctx.new_page();q.goto(url,wait_until='commit');p.reload(wait_until='commit')
    ready(p);ready(q);assert calls['refresh']==start+1,calls
    assert p.evaluate('k=>JSON.parse(localStorage.getItem(k)).refresh_token',key)=='r2'
    p.locator('#logout').click()
    expect(q.locator('#login')).to_be_visible()
    ctx.close()
    ctx=browser();p=ctx.pages[0];p.goto(url);expect(p.locator('#login')).to_be_visible()
    assert p.evaluate('k=>localStorage.getItem(k)',key) is None
    # An explicit server invalidation still requires login.
    p.evaluate('(pair)=>localStorage.setItem(...pair)',[key,json.dumps({**token('first','r1'),'expires_at':1})])
    mode='revoked';p.reload();expect(p.locator('#login')).to_be_visible()
    expect(p.locator('#message')).to_contain_text('Войди снова')
    assert p.evaluate('k=>localStorage.getItem(k)',key) is None
    ctx.close()
print('PASS: browser restart, offline recovery, one rotation across tabs, logout and server invalidation')
