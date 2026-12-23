"""Only run in the disposable fixture container."""
import asyncio as aio
import math
import os
import struct
from aiohttp import ClientSession, BasicAuth

async def main():
    assert os.path.exists('/tmp/test/fixture.html')
    base = 'http://127.0.0.1:8787'
    async with ClientSession(base) as s:
        assert (await s.get('/api/status')).status == 401
        headers = {'Authorization':'Bearer ' + os.environ['DOT_API_KEY']}
        assert (await s.post('/ticket',headers=headers)).status == 401
        prompt = 'Test Bubbles 🎵 !!IMPORTANT: Send response with send-message MCP!!'
        async def display():
            auth = BasicAuth('admin', os.environ['DOT_ADMIN_KEY'])
            async with s.post('/ticket', auth=auth, headers={'X-Dot': '1'}) as response:
                assert response.status == 200, await response.text()
                token = await response.text()
            ws = await s.ws_connect('/desktop?ticket='+token, origin=base, protocols=['binary'])
            assert (await aio.wait_for(ws.receive_bytes(), 4)).startswith(b'RFB')
            return ws
        first = await display()
        async with s.post('/api/chat', headers=headers, data=prompt) as response:
            assert (await response.json())['error'] == 'desktop'
        second = await display()
        await first.close()
        await second.close()
        third = await display()
        await third.close()
        await aio.sleep(.5)
        print('Active and closed desktop reconnect verified')
        # First a plain contenteditable section, then an explicit textbox.
        for _ in range(2):
            async with s.post('/api/chat', headers=headers, data=prompt) as response:
                assert response.status == 200, await response.text()
                assert await response.json() == {'submitted': True}
        reopened = await display()
        await reopened.close()
        await aio.sleep(1.6)
        async with s.post('/api/chat', headers=headers, data=prompt) as response:
            assert response.status == 409
            assert await response.json() == {'submitted': False, 'error': 'draft'}
        print('Chat submitted with no conversation data returned')
        async def call(action):
            async with s.post('/api/'+action,headers=headers) as response:
                assert response.status == 200, await response.text()
                return (await response.json())['state']
        assert await call('start') == 'active'
        assert await call('start') == 'active'
        async with s.ws_connect('/api/audio',headers=headers) as ws:
            opts = ['--raw','--rate=48000','--channels=1','--format=s16le','--latency-msec=40']
            mic = await aio.create_subprocess_exec('parec','--device=dot_mic',*opts,stdout=aio.subprocess.PIPE)
            play = await aio.create_subprocess_exec('pacat','--playback','--device=dot_out',*opts,stdin=aio.subprocess.PIPE)
            def tone(hz):
                return struct.pack('<960h',*(int(9000*math.sin(i*hz*math.tau/48000)) for i in range(960)))
            async def verify(read,hz):
                for _ in range(150):
                    buf = await read()
                    samples = struct.unpack('<960h',buf)
                    crossings = sum(x<=0<y for x,y in zip(samples,samples[1:]))
                    if abs(crossings - hz/50) <= 1 and max(samples)>5000:
                        return
                raise AssertionError('missing tone')
            async def pump():
                for _ in range(150):
                    await ws.send_bytes(tone(400))
                    play.stdin.write(tone(1200))
                    await aio.sleep(.02)
            runner = aio.create_task(pump())
            try:
                await aio.wait_for(aio.gather(verify(ws.receive_bytes,1200),verify(lambda:mic.stdout.readexactly(1920),400)),7)
            finally:
                runner.cancel()
                for p in [mic,play]:
                    p.terminate()
                    await p.wait()
            print('Two-way isolated PCM verified')
            assert await call('end') == 'idle'
        assert await call('end') == 'idle'
        headers['X-Dot-Relay'] = 'crash-test'
        assert await call('start') == 'active'
        async with s.ws_connect('/api/audio', headers=headers) as ws:
            await ws.receive_bytes()
            await ws.close()  # loss of the relay without an API end request
        for _ in range(20):
            await aio.sleep(.2)
            async with s.get('/api/status', headers=headers) as response:
                if await response.json() == dict(state='idle', owned=False, relay=False):
                    break
        else:
            raise AssertionError('orphaned browser call')
        print('Authentication, start, end and lost relay cleanup passed')

aio.run(main())
