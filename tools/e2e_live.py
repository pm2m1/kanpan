# Two-browser end-to-end run of the live demo against the local server.
# Needs: pip install playwright && playwright install chromium (or set CHROME).
# Takes about 90 s because it waits for a real 1-minute deadline.
#   python3 tools/e2e_live.py
import asyncio, json, os, subprocess, time, urllib.request, urllib.error, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'e2e-shots'); os.makedirs(SHOTS, exist_ok=True)
from playwright.async_api import async_playwright
PORT=8799; BASE=f"http://127.0.0.1:{PORT}/"
srv = subprocess.Popen(['node', os.path.join(ROOT, 'backend/local/server.mjs')], env={**os.environ, 'PORT': str(PORT)}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
time.sleep(1.0)
log=[]
def say(*a): print(*a, flush=True)
async def main():
  try:
    async with async_playwright() as p:
        b = await p.chromium.launch(**({'executable_path': os.environ['CHROME']} if os.environ.get('CHROME') else {}))
        rc = await b.new_context(viewport={'width':390,'height':844})
        cc = await b.new_context(viewport={'width':390,'height':844})
        r = await rc.new_page(); c = await cc.new_page()
        for pg in (r,c): pg.on('pageerror', lambda e: say('PAGEERR', e))
        await r.goto(BASE+'#/live'); await r.wait_for_timeout(400)
        await r.screenshot(path=SHOTS + '/e2e-1-setup.png')
        await r.fill('input[name=rider]','Arjun'); await r.fill('input[name=contact]','Meera')
        await r.evaluate("() => { const s=document.querySelector('select[name=interval]'); const o=new Option('1 min (test)','1'); s.add(o,0); s.value='1'; }")
        await r.click('[data-l-act=start]'); await r.wait_for_timeout(600)
        link = await r.input_value('[data-l-link]'); say('link ok:', '#/watch/' in link)
        await c.goto(link); await c.wait_for_timeout(1200)
        say('contact 1:', await c.inner_text('[data-w-head]'))
        await r.click('[data-l-act=tap]'); await r.wait_for_timeout(800)
        say('rider after tap:', await r.inner_text('[data-l-head]'))
        await r.screenshot(path=SHOTS + '/e2e-2-received.png')
        # rider loses signal and taps
        await rc.set_offline(True)
        await r.wait_for_timeout(200)
        await r.click('[data-l-act=tap]'); await r.wait_for_timeout(500)
        say('rider offline tap:', await r.inner_text('[data-l-head]'), '|', await r.inner_text('[data-l-detail]'))
        await r.click('[data-l-act=tap]', force=True); await r.wait_for_timeout(300)
        say('second tap note:', await r.inner_text('[data-l-note]'))
        await r.screenshot(path=SHOTS + '/e2e-3-offline.png')
        await r.close()   # browser tab closed during the deadline
        say('rider tab closed; waiting past the deadline...')
        for i in range(30):
            await c.wait_for_timeout(5000)
            h = await c.inner_text('[data-w-head]')
            if 'overdue' in h.lower(): break
        say('contact after deadline:', h, '|', await c.inner_text('[data-w-detail]'))
        await c.screenshot(path=SHOTS + '/e2e-4-contact-overdue.png', full_page=True)
        # rider reopens with signal back
        await rc.set_offline(False)
        r2 = await rc.new_page(); r2.on('pageerror', lambda e: say('PAGEERR', e))
        await r2.goto(BASE+'#/live'); await r2.wait_for_timeout(2500)
        say('rider reopened:', await r2.inner_text('[data-l-head]'), '|', await r2.inner_text('[data-l-detail]'))
        await r2.screenshot(path=SHOTS + '/e2e-5-rider-late.png')
        await c.wait_for_timeout(11000)
        say('contact final:', await c.inner_text('[data-w-head]'), '|', await c.inner_text('[data-w-detail]'))
        await c.screenshot(path=SHOTS + '/e2e-6-contact-late.png', full_page=True)
        evs = await c.evaluate("() => [...document.querySelectorAll('[data-w-events] li')].map(li => li.dataset.type + ':' + li.querySelector('strong').textContent)")
        say('timeline (newest first):', evs)
        # API check: exactly one overdue and receipts count
        sid_tok = link.split('#/watch/')[1]; sid, tok = sid_tok.split('.',1)
        req = urllib.request.Request(BASE+'api/sessions/'+sid, headers={'authorization':'Bearer '+tok})
        tl = json.loads(urllib.request.urlopen(req).read())
        types=[e['type'] for e in tl['events']]
        say('server events:', types, 'late flags:', [e['late'] for e in tl['events'] if e['type']=='received'])
        assert types.count('overdue')==1 and types.count('received')==2, types
        # wrong token
        try:
            urllib.request.urlopen(urllib.request.Request(BASE+'api/sessions/'+sid, headers={'authorization':'Bearer '+'x'*32})); say('WRONG TOKEN ACCEPTED')
        except urllib.error.HTTPError as e: say('wrong token ->', e.code)
        # end shift from rider
        r2.on('dialog', lambda d: asyncio.ensure_future(d.accept()))
        await r2.click('[data-l-act=end]'); await r2.wait_for_timeout(800)
        await c.wait_for_timeout(10500)
        say('contact after end:', await c.inner_text('[data-w-head]'))
        await b.close()
        say('E2E PASS')
  finally:
    srv.terminate()
    out = srv.stdout.read().decode()
    say('server log lines:', len(out.splitlines()), '| tokens in server log:', any(x in out for x in ['Bearer']))
asyncio.run(main())
