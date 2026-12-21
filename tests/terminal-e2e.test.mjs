import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

// Drive the real launcher and bundled Pi. Keep the model offline, with a fresh
// HOME and no provider variables. The only accepted request prefills a draft.
const exercise = String.raw`
import os, sys, tempfile, subprocess, fcntl, termios, struct, time, select, socket, json, pathlib, signal
root = os.getcwd()
with tempfile.TemporaryDirectory(dir='/tmp') as home:
    master, slave = os.openpty()
    def resize(rows, cols):
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    resize(30, 100)
    env = dict(PATH=os.environ['PATH'], HOME=home, TERM='xterm-256color', LANG='en_US.UTF-8', PI_OFFLINE='1',
               PI_CHAT_PEERS_DIR=home+'/peers')
    args = ['sh', root+'/scripts/start.sh', '--name', '@@reviewer', '--lang', 'en']
    if sys.argv[1] == 'off': args.append('--no-listen')
    project = home + '/' + 'workspace-' * 14
    os.mkdir(project)
    proc = subprocess.Popen(args, cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    def expect(text, timeout=10):
        end = time.monotonic()+timeout
        buf = b''
        while time.monotonic()<end:
            if not select.select([master],[],[],0.1)[0]: continue
            chunk = os.read(master,65536)
            if not chunk: break
            buf += chunk
            if text.encode() in buf and (text.startswith('\x1b') or b'\x1b[?2026l' in buf.split(text.encode(),1)[1]): return
        raise AssertionError((text,buf[-1000:].decode(errors="replace")))
    def send(b):
        os.write(master,b)
    def request(payload):
        s=socket.socket(socket.AF_UNIX)
        s.settimeout(4)
        s.connect(info['socketPath'])
        s.sendall(json.dumps(payload).encode()+b'\n')
        return s
    try:
        if sys.argv[1]!='off':
            expect('Keep on and ask each time',20)
            if sys.argv[1]=='preferences':
                send(b'\x1b[B')
                expect('Disable listener')
            send(b'\r')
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
            expect('Peer collaboration')
            send(b'\r')
            expect('Ask every time')
            send(b'\r')
            saved('confirm')
            expect('Saved')
            send(b'\x1bOQ')
            expect('Peer collaboration')
            send(b'\r')
            expect('Ask every time')
            send(b'\x1b[B')
            expect('Disable listener')
            send(b'\x1b[B')
            expect('Auto-accept')
            send(b'\r')
            expect('Trust local peers')
            send(b'\r')
            expect('Ask every time')
            saved('confirm')
            send(b'\x1b')
            expect('pi-chat pi')
        elif sys.argv[1]=='off':
            assert not files and not pref.exists()
            send(b'\x0b')
            expect('Search commands')
            send(b'\x1b')
            expect('pi-chat pi')
            resize(20,72)
            os.kill(proc.pid, signal.SIGWINCH)
            expect('Ctrl+P')
        else:
            assert len(files)==1
            info=json.loads(files[0].read_text())
            assert info['name']=='reviewer'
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
        if sys.argv[1]=='confirm':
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

for (const mode of ['off', 'confirm', 'preferences']) {
  test('real PTY launch and teardown · ' + mode, {timeout: 45000}, () => {
    const result = spawnSync('python3', ['-c', exercise, mode], {encoding: 'utf8', timeout: 40000});
    assert.equal(result.status, 0, result.error?.message || result.stderr);
  });
}
