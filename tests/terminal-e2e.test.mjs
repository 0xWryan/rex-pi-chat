import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

const reader = String.raw`
def make_expect(master):
    pending = bytearray()
    def expect(text, timeout=10):
        deadline = time.monotonic()+timeout
        token = text.encode()
        # Ink frames end at synchronized-output reset. OSC and startup logs
        # can arrive outside a frame or together with the next redraw.
        marker = b'' if text.startswith(('\x1b','[pi-chat startup]')) else b'\x1b[?2026l'
        while True:
            start = pending.find(token)
            # A highlighted label can have style changes inside the expected word.
            if start < 0 and marker and marker in pending:
                import re
                end = 0
                for frame in pending.split(marker)[:-1]:
                    end += len(frame)+len(marker)
                    if token in re.sub(rb'\x1b\[[0-9;]*m',b'',frame):
                        matched=bytes(pending[:end])
                        del pending[:end]
                        return matched
            if start >= 0:
                end = pending.find(marker, start+len(token))
                if end >= 0:
                    end += len(marker)
                    matched = bytes(pending[:end])
                    del pending[:end]
                    return matched
            remaining = deadline-time.monotonic()
            if remaining <= 0 or not select.select([master],[],[],remaining)[0]: break
            chunk = os.read(master,65536)
            if not chunk: break
            pending.extend(chunk)
        raise AssertionError((text,pending[-1000:].decode(errors="replace")))
    return expect
`;

test('PTY reader retains coalesced clipboard feedback and subsequent frames', () => {
  const probe = String.raw`
import os, select, time
${reader}
master, writer = os.pipe()
osc = '\x1b]52;c;c2F2ZWQt\x1b\\'
frame = b'\x1b[?2026l'
os.write(writer, osc.encode()+b'Selection copied'+frame+b'Next frame'+frame)
os.close(writer)
expect = make_expect(master)
assert expect(osc) == osc.encode()
assert expect('Selection copied') == b'Selection copied'+frame
assert expect('Next frame') == b'Next frame'+frame
os.close(master)
`;
  const result = spawnSync('python3', ['-c', probe], {encoding: 'utf8', timeout: 5000});
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});

