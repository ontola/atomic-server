from pathlib import Path
import importlib.util,json,sys,subprocess,os,signal,time,selectors
ROOT=Path(__file__).resolve().parent
REPO=ROOT.parents[1]
BASE=Path('/Users/michieldejong/Documents/Codex/2026-10-26/sync-benchmark-atomic/outputs/optimized-profile-2026-10-29/run.py')
spec=importlib.util.spec_from_file_location('prior',BASE);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
RESULTS=ROOT/'results';RESULTS.mkdir(exist_ok=True);m.ROOT=RESULTS
def status(state,**kw):
 (RESULTS/'STATUS.json').write_text(json.dumps(dict(state=state,engine='Atomic candidate25 signed-batch experiment',base='f570405eb2ff14570ca26d4e91e82e5dafd338b5',utc=m.h.utc(),**kw),indent=2)+'\n')
m.status=status
ENV=dict(os.environ,CARGO_HOME=str(m.h.CACHE/'cargo-home'),CARGO_TARGET_DIR=str(REPO/'target'),CARGO_BUILD_BUILD_DIR=str(REPO/'target/build'),ATOMICSERVER_SKIP_JS_BUILD='true')
phase=sys.argv[1];cmd=sys.argv[2:]
assert cmd, 'Usage: run.py PHASE COMMAND ...'
log=RESULTS/(phase+'.log')
assert not log.exists(), 'Unique phase required; preserve earlier result'
token=m.acquire(phase)
p=None
try:
 m.h.disk_guard();m.h.snapshot(RESULTS/f'host-{phase}-before.json')
 (RESULTS/(phase+'-invocation.json')).write_text(json.dumps({'command':cmd,'cwd':str(REPO),'startUtc':m.h.utc(),'base':'f570405eb2ff14570ca26d4e91e82e5dafd338b5','CARGO_TARGET_DIR':ENV['CARGO_TARGET_DIR'],'CARGO_BUILD_BUILD_DIR':ENV['CARGO_BUILD_BUILD_DIR']},indent=2)+'\n')
 m.status('running',phase=phase)
 with log.open('w') as f:
  p=subprocess.Popen(cmd,cwd=REPO,env=ENV,stdout=f,stderr=subprocess.STDOUT,start_new_session=True)
  start=time.monotonic()
  while p.poll() is None:
   m.h.disk_guard()
   if time.monotonic()-start>2400:raise TimeoutError('Phase exceeded40minutes')
   try:p.wait(timeout=2)
   except subprocess.TimeoutExpired:pass
 if p.returncode:raise RuntimeError(f'Command failed {p.returncode}; see {log}')
 m.status('phase-complete',phase=phase)
 print(json.dumps({'phase':phase,'status':'complete','seconds':time.monotonic()-start,'log':str(log)}),flush=True)
except BaseException:
 if p:m.stop(p)
 m.status('failed',phase=phase)
 raise
finally:
 try:m.h.snapshot(RESULTS/f'host-{phase}-after.json')
 finally:m.release(token,phase)
