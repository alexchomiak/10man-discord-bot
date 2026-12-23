import asyncio as aio
import os
import socket
import secrets
import signal
import sys
from pathlib import Path
from aiohttp import web, WSMsgType, BasicAuth

admin = os.environ.pop('DOT_ADMIN_KEY', '')
key = os.environ.pop('DOT_API_KEY', '')
if min(len(admin), len(key)) < 32 or admin == key or not (admin + key).isascii():
    raise SystemExit('Set DOT_ADMIN_KEY and DOT_API_KEY as different random ASCII keys of at least 32 characters each.')
lock = aio.Lock()
owned = False
viewer = None
viewer_idle = aio.Event()
viewer_idle.set()
display_lock = aio.Lock()
audio = None
tickets = {}
relay_id = None
expiry = None

@web.middleware
async def auth(req, handler):
    origin = req.headers.get('Origin')
    if origin and origin not in ('https://' + req.host, 'http://' + req.host):
        raise web.HTTPForbidden()
    if req.path == '/desktop':
        ticket = req.query.get('ticket', '')
        if not origin or tickets.pop(ticket, 0) < aio.get_running_loop().time():
            raise web.HTTPForbidden()
    else:
        header = req.headers.get('Authorization', '')
        api = req.path.startswith('/api/') and secrets.compare_digest(header.encode(), ('Bearer ' + key).encode())
        if not api:
            try:
                basic = BasicAuth.decode(header)
            except ValueError:
                basic = None
            if not basic or basic.login != 'admin' or not secrets.compare_digest(basic.password.encode(), admin.encode()):
                raise web.HTTPUnauthorized(headers={'WWW-Authenticate':'Basic realm="Dot"'})
            if req.method != 'GET' and req.headers.get('X-Dot') != '1':
                raise web.HTTPForbidden()
            if req.path in ('/api/audio', '/api/chat'):
                raise web.HTTPForbidden()
    return await handler(req)

async def ticket(req):
    async with display_lock:
        tickets.clear()
        if viewer is not None:
            try:
                async with aio.timeout(6):
                    await viewer.close()
                    await viewer_idle.wait()
            except aio.TimeoutError:
                raise web.HTTPConflict(text='Previous display is still closing. Reconnect in a few seconds.')
        if lock.locked():
            raise web.HTTPConflict(text='Dot is busy. Reconnect in a few seconds.')
        token = secrets.token_urlsafe()
        tickets[token] = aio.get_running_loop().time() + 15
        return web.Response(text=token, headers={'Cache-Control':'no-store'})

async def child(*args, **kw):
    return await aio.create_subprocess_exec(*args, stderr=aio.subprocess.DEVNULL, **kw)

async def stop(p):
    if p.returncode is None:
        try:
            p.terminate()
            await aio.wait_for(p.wait(), 2)
        except aio.TimeoutError:
            p.kill()
            await p.wait()
        except ProcessLookupError:
            pass

async def ui(action='status'):
    p = await child('python3','controls.py',action,stdout=aio.subprocess.PIPE)
    try:
        result = await aio.wait_for(p.stdout.readline(), 5)
        return result.decode().strip() or 'unavailable'
    except aio.TimeoutError:
        return 'scan-timeout'
    finally:
        await stop(p)

def release():
    global owned, relay_id, expiry
    owned = False
    relay_id = None
    if expiry:
        expiry.cancel()
        expiry = None

async def abandon(session):
    # Never click a manual call or a replacement session.
    async with lock:
        if session and session == relay_id and owned and audio is None:
            if await ui() == 'active':
                await ui('end')
            release()

