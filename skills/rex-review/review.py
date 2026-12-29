"""Rex Pi Chat local review. Run only on trusted source and dependencies."""
import argparse, datetime, difflib, fcntl, hashlib, json, os, re, shutil, signal, subprocess as sp, tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument('--repo', type=Path, default=here.parent.parent)
parser.add_argument('--base', default='HEAD')
parser.add_argument('--resume', action='store_true')
args = parser.parse_args()
repo = args.repo.resolve()
def git(*params):
    return sp.check_output(['git', *params], cwd=repo)
def digest(data):
    return hashlib.sha256(data).hexdigest()
def snapshot():
    files = {}
    for name in git('ls-files','-z','--cached','--others','--exclude-standard').decode().split('\0'):
        if not name:
            continue
        p = repo/name
        if p.is_symlink() or (p.exists() and not p.is_file()):
            raise SystemExit('请先核对特殊文件 '+name)
        if p.exists():
            files[name] = [digest(p.read_bytes()),p.stat().st_mode]
    return files

base = git('rev-parse','--verify','--end-of-options',args.base+'^{commit}').decode().strip()
head = git('rev-parse','HEAD').decode().strip()
files = snapshot()
if base == head and not git('diff','--name-only','HEAD') and not git('ls-files','--others','--exclude-standard'):
    raise SystemExit('没有待审改动。复审提交请指定 --base <基线>')
deps = repo/'node_modules'
assert json.loads((repo/'package.json').read_text())['name']=='rex-pi-chat' and deps.is_dir()
def identity():
    return dict(repo=str(repo),base=base,head=git('rev-parse','HEAD').decode().strip(),
                tree=digest(json.dumps(snapshot(),sort_keys=True).encode()),
                node=sp.check_output(['node','-v']).decode().strip(),
                npm=sp.check_output(['npm','-v']).decode().strip(),
                dependencies=digest((deps/'.package-lock.json').read_bytes()),
                runner=digest(Path(__file__).read_bytes()))
key = identity()
out = here/'runs'/digest(json.dumps(key).encode())[:20]
out.mkdir(parents=True,exist_ok=True)
lock = (out/'lock').open('w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
print(out,flush=True)
record = out/'state.json'
state = json.loads(record.read_text()) if args.resume and record.exists() else dict(key=key,passed={})
if state['key'] != key:
    raise SystemExit('输入变化，请重新验收')
def mark(status,detail):
    state.update(status=status,detail=detail,time=datetime.datetime.now().astimezone().isoformat())
    tmp = out/'state.tmp'
    tmp.write_text(json.dumps(state,ensure_ascii=False,indent=2))
    tmp.replace(record)
    with (out/'events.jsonl').open('a') as log:
        print(json.dumps([state['time'],status,detail],ensure_ascii=False),file=log)
    print(status,detail,flush=True)
def stop(reason):
    mark('blocked',reason)
    raise SystemExit(1)
mark('running','核对输入')
(out/'scope.txt').write_bytes(git('diff','--stat',base)+git('ls-files','--others','--exclude-standard'))
with tempfile.TemporaryDirectory(prefix='rex-review-') as folder:
    work = Path(folder)
    for name,(sha,mode) in files.items():
        p = work/name
        p.parent.mkdir(parents=True,exist_ok=True)
        shutil.copy2(repo/name,p)
        if digest(p.read_bytes()) != sha:
            stop('复制时源文件变化')
    if identity()!=key:
        stop('输入已变化')
    shutil.copytree(deps,work/'node_modules',symlinks=True)
    env = dict(os.environ,HOME=str(work/'.home'),CI='1',NO_COLOR='1',PI_CHAT_LANG='zh-CN')
    Path(env['HOME']).mkdir()
    def run(stage,cmd,seconds=240,cache=False):
        log = out/(stage+'.log')
        if cache and log.exists() and state['passed'].get(stage)==digest(log.read_bytes()):
            mark('reuse',stage)
            return True
        state['passed'].pop(stage,None)
        mark('running',stage)
        with log.open('wb') as f:
            proc=sp.Popen(cmd,cwd=work,stdout=f,stderr=sp.STDOUT,env=env,start_new_session=True)
            try:
                rc=proc.wait(timeout=seconds)
            except BaseException as e:
                os.killpg(proc.pid,signal.SIGKILL)
                proc.wait()
                stop(stage+' 中断或超时 '+type(e).__name__)
        mark('exit',stage+' '+str(rc))
        if rc==0:
            state['passed'][stage]=digest(log.read_bytes())
        return rc==0
    changed = git('diff','--name-only','-z',base).decode().split('\0')+git('ls-files','--others','--exclude-standard','-z').decode().split('\0')
    targets = sorted({n for n in changed if n in files and re.fullmatch(r'(src/.*\.tsx?|tests/.*\.mjs)',n)})
    if targets:
        fmt=['node_modules/.bin/biome','format']
        if not run('format',fmt+targets):
            msg=(out/'format.log').read_text()
            if 'Formatter would have printed' not in msg:
                stop('格式工具异常，查看 format.log')
            mark('repair','仅在副本格式化变更文件一次')
            if not run('fix',fmt+['--write']+targets) or not run('recheck',fmt+targets):
                stop('格式修复未通过，停止循环')
            patch=''.join(''.join(difflib.unified_diff((repo/n).read_text().splitlines(True),(work/n).read_text().splitlines(True),'a/'+n,'b/'+n)) for n in targets)
            (out/'format.patch').write_text(patch)
            if not patch:
                stop('未产生预期差异')
    if not run('check',['npm','run','check'],cache=True):
        msg=(out/'check.log').read_text(errors='replace')
        failures=[s[:200] for s in msg.splitlines() if re.search(r'^(not ok|✖)|error TS\d+|ENOENT|EACCES',s)]
        stop('项目检查失败，先定位 check.log '+str(failures[:4]))
    summary=(out/'check.log').read_text(errors='replace')
    if not re.search(r'(?:#|ℹ) pass [1-9]',summary) or not re.search(r'(?:#|ℹ) fail 0\b',summary):
        stop('未识别测试统计，请人工核对')
    if 'sendPlanPrompt' in (work/'src/plan-review.ts').read_text():
        if not run('build',['npm','run','build']):
            stop('独立检查编译失败')
        probe="""import assert from 'node:assert/strict';
import {sendPlanPrompt} from './dist/plan-review.js';
const pending = {};
const error = new Error('transport interrupted');
const fail = {prompt: async () => {throw error}};
await assert.rejects(sendPlanPrompt(fail,pending,'first'),error);
assert.equal(pending.current,undefined);
console.log('PASS thrown send clears pending');
const p=Promise.withResolvers();
const old=sendPlanPrompt({prompt:()=>p.promise},pending,'old');
assert.equal(await sendPlanPrompt({prompt:async()=>true},pending,'new'),true);
const active=pending.current;
assert.ok(active);
p.reject(error);
await assert.rejects(old,error);
assert.equal(pending.current,active);
console.log('PASS late exception leaves new review intact');
"""
        (out/'probe.txt').write_text(probe)
        if not run('probe',['node','--input-type=module','-e',probe]):
            stop('异常路径失败，查看 probe.log')
    if identity()!=key:
        stop('验收期间输入变化，旧结论失效')
    mark('candidate_only' if (out/'format.patch').exists() else 'checks_passed','等待代码审查结论，不自动提交')