// Drive the real launcher and bundled Pi. Keep the model offline, with a fresh
// HOME and no provider variables. The only accepted request prefills a draft.
const exercise = String.raw`
import os, sys, tempfile, subprocess, fcntl, termios, struct, time, select, socket, json, pathlib, signal, hashlib
${reader}
root = os.getcwd()
with tempfile.TemporaryDirectory(dir='/tmp') as home:
    master, slave = os.openpty()
    def resize(rows, cols):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    resize(30, 100)
    env = dict(PATH=os.environ['PATH'], HOME=home, TERM='xterm-256color', LANG='en_US.UTF-8', PI_OFFLINE='1',
               PI_CHAT_PEERS_DIR=home+'/peers')
    args = ['sh', root+'/scripts/start.sh', '--name', '@@reviewer', '--lang', 'en']
    if sys.argv[1] in ('off','workbench','draft'): args.append('--no-listen')
    if sys.argv[1] in ('workbench','draft'):
        profile=pathlib.Path(home+'/.pi/agent/pi-chat')
        profile.mkdir(parents=True)
        (profile/'peer.json').write_text('{"policy":"off"}')
    if sys.argv[1] == 'invalid-peer':
        profile=pathlib.Path(home+'/.pi/agent/pi-chat')
        profile.mkdir(parents=True)
        (profile/'peer.json').write_text('{broken')
    if sys.argv[1] == 'failed':
        pathlib.Path(home+'/blocked').touch()
        env['PI_CHAT_PEERS_DIR'] = home+'/blocked/peers'
    project = home + '/' + 'workspace-' * 14
    os.mkdir(project)
    if sys.argv[1]=='workbench':
        pathlib.Path(project,'AGENTS.md').write_text('Inspection test rules')
    if sys.argv[1] in ('rename','collab','session-drafts','workflow','chat-scroll','prompt-nav'):
        session = pathlib.Path(project,'rename.jsonl')
        stamp = '2026-01-01T00:00:00.000Z'
        entries = [
            dict(type='session',version=3,id='test-rename',cwd=os.path.realpath(project),timestamp=stamp),
            dict(type='message',id='m1',parentId=None,timestamp=stamp,message=dict(role='user',content='Original prompt',timestamp=1)),
            dict(type='message',id='m2',parentId='m1',timestamp=stamp,message=dict(role='assistant',content=[dict(type='text',text='Sample answer')],stopReason='stop',timestamp=2)),
        ]
        if sys.argv[1]=='collab':
            entries[1]['message']['content']='@pi @codex Review changes'
            tasks=[dict(target=name,task='Verify changes') for name in ['pi','codex']]
            results=[dict(agent=name,task='Verify changes',delegatedPrompt='Original delegation',status='done',output='Clean result') for name in ['pi','codex']]
            entries[2]['message']['content']=[dict(type='toolCall',id='tool1',name='orchestrate_agents',arguments=dict(tasks=tasks))]
            entries[2]['message']['stopReason']='toolUse'
            entries.append(dict(type='message',id='m3',parentId='m2',timestamp=stamp,message=dict(role='toolResult',toolCallId='tool1',toolName='orchestrate_agents',isError=False,content=[dict(type='text',text='Clean result')],details=dict(mode='parallel',results=results),timestamp=3)))
        if sys.argv[1]=='workflow':
            tasks=[dict(agent='worker',task=goal) for goal in ['Inspect','Verify']]
            entries[2]['message']['content']=[dict(type='toolCall',id='wf',name='subagent',arguments=dict(tasks=tasks))]
            entries[2]['message']['stopReason']='toolUse'
            entries.append(dict(type='message',id='m3',parentId='m2',timestamp=stamp,message=dict(role='toolResult',
                toolCallId='wf',toolName='subagent',isError=False,timestamp=3,details=dict(mode='parallel',results=[]),
                content=[dict(type='text',text='Final notice\n'+'x'*124+'\nFull workflow tail')])))
        if sys.argv[1]=='chat-scroll':
            env['SSH_TTY']='/dev/test'
            entries[2]['message']['content'][0]['text']='\n\n'.join('segment-%02d'%i for i in range(40))
        if sys.argv[1]=='prompt-nav':
            for n in (2,3):
                entries.append(dict(type='message',id='u'+str(n),parentId=entries[-1]['id'],timestamp=stamp,message=dict(role='user',content='Question '+str(n),timestamp=n*2)))
                entries.append(dict(type='message',id='a'+str(n),parentId=entries[-1]['id'],timestamp=stamp,message=dict(role='assistant',content=[dict(type='text',text=('Answer %d\n\n'%n)*32)],stopReason='stop',timestamp=n*2+1)))
        session.write_text(''.join(json.dumps(e)+'\n' for e in entries))
        other = pathlib.Path(project,'other.jsonl')
        other.write_text(session.read_text().replace('test-rename','test-other').replace('Original prompt','Other prompt'))
        args.extend(['--session',str(session),'--no-listen'])
    if sys.argv[1]=='draft':
        env['SSH_TTY'] = '/dev/test'  # Capture OSC 52 without changing the host clipboard.
        local_dir=pathlib.Path(home+'/.pi/agent/pi-chat/local')
        local_dir.mkdir(parents=True,exist_ok=True)
        key=hashlib.sha256(('draft:'+os.path.realpath(project)+':new').encode()).hexdigest()
        (local_dir/key).write_text('saved-draft-before-update')
    if sys.argv[1]=='workbench':
        env['SSH_TTY']='/dev/test'
        subprocess.run(['git','init','-q'],cwd=project,check=True,env=env)
        for name in ('delta-a.txt','delta-b.txt'):
            pathlib.Path(project,name).write_text(name)
    startup = sys.argv[1].startswith('startup-')
    if sys.argv[1]=='startup-images': env['REX_BLOCK']='image-test'
    if startup:
        if sys.argv[1]=='startup-step-plan': pathlib.Path(project,'step-plan').touch()
        gate = pathlib.Path(project, 'release')
        sent = pathlib.Path(project, 'sent')
        fake = pathlib.Path(home, 'test-pi')
        fake.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys, time
for line in sys.stdin:
    req = json.loads(line)
    cmd = req['type']
    if cmd=='extension_ui_response':
        pathlib.Path('choice').write_text(json.dumps(req))
        continue
    if cmd == 'get_state':
        while not pathlib.Path('release').exists():
            if os.getppid()==1: sys.exit(0)
            time.sleep(.01)
        if pathlib.Path('release').read_text() == 'fail': sys.exit(1)
        data = dict(sessionId='test', isStreaming=False, model=dict(id='mock', name='Mock Model', provider='test', input=['text','image']))
    elif cmd=='get_commands' and pathlib.Path('step-plan').exists():
        data=dict(commands=[dict(name='__pi_chat_plan',source='extension')])
    elif cmd == 'get_entries':
        history = pathlib.Path('history')
        data = dict(entries=json.loads(history.read_text()) if history.exists() else [],leafId='m1' if history.exists() else None)
    elif cmd=='get_commands' and pathlib.Path('btw-ready').exists():
        data=dict(commands=[])
    elif cmd=='get_available_models' and pathlib.Path('sample.txt').exists():
        data=dict(models=[dict(id=i,name=i,provider='test') for i in ['mock','second']])
    elif cmd == 'prompt':
        with open('sent','a') as out: print(json.dumps(req),file=out)
        data = dict(disposition='handled' if req['message'].startswith('/__pi_chat_plan ') else 'started')
    else: continue  # Leave all metadata pending to verify that it never blocks sending.
    print(json.dumps(dict(type='response',command=cmd,id=req['id'],success=True,data=data)),flush=True)
    if cmd=='prompt' and req['message'] in ('fold-first','fold-next'):
        def emit(kind, **kw):
            print(json.dumps(dict(type=kind, **kw)),flush=True)
        def delta(text):
            emit('message_update',assistantMessageEvent=dict(type='text_delta',contentIndex=0,delta=text))
        def wait_for(name):
            deadline=time.monotonic()+8
            while not pathlib.Path(name).exists():
                if os.getppid()==1 or time.monotonic()>deadline: sys.exit(1)
                time.sleep(.01)
        emit('agent_start')
        emit('message_end',message=dict(role='user',content=req['message']))
        text=chr(96)*3+'txt'+chr(10)+chr(10).join('line_'+str(i) for i in range(16))
        delta(text)
        if req['message']=='fold-first':
            wait_for('append')
            delta(chr(10)+'line_16'+chr(10)+chr(96)*3+chr(10)*2+'fold-updated')
            wait_for('finalize')
            text+=chr(10)+'line_16'+chr(10)+'final-tail-visible'
        else:
            wait_for('next-finalize')
        text+=chr(10)+chr(96)*3+chr(10)*2+'done-'+req['message']
        emit('message_end',message=dict(role='assistant',stopReason='stop',content=[dict(type='text',text=text)]))
        emit('agent_settled',aborted=False)
        continue
    if cmd=='prompt' and pathlib.Path('step-plan').exists():
        message=req['message']
        if message.startswith('/__pi_chat_plan '): continue
        print(json.dumps(dict(type='agent_start')),flush=True)
        print(json.dumps(dict(type='message_end',message=dict(role='user',content=message))),flush=True)
        time.sleep(.15)
        answer='- [ ] design-api\\n- [ ] verify-api'
        if '[step-ok:' in message:
            answer='checked\\n'+message.splitlines()[-1]
            if 'verify-api' in message and not pathlib.Path('blocked').exists():
                pathlib.Path('blocked').touch()
                answer='blocked on verification'
        print(json.dumps(dict(type='message_end',message=dict(role='assistant',content=[dict(type='text',text=answer)],stopReason='stop'))),flush=True)
        print(json.dumps(dict(type='agent_settled',aborted=False)),flush=True)
        continue
    if cmd=='prompt' and req.get('message') not in ('queue-error-test','first-prompt'):
        print(json.dumps(dict(type='extension_ui_request',id='ack',method='notify',message='RPC-RECEIVED',notifyType='info')),flush=True)
    if cmd=='prompt' and req.get('message')=='queue-error-test':
        while not pathlib.Path('finish-turn').exists():
            if os.getppid()==1: sys.exit(0)
            time.sleep(.01)
        print(json.dumps(dict(type='message_end',message=dict(role='assistant',stopReason='error',errorMessage='TEST-FAILURE',content=[]))),flush=True)
        print(json.dumps(dict(type='agent_settled',aborted=False)),flush=True)
    if cmd=='prompt' and req.get('message','').startswith('lost-release-'):
        reply = 'REPLY-' + req['message'].upper()
        print(json.dumps(dict(type='message_end',message=dict(role='assistant',stopReason='stop',content=[dict(type='text',text=reply)]))),flush=True)
        print(json.dumps(dict(type='agent_settled',aborted=False)),flush=True)
    if cmd=='prompt' and pathlib.Path('btw-auth').exists():
        while not pathlib.Path('choose-now').exists():
            if os.getppid()==1: sys.exit(0)
            time.sleep(.02)
        print(json.dumps(dict(type='extension_ui_request',id='choose',method='select',title='pick-option',options=['FIRST','SECOND'])),flush=True)
""")
        fake.chmod(0o755)
        args.extend(['--pi',str(fake),'--no-listen','--profile-startup'])
    proc = subprocess.Popen(args, cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    expect = make_expect(master)
    def send(b):
        os.write(master,b)
    def request(payload):
        s=socket.socket(socket.AF_UNIX)
        s.settimeout(4)
        s.connect(info['socketPath'])
        s.sendall(json.dumps(payload).encode()+b'\n')
        return s
    try:
        if startup:
            expect('Edit draft')
            if sys.argv[1]=='startup-stream-code':
                gate.touch()
                expect('Mock Model')
                send(b'fold-first')
                expect('fold-first')
                send(b'\r')
                expect('Show remaining 10 lines')
                # Row 13 holds the fold control in the 100 x 30 viewport.
                send(b'\x1b[<0;22;13M')
                pathlib.Path(project,'append').touch()
                expect('fold-updated')
                send(b'\x1b[<0;22;13m')
                expect('Collapse code')
                pathlib.Path(project,'finalize').touch()
                expect('final-tail-visible')
                send(b'fold-next')
                expect('fold-next')
                send(b'\r')
                expect('Show remaining 10 lines')
                resize(27,32)
                os.kill(proc.pid,signal.SIGWINCH)
                expect('Show 10 more')
                pathlib.Path(project,'next-finalize').touch()
                expect('done-fold-next')
                send(b'\x11')
                expect('\x1b[?1049l')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            if sys.argv[1] in ('startup-review','startup-cross-review','startup-btw','startup-btw-auth'):
                btw=sys.argv[1].startswith('startup-btw')
                auth=sys.argv[1]=='startup-btw-auth'
                if auth: pathlib.Path(project,'btw-auth').touch()
                cross=sys.argv[1]=='startup-cross-review'
                requests=[]
                import http.server, threading
                release_review=threading.Event()
                class Handler(http.server.BaseHTTPRequestHandler):
                    def do_POST(self):
                        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                        requests.append(data)
                        assert not data.get('tools')
                        if btw:
                            assert 'sample.txt' not in str(data) and 'why now' in str(data)
                            assert 'first-prompt' in str(data)
                            assert 'code reviewer' not in str(data)
                        else: assert 'sample.txt' in str(data)
                        assert release_review.wait(10)
                        finding=dict(severity='P1',path='sample.txt',line=1,side='new',title='fix item',description='impact',evidence='sample')
                        content=json.dumps(dict(schemaVersion=1,summary='fixture',findings=[finding]))
                        if btw: content='answer-only'
                        self.send_response(200)
                        self.send_header('Content-Type','text/event-stream')
                        self.end_headers()
                        for delta,reason in [({'role':'assistant','content':content},None),({},'stop')]:
                            msg=dict(id='local',object='chat.completion.chunk',model='mock',choices=[dict(index=0,delta=delta,finish_reason=reason)])
                            self.wfile.write(('data: '+json.dumps(msg)+'\n\n').encode())
                        self.wfile.write(b'data: [DONE]\n\n')
                server=http.server.HTTPServer(('127.0.0.1',0),Handler)
                threading.Thread(target=server.serve_forever,daemon=True).start()
                agent=pathlib.Path(home,'.pi','agent')
                agent.mkdir(parents=True,exist_ok=True)
                provider=dict(baseUrl='http://127.0.0.1:'+str(server.server_port)+'/v1',api='openai-completions',apiKey='dummy',models=[dict(id='mock',name='Mock',contextWindow=32000,maxTokens=4096)])
                if cross: provider['models'].append(dict(id='second',name='Second',contextWindow=32000,maxTokens=4096))
                (agent/'models.json').write_text(json.dumps(dict(providers=dict(test=provider))))
                subprocess.run(['git','init','-q'],cwd=project,env=env,check=True)
                pathlib.Path(project,'sample.txt').write_text('sample')
                if btw: pathlib.Path(project,'btw-ready').touch()
                subprocess.run(['git','add','sample.txt'],cwd=project,env=env,check=True)
                gate.touch()
                expect('Mock Model')
                if btw:
                    send(b'first-prompt')
                    expect('first-prompt')
                    send(b'\r')
                    expect('Waiting')
                    send(b'/btw why now')
                    expect('why now')
                    send(b'\x1b[13;3u')
                    expect('Ask separately')
                    assert len(sent.read_text().splitlines())==1 and not requests
                    send(b'\r')
                    expect('Esc to hide')
                    if auth:
                        pathlib.Path(project,'choose-now').touch()
                        expect('pick-option')
                        time.sleep(.16)
                        send(b'\x1b[B')
                        time.sleep(.2)
                        release_review.set()
                        time.sleep(1)
                        send(b'\r')
                        expect('View answer')
                        time.sleep(.15)
                        assert json.loads(pathlib.Path(project,'choice').read_text())['value']=='SECOND'
                        send(b'\x1b')
                        expect('Waiting')
                        send(b'\x11')
                        expect('Ctrl+Q')
                        send(b'\x11')
                        expect('[pi-chat startup] rpc_start=')
                        assert proc.wait(timeout=6)==0
                        sys.exit(0)
                    send(b'\x1b')
                    expect('Asking')
                    release_review.set()
                    expect('Side answer ready',12)
                    send(b'/side-question')
                    expect('/side-question')
                    send(b'\r')
                    expect('View answer')
                    send(b'\r')
                    expect('answer-only')
                    assert len(sent.read_text().splitlines())==1 and len(requests)==1
                    send(b'\x1b')
                    expect('View answer')
                    send(b'\x1b[B')
                    time.sleep(.12)
                    send(b'\r')
                    expect('Enter preview')
                    send(b'next-question')
                    expect('next-question')
                    send(b'\x1b[<0;13;14M\x1b[<0;13;14m')
                    time.sleep(.14)
                    send(b'XYZ')
                    expect('XYZ-question')
                    send(b'\x05')
                    time.sleep(.12)
                    send(b'\x1b[13;3u')
                    time.sleep(.12)
                    send(b'second-line')
                    expect('second-line')
                    send(b'\r')
                    expect('Ask separately')
                    send(b'q')
                    expect('> answer-only')
                    send(b'\x1a')
                    time.sleep(.15)
                    assert len(sent.read_text().splitlines())==1 and len(requests)==1
                    expect('Waiting')
                    send(b'\x11')
                    expect('Ctrl+Q')
                    send(b'\x11')
                    expect('[pi-chat startup] rpc_start=')
                    assert proc.wait(timeout=6)==0
                    sys.exit(0)
                send(b'/code-review')
                expect('/code-review')
                send(b'\r')
                expect('Review current changes',4)
                send(b'\r')
                frame=expect('Start review')
                assert b'sample.txt' not in frame and not requests
                assert b'1/2' in frame and b'untracked' in frame
                if cross:
                    send(b'\x1b[B')
                    time.sleep(.10)
                    send(b'\r')
                    expect('test/second')
                    send(b'\x1b[B')
                    time.sleep(.12)
                    send(b' ')
                    expect('☑ test/second')
                    send(b'\r')
                    expect('Select reviewers')
                    send(b'\r')
                    expect('Confirm recipients')
                    assert not requests
                    send(b'\x1b[F')
                    time.sleep(.12)
                send(b'\r')
                expect('Esc to hide')
                send(b'\x1b')
                expect('/ Commands')
                release_review.set()
                expect('Review complete',12)
                send(b'/code-review')
                expect('/code-review')
                send(b'\r')
                frame=expect('fix item',12)
                if cross:
                    assert b'2/2' in frame
                    assert sorted(r['model'] for r in requests)==['mock','second']
                    assert requests[0]['messages']==requests[1]['messages']
                    send(b'v')
                    expect('Sources & log')
                    send(b'\x1b')
                    expect('fix item')
                send(b'/')
                time.sleep(.12)
                send(b'fix item')
                time.sleep(.12)
                send(b'\x03')
                time.sleep(.12)
                send(b' ')
                expect('☑')
                send(b'f')
                expect('Preview draft')
                send(b'\x1b[B')
                time.sleep(.12)
                send(b'\r')
                expect('lines ·')
                send(b'\x1a')
                expect('/ Commands')
                send(b'\x1bz')
                expect('lines ·')
                assert not sent.exists()
                send(b'\x11')
                expect('Ctrl+Q')
                send(b'\x11')
                expect('[pi-chat startup] rpc_start=')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            if sys.argv[1] in ('startup-queue','startup-queue-error'):
                if sys.argv[1]=='startup-queue':
                    resize(30, 50)
                    os.kill(proc.pid,signal.SIGWINCH)
                gate.touch()
                expect('Mock Model')
                prompt = 'queue-error-test' if sys.argv[1]=='startup-queue-error' else 'first-prompt'
                send(prompt.encode())
                expect(prompt)
                send(b'\r')
                expect('Waiting')
                send(b'pending-prompt')
                expect('pending-prompt')
                send(b'\x1b[13;3u')
                expect('Queued')
                if sys.argv[1]=='startup-queue-error':
                    pathlib.Path(project,'finish-turn').touch()
                    expect('TEST-FAILURE')
                    time.sleep(.45)
                    assert len(sent.read_text().splitlines())==1
                send(b'/queue')
                expect('/queue')
                send(b'\r')
                expect('Send now')
                if sys.argv[1]=='startup-queue':
                    # Skip disabled movement buttons to focus Send, then reopen.
                    send(b'\x1b[C')
                    expect('Send now')
                    send(b'\x1b')
                    expect('Queue 1')
                    send(b'\x1b[A')
                    expect('Local follow-up')
                send(b'\r')
                expect('pending-prompt')
                assert len(sent.read_text().splitlines())==1
                send(b'\x11')
                expect('Ctrl+Q')
                send(b'\x11')
                expect('[pi-chat startup] rpc_start=')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            if sys.argv[1]=='startup-step-plan':
                gate.touch()
                expect('Mock Model')
                send(b'/plan build-api')
                expect('build-api')
                send(b'\r')
                expect('Approve steps')
                assert len(sent.read_text().splitlines())==2
                send(b'a')
                expect('paused 1/2')
                prompts=[json.loads(line)['message'] for line in sent.read_text().splitlines()]
                assert prompts[0]=='/__pi_chat_plan on' and prompts[2]=='/__pi_chat_plan off'
                assert len(prompts)==5 and 'design-api' in prompts[3] and 'verify-api' in prompts[4]
                send(b'/plan alternative')
                expect('alternative')
                send(b'\r')
                expect('Approve steps')
                send(b'q')
                expect('Plan mode off')
                send(b'/plan resume')
                expect(' resume')
                send(b'\r')
                expect('Confirm resume')
                assert len(sent.read_text().splitlines())==7
                send(b'a')
                expect('2/2 ✓')
                prompts=[json.loads(line)['message'] for line in sent.read_text().splitlines()]
                assert len(prompts)==9 and prompts[-2]=='/__pi_chat_plan off' and 'verify-api' in prompts[-1] and 'design-api' not in prompts[-1]
                send(b'\x11')
                expect('[pi-chat startup] rpc_start=')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            if sys.argv[1]=='startup-plan':
                entry=dict(type='message',id='m1',parentId=None,message=dict(role='assistant',content=[dict(type='text',text='TEST-PLAN')],stopReason='stop'))
                pathlib.Path(project,'history').write_text(json.dumps([entry]))
                gate.touch()
                expect('TEST-PLAN')
                send(b'/plan review')
                expect(' review')
                send(b'\r')
                expect('Approve and start')
                for key in (b'\x1b[97;9u',b'\x1b[120;9u',b'\x1b[99;9u'):
                    send(key)
                time.sleep(.25)
                assert not sent.exists()
                send(b'a')
                expect('RPC-RECEIVED')
                assert 'Approved' in sent.read_text()
                send(b'\x11')
                expect('Ctrl+Q')
                send(b'\x11')
                expect('[pi-chat startup] rpc_start=')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            if sys.argv[1]=='startup-lost-release':
                gate.touch()
                expect('Mock Model')
                send(b'lost-release-one')
                expect('lost-release-one')
                send(b'\r')
                expect('REPLY-LOST-RELEASE-ONE')
                # Bare click inside chat without a matching release (e.g., mouse-up outside terminal).
                send(b'\x1b[<0;20;6M')
                time.sleep(.1)
                send(b'lost-release-two')
                expect('lost-release-two')
                send(b'\r')
                expect('REPLY-LOST-RELEASE-TWO')
                # Active drag inside chat without a matching release, followed by typing the next turn.
                send(b'\x1b[<0;20;6M\x1b[<32;34;6M')
                time.sleep(.1)
                send(b'lost-release-three')
                expect('lost-release-three')
                send(b'\r')
                expect('REPLY-LOST-RELEASE-THREE')
                send(b'\x11')
                expect('\x1b[?1049l')
                assert proc.wait(timeout=6)==0
                sys.exit(0)
            send(b'early-message')
            expect('early-message')
            if sys.argv[1]=='startup-images':
                import re, base64
                picture = pathlib.Path(project,'shot.png')
                picture.write_bytes(pathlib.Path(root,'docs/assets/commands.png').read_bytes())
                def click_image(history=False):
                    buf = b''
                    end = time.monotonic()+5
                    while time.monotonic()<end:
                        if not select.select([master],[],[],.1)[0]: continue
                        buf += os.read(master,65536)
                        hits = re.findall(rb'\x1b\[(\d+);(\d+)H\x1b_Gq=2,a=p,C=1,c=\d+,r=\d+,x=0',buf)
                        matches = [(r,c) for r,c in hits if (int(r)<16)==history]
                        if matches: break
                    else: raise AssertionError(buf[-300:])
                    row,col=matches[0]
                    click=b'\x1b[<0;'+col+b';'+row
                    send(click+b'M'+click+b'm')
                    expect('Esc Back')
                    expect('a=p,C=1,c=',5)
                    send(b'\x1b')
                    expect('early-message')
                send(b'\x1b[200~'+str(picture).encode()+b'\x1b[201~')
                click_image()
                block=dict(type='image',data=base64.b64encode(picture.read_bytes()).decode(),mimeType='image/png')
                entry=dict(type='message',id='m1',parentId=None,message=dict(role='user',content=[block]))
                pathlib.Path(project,'history').write_text(json.dumps([entry]))
                gate.touch()
                click_image(True)
                send(b'\x11')
                expect('Ctrl+Q')
                send(b'\x11')
                expect('[pi-chat startup]')
                assert proc.wait(timeout=6)==0 and not sent.exists()
                sys.exit(0)
            if sys.argv[1]=='startup-send':
                image = pathlib.Path(project,'photo.png')
                image.write_bytes(b'\x89PNG\r\n\x1a\n' + bytes(32))
                send(b'\x1b[200~'+str(image).encode()+b'\x1b[201~')
                expect('photo.png')
            send(b'\r')
            expect('when ready')
            if sys.argv[1]=='startup-retry':
                gate.write_text('fail')
                expect('Ctrl+R Retry')
                gate.write_text('ok')
                send(b'\x12')
                expect('Mock Model')
                assert not sent.exists()
                send(b'\r')
            elif sys.argv[1]=='startup-cancel':
                send(b'\x1b')
                time.sleep(.2)
                gate.touch()
                expect('Mock Model')
                assert not sent.exists()
                send(b'\r')
            elif sys.argv[1]=='startup-edit':
                send(b'-edited')
                expect('-edited')
                gate.touch()
                expect('Mock Model')
                assert not sent.exists()
                send(b'\r')
            else:
                send(b'\r')
                gate.touch()
            # Drain redraws while Pi starts. Waiting for the file with an unread
            # PTY can block Ink's synchronous writes before it sends the RPC.
            expect('RPC-RECEIVED')
            send(b'\x11')
            expect('Ctrl+Q')
            send(b'\x11')
            expect('[pi-chat startup] rpc_start=')
            assert proc.wait(timeout=6)==0
            requests = [json.loads(line) for line in sent.read_text().splitlines()]
            assert len(requests)==1, requests
            assert requests[0]['message']==('early-message-edited' if sys.argv[1]=='startup-edit' else 'early-message')
            if sys.argv[1]=='startup-send': assert len(requests[0]['images'])==1
            sys.exit(0)
        if sys.argv[1]=='workflow':
            expect('Final notice',20)
            send(b'\x01')
            expect('[R] Workflow result')
            send(b'R')
            expect('Full workflow tail')
            send(b'\x1b')
            expect('[R] Workflow result')
            send(b'\x1b[63;2u')  # Kitty shifted question mark
            expect('Shortcuts and usage')
            send(b'\x1b')
            expect('[R] Workflow result')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='collab':
            expect('Review changes',20)
            send(b'\x1bOS')
            expect('Collaboration')
            send(b'codex')
            expect('codex')
            send(b'\r')
            expect('Task details')
            send(b'\r')
            expect('Original delegation')
            send(b'\x1b')
            expect('Task details')
            send(b'\x1b')
            screen=expect('Collaboration')
            assert b'codex' in screen
            send(b'\t')
            expect('Manage windows')
            send(b'\x1b')
            expect('Collaboration')
            send(b'\x1b')
            expect('Review changes')
            send(b'\x01')
            expect('s steer')
            send(b's')
            expect('Steer agent pi')
            send(b'keep-this-draft')
            expect('keep-this-draft')
            send(b'\t')
            expect('Enter View')
            send(b'\x01')
            expect('Esc close')
            send(b's')
            expect('Draft kept')
            send(b'\t')
            assert b'keep-this-draft' in expect('Enter View')
            send(b'\t')
            expect('s steer')
            resize(14,100)
            os.kill(proc.pid,signal.SIGWINCH)
            expect('Agents 2/2')
            # The hidden dock must return focus to the draft. Tab now selects tools.
            send(b'\t')
            expect('Enter View')
            send(b'\x11')
            expect('Ctrl+Q')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='chat-scroll':
            import base64, re
            expect('segment-39',20)
            send(b'\x1b[<0;30;20M\x1b[<32;7;1M')
            frame=expect('segment-10',7)
            assert '┃'.encode() not in frame, frame
            send(b'\x1b[<0;7;1m')
            frame=expect('Selection copied')
            copied=base64.b64decode(frame.split(b'\x1b]52;c;')[-1].split(b'\x1b')[0])
            assert b'segment-11' in copied and b'segment-35' in copied, copied
            send(b'\x06')
            expect('Shift+Enter')
            send(b'segment-')
            expect('1/40')
            send(b'\x1b[<65;20;10M'*24)
            frame=expect('segment-')
            assert b'segment-11' in re.sub(rb'\x1b\[[0-9;]*m',b'',frame)
            send(b'\r')
            expect('2/40')
            send(b'\x1b')
            expect('segment-')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='prompt-nav':
            expect('Answer 3',20)
            def click_mark(y):
                send(('\x1b[<0;98;%dM\x1b[<0;98;%dm'%(y,y)).encode())
            click_mark(9)
            expect('Original prompt',4)
            click_mark(11)
            expect('Answer 2',4)
            click_mark(15)
            expect('Outline',4)
            send(b'\x1b')
            expect('Answer 2',4)
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='session-drafts':
            def switch_to(query):
                send(b'\x02')
                expect('Session hub')
                send(query.encode())
                expect('↳')
                send(b'\r')
                expect('⌕ '+query.lower())
                send(b'\x1b')
                expect(query+' prompt')
            expect('Sample answer',20)
            send(b'private-A')
            expect('private-A')
            send(b'\x13')
            assert b'Stashed' in expect('Draft stashed')
            switch_to('Other')
            send(b'public-B')
            expect('public-B')
            send(b'\x13')
            expect('Draft stashed')
            switch_to('Original')
            send(b'\x1a')
            expect('private-A')
            switch_to('Other')
            send(b'\x13')
            expect('public-B')
            send(b'\x11')
            expect('Ctrl+Q')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='rename':
            expect('Sample answer',20)
            send(b'/name Renamed-123')
            expect('Renamed-123')
            send(b'\r')
            expect('Renamed to')
            send(b'\x12')
            screen=expect('Session hub')
            assert b'Renamed-123' in screen,screen[-1600:]
            if b'Other prompt' not in screen: expect('Other prompt')
            send(b'Other')
            expect('↳')
            send(b'\x0f')
            expect('Open and clone')
            send(b'\r')
            expect('Rename session')
            send(b'\x15')
            time.sleep(.12)
            send(b'Other-456')
            expect('Other-456')
            send(b'\r')
            expect('Session hub')
            assert json.loads(other.read_text().splitlines()[-1])['name']=='Other-456',other.read_text()[-240:]
            assert any(e.get('type')=='session_info' and e.get('name')=='Renamed-123' for e in map(json.loads,session.read_text().splitlines()))
            send(b'\x0f')
            expect('Open and clone')
            for _ in range(2):
                send(b'\x1b[B')
                time.sleep(.15)
            send(b'\r')
            screen=expect('Choose a prompt')
            if b'Other prompt' not in screen: expect('Other prompt')
            send(b'\x1b')
            expect('Sample answer')
            send(b'\x02')
            expect('Session hub')
            send(b'Original')
            expect('↳')
            send(b'\x0f')
            expect('Open and clone')
            for _ in range(3):
                send(b'\x1b[B')
                time.sleep(.15)
            send(b'\r')
            expect('Forked from')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1] in ('confirm','preferences','failed'):
            expect('pi-chat pi',20)
            assert not list(pathlib.Path(home+'/peers').glob('*'))
            send(b'/window')
            expect('/window')
            send(b'\r')
            expect('Enable collaboration')
            send(b'\r')
            expect('Enable and ask each time')
            if sys.argv[1]=='preferences':
                send(b'\x1b[B')
                expect('Stay off')
            send(b'\r')
        if sys.argv[1]=='invalid-peer':
            screen = expect('Window collaboration config invalid',20)
            assert not list(pathlib.Path(home+'/peers').glob('*'))
            assert b'Enable and ask each time' not in screen
            send(b'/window')
            expect('/window')
            send(b'\r')
            expect('Fix collaboration config')
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'\x11')
            expect('\x1b[?1049l')
            assert proc.wait(timeout=6)==0
            sys.exit(0)
        if sys.argv[1]=='workbench':
            screen = expect('pi-chat pi',20)
            assert 'What’s new'.encode() not in screen
            assert not list(profile.glob('seen-*'))
            assert b'Session details' not in screen
            assert '◷'.encode() in screen and '◷ Sessions'.encode() not in screen
            # Open the footer menu at the right edge of the 100x30 workbench.
            send(b'/code-review')
            expect('/code-review')
            send(b'\r')
            expect('Review current changes',4)
            send(b'\r')
            expect('Review scope')
            send(b'\r')
            expect('delta-a.txt')
            send(b'a')
            expect('3/3')
            send(b'\x1b')
            expect('Review scope')
            send(b'\r')
            expect('delta-a.txt')
            send(b' ')
            expect('1/3')
            send(b'\r')
            expect('Start review')
            send(b'\x1b')
            expect('Review current changes')
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'\x1b[<0;95;29M\x1b[<0;95;29m')
            menu_screen = expect('Environment & extensions')
            assert b'Search sessions' not in menu_screen
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'\x1bOP')
            expect('Essentials')
            send(b'\t')
            expect('All bindings')
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'/bg printf "job-line-one\\nhttp://localhost:4321\\n"')
            expect('4321')
            send(b'\r')
            expect('/tasks')
            send(b'/tasks')
            expect('/tasks')
            send(b'\r')
            expect('#1 printf')
            send(b'\r')
            log_screen = expect('Copy URL')
            assert b'job-line-one' in log_screen
            send(b'\x06')
            expect('End find')
            send(b'job-line-one')
            expect('1/1')
            send(b'\x1b')
            expect('Copy URL')
            send(b'u')
            expect('\x1b]52;c;aHR0cDovL2xvY2FsaG9zdDo0MzIx')
            send(b'q')
            expect('> job-line-one')
            send(b'\x1b')
            time.sleep(.08)
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'/inspect')
            expect('/inspect')
            send(b'\r')
            expect('Skills')
            send(b'\x1b[F')
            time.sleep(.12)
            send(b'\r')
            expect('AGENTS.md')
            send(b'AGENT')
            time.sleep(.12)
            send(b'\r')
            expect('Inspection test rules')
            send(b'\x1b')
            expect('AGENTS.md')
            send(b'\x1b')
            expect('Skills')
            send(b'\x1b')
            expect('pi-chat pi')
            for key,label in [(b'\x02','Session hub'),(b'\x1bOR','Session hub'),(b'\x1bOS','Collaboration'),(b'\x1b[15~','Tool log'),(b'\x1b[17~','Prompt history')]:
                send(key)
                screen=expect(label)
                if key==b'\x1bOS':
                    assert b'@pi' in screen and b'No collaboration history' in screen
                if key==b'\x1bOR':
                    send(b'\t')
                    expect('[Pinned]')
                    send(b'\x1b[Z')
                    expect('[Recent]')
                send(b'\x1b')
                expect('pi-chat pi')
            send(b'\x1b[18~')
            expect('delta-a.txt')
            send(b'\t')
            expect('No changes here')
            send(b'\x1b[Z')
            expect('delta-a.txt')
            send(b'delta')
            expect('delta')
            send(b'\r')
            expect('Tab Next')
            send(b'\x06')
            expect('Page 0/0')
            send(b'delta')
            expect('1/1')
            send(b'\x1b')
            expect('Ctrl+F')
            send(b'c')
            expect('\x1b]52;c;K2RlbHRhLWEudHh0')
            send(b'\t')
            expect('2/2')
            send(b'\x1b')
            expect('delta-b.txt')
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'\x1bOQ')
            expect('Function keys')
            send(b'function')
            expect('function')
            send(b'\r')
            expect('F10')
            send(b'\r')
            expect('Sessions')
            send(b'\x1b')
            expect('F10')
            send(b'\r')
            expect('Sessions')
            send(b'\x1b[B')
            expect('Collaboration')
            send(b'\r')
            expect('F3')
            send(b'\x1b')
            expect('pi-chat pi')
            send(b'\x1bOR')
            expect('Collaboration')
            send(b'\x1b')
            expect('pi-chat pi')
        elif sys.argv[1]=='draft':
            expect('saved-draft-before-update',20)
            send(b'\x1b[<0;9;27M\x1b[<32;15;27M\x1b[<0;15;27m')
            expect('\x1b[7m')
            send(b'\x1b[<2;12;27M\x1b[<2;12;27m')
            expect('Select all')
            send(b'\x1b[<0;28;13M\x1b[<0;28;13m')
            expect('\x1b]52;c;c2F2ZWQt\x1b\\')  # saved-
            expect('Selection copied')
            send(b'\x1b[120;9u')  # Cmd+X as encoded by Rex
            cut = expect('draft-before-update')
            assert b'\x1b]52;c;c2F2ZWQt\x1b\\' in cut
            send(b'\x1a')  # Ctrl+Z restores the original selection.
            expect('saved-')
            send(b'\x1b[3~')
            expect('draft-before-update')
            send(b'\x1b[<2;12;27M\x1b[<2;12;27m')
            expect('Select all')
            send(b'\x1b[<0;28;15M\x1b[<0;28;15m')
            expect('\x1b[7m')
            send(b'replacement')
            expect('replacement')
            send(b'\x1b[200~\nrow2\nrow3\nrow4\nrow5\nrow6\nrow7\nrow8\x1b[201~')
            expect('row8')
            send(b'\x1b[<64;14;26M'*4)
            expect('eplacement')
            send(b'\x1b[<65;14;26M'*4)
            expect('ow4')
            # Hold above the input until the first line scrolls into the selection.
            send(b'\x1b[<0;13;27M\x1b[<32;9;22M')
            expect('eplacement↵')  # Ink may reuse the leading 'r' from row2.
            send(b'\x1b[<0;9;22m')
            send(b'\x1b[<2;12;24M\x1b[<2;12;24m')
            expect('Select all')
            send(b'\x1b[<0;28;14M\x1b[<0;28;14m')
            import base64
            selected = b'replacement\nrow2\nrow3\nrow4\nrow5\nrow6\nrow7\nrow8'
            cut = expect('@ Files')
            assert b'\x1b]52;c;' + base64.b64encode(selected) + b'\x1b\\' in cut
            send(b'after-scroll')
            expect('after-scroll')
            send(b'\x1b[200~'+b'first\n'*15+b'\x1b[201~')
            expect('16 lines]')
            send(b'\x1b[200~'+b'second\n'*18+b'\x1b[201~')
            expect('19 lines]')
            send(b'\x1be')  # Alt+E expands the second paste
            expect('second')
            send(b'\x1a')
            expect('19 lines]')
            assert not list(pathlib.Path(home+'/.pi/agent/pi-chat').glob('seen-*'))
        elif sys.argv[1]=='failed':
            # The welcome hint also says "Listener failed". Match the warning itself.
            expect('Listener failed. Check',5)
        else:
            expect('pi-chat pi',20)
        files = list(pathlib.Path(home+'/peers').glob('*.json'))
        pref = pathlib.Path(home+'/.pi/agent/pi-chat/peer.json')
        def saved(mode):
            end = time.monotonic()+4
            while time.monotonic()<end:
                if pref.exists() and json.loads(pref.read_text())['policy']==mode:
                    if bool(list(pathlib.Path(home+'/peers').glob('*.json'))) == (mode!='off'): return
                time.sleep(.02)
            raise AssertionError(mode)
        if sys.argv[1]=='preferences':
            saved('off')
            send(b'\x1bOQ')
            expect('Window collaboration')
            send(b'\r')
            expect('Ask every time')
            send(b'\r')
            # Drain the PTY while Ink redraws. Polling files first can block a
            # synchronous terminal write before the listener finishes starting.
            expect('Saved')
            saved('confirm')
            send(b'\x1bOQ')
            expect('Window collaboration')
            send(b'\r')
            expect('Ask every time')
            send(b'\x1b[B')
            expect('Disable listener')
            send(b'\x1b[B')
            expect('Auto-accept')
            send(b'\r')
            expect('Trust local windows')
            send(b'\r')
            expect('Ask every time')
            saved('confirm')
            send(b'\x1b[B')
            expect('Disable listener')
            send(b'\x1b[B')
            expect('Auto-accept')
            send(b'\r')
            expect('Trust local windows')
            send(b'\x1b[B')
            expect('Trust local windows')
            send(b'\r')
            expect('Win:auto')
            saved('confirm')
            resize(24,42)
            os.kill(proc.pid,signal.SIGWINCH)
            expect('W:auto')
        elif sys.argv[1]=='failed':
            assert json.loads(pref.read_text())['policy']=='confirm'
            assert not pathlib.Path(env['PI_CHAT_PEERS_DIR']).exists()
        elif sys.argv[1] in ('workbench','draft'):
            assert not files
        elif sys.argv[1] in ('off','skip'):
            assert not files and not pref.exists()
            send(b'\x0b')
            expect('Search commands')
            send(b'\x1b')
            expect('pi-chat pi')
            if sys.argv[1]=='off':
                send(b'\x1bOQ')
                expect('Interface language')
                send(b'\x1b[B')
                expect('Interface language')
                send(b'\r')
                expect('System default')
                send(b'\x1b[B')
                expect('简体中文')
                send(b'\r')
                expect('Restart to apply')
                assert pref.with_name('language').read_text().strip() == 'zh-CN'
                help_text = subprocess.check_output(['sh', root+'/scripts/start.sh', '--help'], cwd=project, env=env, timeout=8)
                assert '用法'.encode() in help_text
            resize(8,28)
            os.kill(proc.pid, signal.SIGWINCH)
            expect('Enlarge pane')
            resize(20,72)
            os.kill(proc.pid, signal.SIGWINCH)
            expect('Ctrl+P')
        else:
            saved('confirm')
            files=list(pathlib.Path(home+'/peers').glob('*.json'))
            assert len(files)==1
            info=json.loads(files[0].read_text())
            assert info['name']=='reviewer'
            send(b'/window')
            expect('/window')
            send(b'\r')
            # The title also appears on the loading frame, before Enter has a target.
            expect('This window')
            send(b'\r')
            expect('Rename this window only')
            send(b'-new')
            expect('-new')
            send(b'\r')
            expect('Manage windows')
            assert json.loads(files[0].read_text())['name']=='reviewer-new'
            send(b'\x1b')
            expect('pi-chat pi')
            resize(24,56)
            os.kill(proc.pid, signal.SIGWINCH)
            expect('Ctrl+P')
            with request(dict(type='prompt',message='reject-this-task',wait=False)) as s:
                expect('reject-this-task')
                send(b'\r')
                expect('pi-chat pi')
                assert json.loads(s.recv(65536))['ok'] is False
            with request(dict(type='handoff',summary='only-draft',autoSend=False)) as s:
                expect('only-draft')
                send(b'\x1b[B')
                expect('Yes')
                send(b'\r')
                expect('only-draft')
                assert json.loads(s.recv(65536))['ok'] is True
        send(b'\x11')
        if sys.argv[1] in ('confirm','draft'):
            expect('Ctrl+Q')
            send(b'\x11')
        expect('\x1b[?1049l')
        assert proc.wait(timeout=6)==0
        assert not list(pathlib.Path(home+'/peers').glob('*.json'))
    finally:
        os.close(master)
        if proc.poll() is None:
            proc.terminate()
            try: proc.wait(timeout=2)
            except subprocess.TimeoutExpired: proc.kill(); proc.wait()
`;

for (const mode of [
  'off',
  'skip',
  'invalid-peer',
  'confirm',
  'preferences',
  'failed',
  'workbench',
  'draft',
  'rename',
  'collab',
  'workflow',
  'session-drafts',
  'chat-scroll',
  'prompt-nav',
  'startup-send',
  'startup-stream-code',
  'startup-review',
  'startup-btw',
  'startup-btw-auth',
  'startup-cross-review',
  'startup-retry',
  'startup-edit',
  'startup-cancel',
  'startup-images',
  'startup-plan',
  'startup-step-plan',
  'startup-queue',
  'startup-queue-error',
  'startup-lost-release',
]) {
  test('real PTY launch and teardown · ' + mode, {timeout: 45000}, () => {
    const result = spawnSync('python3', ['-c', exercise, mode], {encoding: 'utf8', timeout: 40000});
    assert.equal(result.status, 0, result.error?.message || result.stderr);
  });
}