async def control(req):
    global owned, relay_id, expiry
    session = req.headers.get('X-Dot-Relay')
    action = req.match_info.get('action','status')
    async with lock:
        state = await ui()
        if state == 'idle':
            release()
        if action == 'status':
            return web.json_response(dict(state=state, owned=owned, relay=audio is not None))
        if action == 'start' and (audio or (state == 'active' and session != relay_id)):
            raise web.HTTPConflict(text='Call already in use.')
        if action == 'end' and session and session != relay_id:
            return web.json_response(dict(state=state))
        target = 'active' if action == 'start' else 'idle'
        if state == 'active' and not owned:
            raise web.HTTPConflict(text='A manual call is active. End it in the browser first.')
        if state not in ('active','idle'):
            reasons = {
                'missing-page': 'Open the Dots page in Chromium.',
                'missing-name': 'Dots page found. Check that DOT_NAME matches the open Dot.',
                'missing-button': 'Dot found. No enabled call button was recognized.',
                'ambiguous': 'Cannot identify one call control. Keep only one Dot open.',
                'scan-timeout': 'Reading browser controls timed out.',
            }
            raise web.HTTPConflict(text=reasons.get(state, 'Could not read Chromium accessibility controls.'))
        if state != target:
            if action == "end" and audio is not None:
                await audio.close()
            if await ui(action) != 'clicked':
                raise web.HTTPConflict(text='Control changed. Check the browser.')
            if action == 'start':
                owned = True
                relay_id = session
                if session:
                    expiry = aio.get_running_loop().call_later(35, lambda: aio.create_task(abandon(session)))
            for _ in range(15):
                await aio.sleep(.4)
                if await ui() == target:
                    break
            else:
                raise web.HTTPGatewayTimeout(text='Call state unconfirmed. Check the browser.')
            if action == 'end':
                release()
        return web.json_response(dict(state=target))

def chat_failure(code, status=409):
    print(f'Dot chat submission failed ({code}).', file=sys.stderr)
    return web.json_response({'submitted': False, 'error': code}, status=status)


async def chat(req):
    question = (await req.text()).strip()
    if not question or len(question) > 2400 or '\x00' in question:
        raise web.HTTPBadRequest()
    if lock.locked():
        return chat_failure('busy')
    async with lock:
        if audio or owned:
            return chat_failure('call')
        if viewer is not None:
            return chat_failure('desktop')
        p = await child('python3', 'chat.py', stdin=aio.subprocess.PIPE, stdout=aio.subprocess.PIPE)
        try:
            output, _ = await aio.wait_for(p.communicate(question.encode()), 18)
            if p.returncode:
                code = output.decode(errors='replace').strip()
                known = {'call', 'page', 'editor', 'draft', 'focus', 'mismatch', 'send', 'paste', 'unconfirmed'}
                return chat_failure(code if code in known else 'browser')
            return web.json_response({'submitted': True}, headers={'Cache-Control':'no-store'})
        except aio.TimeoutError:
            return chat_failure('timeout', 504)
        finally:
            await stop(p)


async def bridge(req):
    global viewer, audio
    session = req.headers.get('X-Dot-Relay')
    desktop = req.path == '/desktop'
    ws = web.WebSocketResponse(heartbeat=20, compress=False, max_msg_size=1048576 if desktop else 4096,
                               protocols=['binary'] if desktop else [])
    if desktop:
        if viewer is not None or lock.locked():
            raise web.HTTPConflict()
        viewer_idle.clear()
        viewer = ws
    else:
        async with lock:
            if session != relay_id or audio is not None or not owned or await ui() != 'active':
                raise web.HTTPConflict()
            audio = ws
    endpoint = None
    procs = []
    tasks = []
    try:
        await ws.prepare(req)
        if desktop:
            local, remote = socket.socketpair()
            with remote:
                p = await child('x11vnc','-inetd','-nopw','-noxdamage','-nosel','-quiet',
                                stdin=remote, stdout=remote)
            procs.append(p)
            reader, endpoint = await aio.open_connection(sock=local)
            writer = endpoint
        else:
            opts = ['--raw','--format=s16le','--rate=48000','--channels=1','--latency-msec=40']
            procs.append(await child('pacat','--playback','--device=mic_in',*opts,stdin=aio.subprocess.PIPE))
            procs.append(await child('parec','--device=dot_out.monitor',*opts,stdout=aio.subprocess.PIPE))
            reader, writer = procs[1].stdout, procs[0].stdin
        async def receive():
            async for msg in ws:
                if msg.type != WSMsgType.BINARY or (not desktop and len(msg.data)!=1920):
                    break
                writer.write(msg.data)
                await writer.drain()
        async def send():
            while True:
                buf = await reader.read(65536) if desktop else await reader.readexactly(1920)
                if not buf:
                    break
                await ws.send_bytes(buf)
        async def watchdog():
            if desktop:
                await aio.sleep(900)
            else:
                while owned:
                    await aio.sleep(2)
                    async with lock:
                        if audio is not ws or not owned:
                            break
                        state = await ui()
                        if state != 'active':
                            if state == 'idle':
                                release()
                            break
        tasks = [aio.create_task(f()) for f in (receive,send,watchdog)]
        await aio.wait(tasks,return_when=aio.FIRST_COMPLETED)
    finally:
        try:
            for t in tasks:
                t.cancel()
            await aio.gather(*tasks, return_exceptions=True)
            if endpoint:
                endpoint.close()
            for p in procs:
                await stop(p)
            await ws.close()
        finally:
            if desktop:
                viewer = None
                viewer_idle.set()
            else:
                audio = None
                await abandon(session)
    return ws

