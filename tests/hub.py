"""Локальная проверка Хаба. Запуск: python tests/hub.py (Playwright + Chromium)."""
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

ui = Path(__file__).resolve().parents[1] / 'ui'
errors = []
limit = 60_000

def route(r):
    url = urlsplit(r.request.url)
    f = (ui / url.path.lstrip('/')).resolve()
    if f.name == 'shim.js':
        return r.fulfill(body='', content_type='application/javascript')
    if url.netloc == 'localhost' and ui in f.parents and f.is_file():
        return r.fulfill(path=f)
    r.fulfill(body='[]', content_type='application/json')

start = perf_counter()
with sync_playwright() as pf:
    b = pf.chromium.launch(args=['--no-sandbox'])
    print(f'Chromium {b.version}, тайм-аут на действие: {limit//1000} с. Tauri и сеть заменены заглушками.')
    p = b.new_page(viewport={'width':1200,'height':820})
    p.set_default_timeout(limit)
    p.on('pageerror', lambda e: errors.append(str(e)[:200]))
    p.route('**/*', route)
    p.add_init_script('window.__TAURI__={core:{invoke:async()=>null},event:{listen:()=>{}}};window.WebSocket=class{send(){}}')
    p.goto('http://localhost/index.html',wait_until='domcontentloaded')
    p.evaluate('''()=>{
      if(typeof window.Trystero?.joinRoom!=='function') throw Error('Нет библиотеки Trystero');
      window.Trystero={joinRoom:()=>({makeAction:()=>({onMessage(){},send(){}}),onPeerJoin(){},onPeerLeave(){},onPeerStream(){},onError(){},getPeers:()=>({}),leave(){}})};
      S.pinned=true;expand('echo');
    }''')
    print('OK: библиотека из vendor загружена, Хаб открыт.')
    code='12345678901234567890123456789012'
    p.evaluate('code=>nxOpenRoom(code)',code)
    p.wait_for_timeout(800)
    assert p.evaluate('nxActiveRoom()')==code and p.locator('.hubMain').count()==1
    print('OK: тестовая комната активна, основная панель одна.')
    field = p.locator('#nxInput')
    panel = p.locator('.page.on[data-page="echo"]')
    print('Ошибки страницы:',len(errors), *errors[:3])
    assert not errors and field.is_visible() and panel.is_visible()
    outer, inner = panel.bounding_box(), field.bounding_box()
    bottom=lambda r:r['y']+r['height']
    right=lambda r:r['x']+r['width']
    print(f'Нижний край Хаба: {bottom(outer):.2f} px. Поле ввода: {bottom(inner):.2f} px. Запас: {bottom(outer)-bottom(inner):.2f} px.')
    assert inner['x']>=outer['x'] and inner['y']>=outer['y'] and bottom(inner)<=bottom(outer) and right(inner)<=right(outer)
    assert field.evaluate('el=>{const r=el.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===el}'), 'Поле перекрыто'
    field.click();field.fill('Проверка ввода');assert field.input_value()=='Проверка ввода'
    print('OK: поле полностью внутри панели, клик и ввод текста работают.')
    field.press('Enter');p.wait_for_timeout(500)
    assert 'Проверка ввода' in p.locator('#nxMsgs').inner_text() and not field.input_value(),errors
    print('OK: Enter добавил сообщение в локальную историю и очистил поле. Доставка по сети не проверялась.')
    assert not errors,errors
    b.close()
print(f'ПРОЙДЕН. Время с запуском браузера: {perf_counter()-start:.3f} с. Ошибок JS: {len(errors)}.')
