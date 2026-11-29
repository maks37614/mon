#!/usr/bin/env python3
"""Stage a verified paper-only update of the existing standalone h00k-auto container."""
import argparse, datetime, fcntl, http.client, json, os, pathlib, socket, subprocess, time, urllib.parse

NAME="h00k-auto"
def run(*args,**kw): return subprocess.check_output(args,text=True,**kw).strip()
def inspect(name): return json.loads(run("docker","inspect",name))[0]
def fail(msg): raise RuntimeError(msg)
class Docker(http.client.HTTPConnection):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(30)
        self.sock.connect("/var/run/docker.sock")
def api(method,path,body=None):
    conn=Docker("localhost",timeout=30)
    try:
        conn.request(method,path,None if body is None else json.dumps(body),{"Content-Type":"application/json"})
        r=conn.getresponse()
        data=r.read()
        if not 200<=r.status<300: fail("Docker API "+str(r.status)+" at "+path)
        return json.loads(data) if data else None
    finally: conn.close()

def paper_guard():
    # Read-only SQLite: never print keys, credentials, positions or settings JSON.
    return json.loads(run("docker","exec",NAME,"node","-e",r"""
const {DatabaseSync}=require('node:sqlite');
const path=require('node:path');
const db=new DatabaseSync(path.join(process.env.DATA_DIR||'/data','mon.sqlite'),{readOnly:true});
function get(k){const r=db.prepare('SELECT value FROM kv WHERE key=?').get(k);return r?JSON.parse(r.value):{};}
const s=get('settings');
if((s.mode||'paper')!=='paper'||s.autoEntries===true)throw Error('Select paper mode and pause automatic entries first');
if(s.hookRegularFormations===false)throw Error('Enable regular h00k formations before updating');
for(const m of ['paper','live']){
 const b=get('book:'+m);
 if(b.positions?.length||b.pending?.length)throw Error('Open positions or pending orders: update refused');
}
console.log(JSON.stringify({exchange:s.exchange||'binance',timeframes:s.timeframes||['1m'],minVolume:s.hookMinVolumeUsd||0}));
"""))
def main():
    p=argparse.ArgumentParser()
    p.add_argument("--image",required=True)
    p.add_argument("--token-file",required=True)
    p.add_argument("--apply",action="store_true")
    a=p.parse_args()
    if os.geteuid()!=0: fail("Run as root")
    lock=open("/run/lock/h00k-auto-confirmed-update.lock","w")
    fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    token=pathlib.Path(a.token_file).read_text().strip()
    if len(token)<32 or any(c.isspace() for c in token): fail("Invalid service token")
    old=inspect(NAME)
    config=old["Config"].copy()
    host=old["HostConfig"].copy()
    env=dict(x.split("=",1) for x in config["Env"])
    if env.get("APP_ORIGIN")!="https://krystian.h00k.top": fail("Unexpected bot origin")
    if env.get("ENABLE_LIVE_TRADING","false")!="false": fail("Disable live trading in the existing deployment first")
    if config.get("Labels",{}).get("com.docker.compose.project"): fail("Compose-managed container: use its compose configuration instead")
    if not old["State"]["Running"]: fail("Existing bot must be running")
    if host.get("AutoRemove"): fail("AutoRemove is not supported")
    if env.get("DATA_DIR","/data")!="/data": fail("Unexpected data directory")
    mount=[m for m in old["Mounts"] if m["Destination"]=="/data" and m["Type"] in ("bind","volume") and m["RW"]]
    if len(mount)!=1 or not pathlib.Path(mount[0]["Source"]).is_dir(): fail("Expected existing persistent /data mount")
    bindings=host.get("PortBindings") or {}
    if bindings.get("3010/tcp")!=[{"HostIp":"127.0.0.1","HostPort":"3011"}]: fail("Unexpected port binding")
    networks=old["NetworkSettings"]["Networks"]
    if len(networks)!=1 or host.get("NetworkMode") not in ("default","bridge",*networks): fail("Unsupported network topology")
    if any(v.get("IPAMConfig") or v.get("Links") for v in networks.values()): fail("Static addresses or links require manual update")
    scope=paper_guard()
    if scope["exchange"] not in ("binance","bybit") or not scope["timeframes"] or any(tf not in ("1m","5m","15m","1h","4h","1d") for tf in scope["timeframes"]): fail("Unsupported current bot scope")
    run("docker","image","inspect",a.image)
    # Confirm the new producer from inside the candidate image; secret passed via stdin.
    code="""let t='';process.stdin.on('data',c=>t+=c);process.stdin.on('end',async()=>{try{
const {token,scope}=JSON.parse(t);
for(const timeframe of scope.timeframes){
const q=new URLSearchParams({exchange:scope.exchange,marketType:'futures',timeframe,minVolume:String(scope.minVolume),cacheOnly:'1'});
const r=await fetch('https://h00k.top/api/formations/confirmed-entries?'+q,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(45000),redirect:'error'});
const b=await r.json();if(!r.ok||b.success!==true||b.version!==1||b.journalEnabled!==true||b.cacheOnly!==true||!Array.isArray(b.data)||b.scope?.exchange!==scope.exchange||b.scope?.timeframe!==timeframe||b.scope?.minVolumeUsd!==scope.minVolume||b.scope?.marketType!=='futures'||!b.rotationCoverage)throw Error('Feed not ready for requested scope');
}
console.log('Confirmed feed ready');
}catch(e){console.error('Confirmed feed preflight failed');process.exitCode=1}})"""
    run("docker","run","--rm","-i","--entrypoint","node",a.image,"-e",code,input=json.dumps({"token":token,"scope":scope}))
    print("Preflight OK: existing paper bot, persistent mount, candidate image and confirmed feed.")
    if not a.apply:
        print("Dry run only; add --apply to replace the container.")
        return
    stamp=datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    backup=pathlib.Path("/root/h00k-auto-updates")/stamp
    backup.mkdir(mode=0o700,parents=True,exist_ok=False)
    (backup/"inspect.json").write_text(json.dumps(old))
    os.chmod(backup/"inspect.json",0o600)
    oldname=NAME+"-preupdate-"+stamp
    # Retain exact image reference, env, mounts, restart policy and resource limits.
    config["Image"]=a.image
    config["Hostname"]=""
    config["Env"]=[k+"="+v for k,v in {**env,"HOOK_CONFIRMED_FEED":"1","HOOK_CONFIRMED_JOURNAL":"1","HOOK_CONFIRMED_WS":"0","HOOK_CONFIRMED_REST_ONLY":"1","HOOK_CONFIRMED_TOKEN":token,"ENABLE_LIVE_TRADING":"false"}.items()]
    # Preserve anonymous volume identity explicitly; never create a fresh /data.
    represented={m.get("Target") for m in (host.get("Mounts") or [])}
    for bind in host.get("Binds") or []:
        parts=bind.split(":")
        if len(parts)>=2: represented.add(parts[1])
    if host.get("VolumesFrom"): fail("Inherited volumes require manual update")
    for m in old["Mounts"]:
        if m["Type"]=="volume" and m["Destination"] not in represented:
            host.setdefault("Binds",[])
            if host["Binds"] is None: host["Binds"]=[]
            host["Binds"].append(m["Name"]+":"+m["Destination"]+(":rw" if m["RW"] else ":ro"))
    endpoint={k:{"Aliases":[v for v in (n.get("Aliases") or []) if v not in (old["Id"],old["Id"][:12])]} for k,n in networks.items() if k!="bridge"}
    stopped=renamed=created=False
    try:
        if paper_guard()!=scope: fail("Bot source settings changed since preflight")
        run("docker","stop",NAME);stopped=True
        run("tar","-C",mount[0]["Source"],"-czpf",str(backup/"data.tar.gz"),".")
        os.chmod(backup/"data.tar.gz",0o600)
        run("docker","rename",NAME,oldname);renamed=True
        config["HostConfig"]=host
        if endpoint: config["NetworkingConfig"]={"EndpointsConfig":endpoint}
        result=api("POST","/containers/create?name="+urllib.parse.quote(NAME),config)
        created=True
        run("docker","start",NAME)
        for i in range(60):
            try:
                body=json.loads(run("curl","-fsS","--max-time","2","http://127.0.0.1:3011/healthz",stderr=subprocess.DEVNULL))
                if body.get("ok") is True and body.get("app")=="mon" and inspect(NAME)["State"].get("Health",{}).get("Status")=="healthy":
                    print("Updated paper bot. Old container:",oldname,"Backup:",backup)
                    return
            except Exception: pass
            time.sleep(2)
        fail("New container did not become healthy")
    except BaseException:
        if created: subprocess.run(["docker","rm","-f",NAME],check=False)
        if renamed: run("docker","rename",oldname,NAME)
        if stopped: run("docker","start",NAME)
        raise

if __name__=="__main__":
    os.umask(0o077)
    main()