async def index(req):
    return web.FileResponse('index.html', headers={'X-Frame-Options':'DENY','Cache-Control':'no-store'})

async def browser_diagnostics(stream):
    # Chromium stderr may include private page content and URLs. Only relay
    # known failure categories, and keep draining even for long log lines.
    hints = {
        'failed to move to new namespace': 'Chromium namespace denied. Check Docker seccomp and host user namespace support.',
        'no usable sandbox': 'Chromium sandbox unavailable. Check Docker seccomp and host user namespace support.',
        'suid sandbox': 'Chromium sandbox helper failed. Check host restrictions.',
        'processsingleton': 'Chromium cannot lock /profile. Check for another instance or a stale lock and verify UID 1000 can write.',
        'profile appears to be in use': 'Chromium profile already in use. Check for another container using /profile.',
        'cannot create default profile directory': 'Chromium cannot create its profile. Check /profile permissions for UID 1000.',
        'missing x server': 'Chromium cannot reach Xvfb. Check DISPLAY and Xvfb startup.',
        'no space left on device': 'Chromium storage exhausted. Check /profile, /tmp and /dev/shm.',
    }
    tail = ''
    while chunk := await stream.read(8192):
        text = tail + chunk.decode(errors='replace').lower()
        for marker, message in list(hints.items()):
            if marker in text:
                print(message, file=sys.stderr)
                del hints[marker]
        tail = text[-64:]

async def main():
    app = web.Application(middlewares=[auth])
    app.add_routes([web.get('/',index),web.static('/vnc','/opt/novnc'),web.post('/ticket',ticket),
                    web.get('/desktop',bridge), web.get('/api/audio',bridge),
                    web.post('/api/chat',chat), web.get('/api/status',control),web.post('/api/{action:start|end}',control)])
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
    await runner.setup()
    browser = await aio.create_subprocess_exec('chromium','--disable-gpu','--no-first-run','--no-default-browser-check',
                          '--force-renderer-accessibility=complete','--user-data-dir=/profile',
                          '--window-size=1280,800','--window-position=0,0',
                          '--app=https://chatgpt.com/dots/', stderr=aio.subprocess.PIPE)
    diagnostics = aio.create_task(browser_diagnostics(browser.stderr))
    done = aio.Event()
    for sig in (signal.SIGTERM,signal.SIGINT):
        aio.get_running_loop().add_signal_handler(sig, done.set)
    try:
        await web.TCPSite(runner,'0.0.0.0',8787).start()
        print('Dot Web UI listening on port 8787. Waiting for Chromium.')
        tasks = [aio.create_task(browser.wait()), aio.create_task(done.wait())]
        if not (await aio.wait(tasks, timeout=5, return_when=aio.FIRST_COMPLETED))[0]:
            print('Chromium running. Open the private Web UI to check sign-in.')
            await aio.wait(tasks, return_when=aio.FIRST_COMPLETED)
        if not done.is_set():
            raise SystemExit(f'Chromium exited unexpectedly (status {browser.returncode}). Stopping Dot sidecar.')
    finally:
        await stop(browser)
        try:
            await aio.wait_for(diagnostics, 2)
        except aio.TimeoutError:
            pass
        await runner.cleanup()

if __name__ == '__main__':
    aio.run(main())
