"""Browser E2E for the static form; requires Playwright and Chromium."""
import base64, json, os, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[1]
server=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=str(root/'dist')))
threading.Thread(target=server.serve_forever,daemon=True).start()
owner='33333333-3333-4333-8333-333333333333'
mock='https://zundgwnomxsecbktmtkm.supabase.co'
png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=')
def image(n):
    return {'name':n,'mimeType':'image/png','buffer':png}
def txt(n):
    return {'name':n,'mimeType':'text/plain','buffer':b'Bell over the door'}
writes=[]; fail={'slot':0}
def handle(r):
    req=r.request
    p=req.url.removeprefix(mock)
    m=req.method
    if m=='OPTIONS':
        return r.fulfill(status=204,headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'GET,POST,PATCH,OPTIONS'})
    headers={'Access-Control-Allow-Origin':'*'}
    if p=='/rest/v1/image_request_events':
        return r.fulfill(status=201,headers=headers)
    if m=='GET':
        return r.fulfill(json=[],headers=headers)
    if p.startswith('/rest/v1/image_requests'):
        writes.append((m,p,req.post_data_json))
        return r.fulfill(json=[{'status':'pending'}] if m=='PATCH' else {},headers=headers)
    if p.startswith('/storage/v1/object/image-request-inputs/'):
        writes.append((m,p,req.post_data_buffer))
        if fail['slot'] and f"-{fail['slot']}." in p:return r.fulfill(status=500,json={'message':'simulated storage error'},headers=headers)
        return r.fulfill(json={},headers=headers)
    raise AssertionError((m,p))

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv("CHROMIUM_BIN"),args=['--no-sandbox'])
    p=browser.new_page(viewport={'width':390,'height':844})
    p.add_init_script('sessionStorage.setItem("illustration-bureau-session",'+json.dumps(json.dumps({'user':{'id':owner},'access_token':'fixture-only','expires_at':4102444800}))+')')
    p.route(mock+'/**',handle);p.goto(f'http://127.0.0.1:{server.server_port}/')
    picker=p.locator('#file'); submit=p.locator('#submit'); desc=p.locator('#prompt')
    expect(submit).to_be_visible()
    picker.set_input_files([image('Образец.png'),txt('Задание.txt')])
    expect(p.locator('#files li')).to_have_count(2)
    picker.set_input_files([image('Рисунок.png'),image('Палитра.png'),image('Фон.png')])
    expect(p.locator('#file-count')).to_have_text('5 из 5')
    picker.set_input_files(image('Шестой.png'))
    expect(p.locator('#message')).to_contain_text('не больше 5')
    expect(p.locator('#files li')).to_have_count(5)
    p.get_by_role('button',name='Убрать файл 3: Рисунок.png').click()
    expect(p.locator('#files li').nth(2)).to_contain_text('3. Палитра.png')
    picker.set_input_files(image('Сцена.png'))
    p.screenshot(path='/tmp/image-requests-mobile-five.png',full_page=True)
    assert p.evaluate('document.documentElement.scrollWidth === innerWidth')
    desc.fill('Стиль из файла 1, содержание из файла 2');submit.click()
    expect(p.locator('#message')).to_contain_text('добавлена в очередь')
    expect(p.locator('#file-count')).to_have_text('0 из 5')
    row=writes[0][2]
    assert row['status']=='draft' and row['input_path'].endswith('.png')
    assert [n.rsplit('/',1)[1] for n in row['extra_input_paths']]==[row['id']+'-2.txt',row['id']+'-3.png',row['id']+'-4.png',row['id']+'-5.png']
    assert [n.removeprefix('/storage/v1/object/image-request-inputs/') for _,n,_ in writes[1:6]]==[row['input_path'],*row['extra_input_paths']]
    assert writes[2][2]==b'Bell over the door' and writes[6][0]=='PATCH'
    writes.clear();fail['slot']=2
    picker.set_input_files([image('x.png'),txt('y.txt')]);desc.fill('Тест ошибки');submit.click()
    expect(p.locator('#message')).to_contain_text('не подтверждена')
    assert len(writes)==3 and writes[0][2]['status']=='draft' and all(m!='PATCH' for m,_,_ in writes)
    expect(p.locator('#file-count')).to_have_text('2 из 5')
    p.get_by_role('button',name='Убрать файл 2: y.txt').click();writes.clear();submit.click()
    expect(p.locator('#message')).to_contain_text('добавлена в очередь')
    assert 'extra_input_paths' not in writes[0][2] and writes[2][0]=='PATCH'
    writes.clear();desc.fill('Без файлов');submit.click()
    expect(p.locator('#message')).to_contain_text('добавлена в очередь')
    assert len(writes)==1 and writes[0][2]['status']=='pending' and writes[0][2]['input_path'] is None
print('Mobile browser: five numbered files, sixth blocked, partial failure, one file, zero files; all passed.')
