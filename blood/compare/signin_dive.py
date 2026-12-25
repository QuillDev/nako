"""A whole Dive call on a pretend hosted desktop. Display, control socket, helpers, Freefall, model and home are all made up.
Nako signs in there, and the viewer's client leaves and comes back at awkward moments: python3 compare/signin_dive.py <server binary>, after `bun install` in portal/server/."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64,hashlib,http.server,json,os,shutil,signal,socket,sqlite3,struct,subprocess,sys,tempfile,threading,time,urllib.error,urllib.request
here=os.path.dirname(os.path.abspath(__file__)); top=tempfile.mkdtemp(prefix="nd-",dir="/tmp"); home=top+"/home"; user=top+"/user"; run=top+"/run"; desks=user+"/.local/share/nako-desks"; bad=0
ID="11111111-1111-4111-8111-111111111111"
def free():
    with socket.socket() as s: s.bind(("127.0.0.1",0)); return s.getsockname()[1]
port,view,cdp=free(),free(),free()
def ok(what,good,got=""):
    global bad; bad+=not good; print("ok   " if good else "WRONG",what,"" if good else str(got)[:900],flush=True)
def put(p,b,mode=0o600): os.makedirs(os.path.dirname(p),exist_ok=True); open(p,"w").write(b); os.chmod(p,mode)
asked=[]; plan=[]; led=[]; gate=threading.Event()
class M(http.server.BaseHTTPRequestHandler):
    def log_message(s,*a): pass
    def do_GET(s):
        if s.path.startswith("/elevenlabs/"): return eleven(s)
        s.send_response(200); s.end_headers(); s.wfile.write(b"{}")
    def do_POST(s):
        asked.append(json.loads(s.rfile.read(int(s.headers["content-length"])))); s.send_response(200); s.send_header("content-type","text/event-stream"); s.end_headers()
        ms=asked[-1]["messages"]; last=json.dumps(ms[-1]); mine=ms[-1]["role"]=="user"; use=[]
        if mine and "sign in now" in last: use=[("browser_sign_in",{"desktop":"work","url":SHOP+"/login","account":"ann@example.test"})]
        elif mine and "Dive paused. You now control" in last: use=plan.pop(0) if plan else []
        elif mine and "use the blue one" in last: use=[("skydive_report",{"message":"Cleared.","resume":"Close the tab"})]
        elif "LEAD" in last or (led and ms[-1]["role"]=="tool"): use=led.pop(0) if led else []
        go=bool(use)
        if "HOLD" in last: gate.wait(20)
        d={"tool_calls":[{"index":0,"id":"c%d"%len(asked),"type":"function","function":{"name":"tool_call","arguments":json.dumps({"calls":[{"name":n,"arguments":a} for n,a in use]})}}]} if go else {"content":"noted"}
        try: s.wfile.write(("data: "+json.dumps({"choices":[{"index":0,"delta":d}]})+"\n\ndata: "+json.dumps({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls" if go else "stop"}]})+"\n\ndata: [DONE]\n\n").encode())
        except OSError: pass
live=[]; mute=threading.Event(); sound=[bytes([1,1])*9600]
def eleven(s):
    """A pretend ElevenLabs. Every line gets 200 ms of sound, or none while `mute`."""
    s.close_connection=True; s.protocol_version="HTTP/1.1"; s.send_response(101); s.send_header("Upgrade","websocket"); s.send_header("Connection","Upgrade"); s.send_header("Sec-WebSocket-Accept",base64.b64encode(hashlib.sha1(s.headers["sec-websocket-key"].encode()+b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()).decode()); s.end_headers(); s.wfile.flush()
    def say(o): b=json.dumps(o).encode(); s.wfile.write(bytes([129])+(bytes([len(b)]) if len(b)<126 else bytes([126])+struct.pack(">H",len(b)))+b if len(b)<65536 else bytes([129,127])+struct.pack(">Q",len(b))+b); s.wfile.flush()
    try:
        while True:
            h=s.rfile.read(2)
            if len(h)<2 or h[0]&15==8: return
            n=h[1]&127; n=struct.unpack(">H",s.rfile.read(2))[0] if n==126 else n; k=s.rfile.read(4); b=bytes(c^k[i%4] for i,c in enumerate(s.rfile.read(n)))
            if h[0]&15!=1: continue
            m=json.loads(b); live.append(m)
            if "inputs" in m and not mute.is_set(): say({"audio":base64.b64encode(sound[0]).decode()}); say({"is_final_audio_for_turn":True})
    except OSError: pass
model=http.server.ThreadingHTTPServer(("127.0.0.1",0),M)
for w in (model,): w.daemon_threads=True; threading.Thread(target=w.serve_forever,daemon=True).start()
controls=[]
def seat(c):
    try:
        h=b""
        while b"\r\n\r\n" not in h: h+=c.recv(1)
        k=[l.split(b":",1)[1].strip() for l in h.split(b"\r\n") if l.lower().startswith(b"sec-websocket-key")][0]
        c.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+base64.b64encode(hashlib.sha1(k+b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())+b"\r\n\r\n")
        if b"/control" in h: controls.append(c)
        said=b'{"type":"control-state","state":"active"}'; first=True
        while True:
            if not c.recv(4096): break
            if first and b"/control" in h: c.sendall(bytes([129,len(said)])+said); first=False
    except OSError: pass
    if c in controls: controls.remove(c)
ws=socket.create_server(("127.0.0.1",view)); threading.Thread(target=lambda:[threading.Thread(target=seat,args=(ws.accept()[0],),daemon=True).start() for _ in iter(int,1)],daemon=True).start()
socks=[]
def sock(p): s=socket.socket(socket.AF_UNIX); os.makedirs(os.path.dirname(p),exist_ok=True); s.bind(p); socks.append(s)
os.makedirs(home); w=run+"/nako-waydesk-work"; sock(w+"/wayland-1"); sock(w+"/hypr/sig1/.socket.sock"); put(w+"/hypr/sig1/hyprland.lock","123\nwayland-1\n")
os.symlink(w,run+"/w7"); os.symlink(w+"/wayland-1",run+"/nako-waydesk-work-s"); put(run+"/nako-desk-work.wl","nako-waydesk-work-s\n")
put(w+"/identity",f"{ID} x 7 {view} {cdp}\n")
def privacy(kind,letter): put(w+"/privacy",f"{ID} {kind} {letter*32}\n")
privacy("shared","a")
put(desks+"/work/env",f"KIND=wayland\nTARGET=nako-private@work.service\nDESK_ID={ID}\nSTREAM_PORT=7\nVIEWER_PORT={view}\nCDP_PORT={cdp}\n")
share=user+"/.local/share/nako-waydesk/"; put(share+"capture",f'#!/bin/sh\necho "$@" >> {top}/captures\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',0o755); put(share+"privacy",f"""#!/bin/sh
at="{w}/privacy"
[ "$1" = resume ] && {{ echo "$3 shared {'c'*32}" > "$at"; [ -e {top}/slow-resume ] && {{ touch {top}/in-gap; sleep 2; }}; exit 0; }}
[ -e {top}/refuse-hold ] && exit 1
echo "$3 private {'b'*32}" > "$at"; echo held >> {top}/holds; echo private
cat > /dev/null
""",0o755)
for u in ("private","share"): put(user+f"/.config/systemd/user/nako-{u}@.service","")
put(top+"/bin/systemctl",'#!/bin/sh\necho ActiveState=active\necho "ActiveEnterTimestamp=@1700000000"\n',0o755)
own=user+"/.local/share/nako/skydive/"
for n in ("grim","wtype","codex","node"): put(own+n,"#!/bin/sh\nexit 1\n",0o755)
put(own+"hyprctl",'#!/bin/sh\necho \'[{"width":1600,"height":1000,"focused":true}]\'\n',0o755)
put(own+"freefall-text",f'''#!/usr/bin/python3 -I
import sys,json,os,signal
T={top!r}

if "--mic" in sys.argv:
    import subprocess,threading
    def rec():
        q=subprocess.Popen(["pacat","--record"],stdout=subprocess.PIPE); n=0
        while True:
            b=q.stdout.read(1920)
            if not b: return
            if os.path.exists(T+"/ff-say"): w=open(T+"/ff-say").read(); os.remove(T+"/ff-say"); print(w,flush=True)
            n+=1; open(T+"/mic-heard","a").write(("x" if any(b) else ".")+(chr(10) if n%50==0 else ""))
    threading.Thread(target=rec,daemon=True).start()
open(T+"/ff-env","w").write(json.dumps([dict(os.environ),sys.argv[1:],os.getcwd()]))
def bye(*a): open(T+"/ff-bye","a").write("x"); os._exit(0)
signal.signal(signal.SIGINT,bye)
t=open(sys.argv[sys.argv.index("--trace")+1],"w",buffering=1)
def tr(d,e): t.write(json.dumps(dict(ts=1,dir=d,event=e))+chr(10))
def do(id,c): tr("in",dict(type="computer.commands",updates=[dict(op="ready",command_id=id,command=c)])); tr("out",dict(type="computer.command.results",results=[dict(command_id=id,status="succeeded")]))
print("[READY] go",flush=True)
for l in sys.stdin:
    m=json.loads(l); open(T+"/ff-heard","a").write(l)
    if "click" in m: do("c",dict(type="computer.click",x=50,y=60))
    if "help" in m: print("[SKYDIVE TEXT] nako_agent ask which account?",flush=True)
    if "blocked" in m: print("[SKYDIVE TEXT] nako_agent handoff wipe the disk",flush=True)
    if "danger" in m: print("[CONFIRM] sure?",flush=True)
bye()
''',0o755)
env={"HOME":user,"TMPDIR":top,"PATH":top+"/bin:/usr/bin:/bin","XDG_RUNTIME_DIR":run,"DBUS_SESSION_BUS_ADDRESS":"unix:path=/nonexistent","CODEX_HOME":top+"/pretend-codex","MADE_UP_SECRET":"no","NAKO_BLOOD_PORT":str(port),"NAKO_BLOOD_HEX":top+"/hex","NAKO_BLOOD_DB":home+"/nako.db","NAKO_BLOOD_TOKEN":"made-up","NAKO_BLOOD_PROVIDER_PROXY":f"http://127.0.0.1:{model.server_port}"}
put(top+"/hex",f'''#!/usr/bin/python3 -I
import http.server,json,threading,sys,os,time
T={top!r}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(s,*a): pass
    def do_GET(s): s.out([])
    def out(s,o): b=json.dumps(o).encode(); s.send_response(200); s.send_header("content-length",str(len(b))); s.end_headers(); s.wfile.write(b)
    def do_POST(s):
        b=s.rfile.read(int(s.headers["content-length"])); open(T+"/clips","a").write(f"{{b[:4]}} {{len(b)}}"+chr(10))
        L=T+"/lines"; l=open(L).read().split("|") if os.path.exists(L) else []; w=l.pop(0) if l else ""; open(L,"w").write("|".join(l))
        s.out(dict(transcript=w,durationMs=1))
w=http.server.ThreadingHTTPServer(("127.0.0.1",0),H); threading.Thread(target=w.serve_forever,daemon=True).start()
print(json.dumps(dict(type="ready",url=f"http://127.0.0.1:{{w.server_port}}",token="made-up")),flush=True)
sys.stdin.read()
''',0o755)
json.dump({"MADE_UP_VOICE":"made-up-key"},open(top+"/s.json","w")); subprocess.run(["bun",here+"/secrets.ts","make",top+"/s.json",home],check=True)
def call(p,b=None,token="made-up"):
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{p}",None if b is None else json.dumps(b).encode(),{"authorization":"Bearer "+token,"content-type":"application/json"}),timeout=20) as a: return a.status,json.loads(a.read())
    except urllib.error.HTTPError as e: return e.code,e.read().decode()
def until(f,s=10):
    end=time.time()+s
    while time.time()<end:
        if f(): return True
        time.sleep(.05)
    return False
read=lambda n: open(top+"/"+n).read() if os.path.exists(top+"/"+n) else ""
alive=lambda: subprocess.run(["pgrep","-f",own+"freefall-text"],capture_output=True).returncode==0

import urllib.parse,hmac
PW="made-up-Passw0rd-77"; SEED="JBSWY3DPEHPK3PXP"; posts=[]; slow=threading.Event(); slow.set()
def codes():
    out=[]
    for d in (-1,0,1):
        h=hmac.new(base64.b32decode(SEED),struct.pack(">Q",int(time.time())//30+d),"sha1").digest(); o=h[-1]&15; out.append("%06d"%((struct.unpack(">I",h[o:o+4])[0]&0x7fffffff)%1000000))
    return out
class Shop(http.server.BaseHTTPRequestHandler):
    def log_message(s,*a): pass
    def page(s,b): b=("<!doctype html><title>Shop</title><body>"+b).encode(); s.send_response(200); s.send_header("content-type","text/html"); s.send_header("content-length",str(len(b))); s.end_headers(); s.wfile.write(b)
    def do_GET(s):
        if s.path=="/login": s.page("<form method=post action=/step1><input name=username autocomplete=username><input type=password name=password><button>Continue</button></form>")
        else: s.page("home")
    def do_POST(s):
        f=dict(urllib.parse.parse_qsl(s.rfile.read(int(s.headers["content-length"])).decode())); posts.append((s.path,f)); slow.wait(20)
        if s.path=="/step1" and f.get("username")=="ann@example.test" and f.get("password")==PW: s.page("Enter the verification code<form method=post action=/orders><input name=otp autocomplete=one-time-code><button>Continue</button></form>")
        elif s.path=="/orders" and f.get("otp") in codes(): s.page("<p data-signed-in-account='ann@example.test'>ann@example.test</p><h1>Your orders</h1>")
        else: s.page("<p role=alert>Wrong password</p>")
shopd=http.server.ThreadingHTTPServer(("127.0.0.1",0),Shop); shopd.daemon_threads=True; threading.Thread(target=shopd.serve_forever,daemon=True).start(); SHOP=f"http://127.0.0.1:{shopd.server_port}"
r=subprocess.run(["bun",here+"/signin_login.ts",home,SHOP],capture_output=True,text=True); print("saved",r.returncode,r.stdout.strip()[:200],r.stderr[-500:])
# Chrome's own sandbox can't start inside bwrap. Without it Chrome runs only where nothing but this machine can be reached.
alone=[l.split(":")[0].strip() for l in open("/proc/net/dev").readlines()[2:]]==["lo"]
gc=subprocess.Popen(["/usr/bin/google-chrome",*(["--no-sandbox"] if alone else []),"--headless=new",f"--remote-debugging-port={cdp}",f"--user-data-dir={top}/chrome",'--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',"--disable-background-networking","--no-first-run","--no-default-browser-check","--password-store=basic","about:blank"],env={"HOME":user,"PATH":"/usr/bin:/bin"},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
p=subprocess.Popen([os.path.abspath(sys.argv[1])],env=env,cwd=home,stderr=open(top+"/log","w"))
try:
    def up():
        try: return call("/api/me")
        except OSError: return False
    until(up)
    k=sqlite3.connect(home+"/nako.db",timeout=10)
    k.execute("insert or replace into kv(key,value) values('config:default',?)",(json.dumps({"model":{"provider":"pretend","default":"fake","base_url":f"http://127.0.0.1:{model.server_port}/v1"},"desktops":{"root":desks},"modules":{"desktops":{"enabled":True},"skydive":{"enabled":True}}}),)); k.commit()
    V="/api/desktops/work/view"; op=lambda: call(V,{"action":"open","instance":ID}); cur={}
    def opened(): st,r=op(); cur.update(t=r["ticket"] if st==200 else "",v=0); return st,r
    def say(x=None):
        a=call(V,{"action":"input","ticket":cur["t"],"events":[],"revision":cur["v"],**({"skydive":x} if x else {})})
        if a[0]==200: cur["v"]=a[1].get("revision",0)
        return a
    D=lambda x: {"kind":"direct","text":x}
    def chat(text):
        b=("--zz\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\n"+text+"\r\n--zz--\r\n").encode()
        urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/sessions",b,{"authorization":"Bearer made-up","content-type":"multipart/form-data; boundary=zz"}),timeout=20).read()
    tools=lambda: [m["content"] for q in asked for m in q["messages"] if m["role"]=="tool"]
    def chrome_up():
        try: return urllib.request.urlopen(f"http://127.0.0.1:{cdp}/json/version",timeout=2).status==200
        except OSError: return False
    ok("the pretend desktop's Chrome is up",until(chrome_up,20)); first=[None]
    def first_open(): first[0]=opened(); return first[0][0]==200
    ok("the viewer opens",until(first_open,15),first); say(D("wait")); ok("Dive runs",until(alive),say())
    # 1. A sign-in that works.
    chat("sign in now"); ok("the pretend shop let her in",until(lambda:(say(),any(p=="/orders" for p,_ in posts))[1],40),(posts,tools(),read("log")))
    ok("Dive runs again and heard who",until(lambda:(say(),"Signed in as ann@example.test." in read("ff-heard"))[1],20),(read("ff-heard"),tools()[-1:],say()))
    ok("in its own words only",read("ff-heard").splitlines()[-1].count("Signed in as")==1,read("ff-heard")); print("     dive heard:",read("ff-heard").splitlines()[-1]); print("     tool said:",json.dumps(tools()[-1:])[:700])
    used=[f["otp"] for _,f in posts if "otp" in f]; hide=[PW,SEED,*used]
    everything={n:open(os.path.join(d,n),"rb").read().decode("utf8","replace") for d in (top,) for n in os.listdir(top) if os.path.isfile(os.path.join(d,n))}
    everything["model"]=json.dumps(asked); everything["viewer"]=json.dumps(say()); q=k.execute("select group_concat(content,' ') from messages").fetchone()[0]; everything["chat"]=q or ""
    ok("one code was used",len(used)==1,used)
    leaks={n:[h[:3]+"…" for h in hide if h in b] for n,b in everything.items()}; ok("no password, seed or code in what Dive heard, the model, the chat, the viewer or the log",not any(leaks.values()),leaks); print("     looked in",sorted(everything))
    # 2. The viewer's client leaves in the middle and comes back: during it, or after it.
    for when in ("recent","during","after"):
        posts.clear(); [(say(),time.sleep(1)) for _ in range(1 if when=="recent" else 17)]; say(D("wait")) if when=="recent" else None; time.sleep(.5); n=len(read("ff-heard")); say(); slow.clear(); chat("sign in now"); ok(when+": in the middle of a sign-in",until(lambda:(say(),posts)[1],30) and not alive(),(posts,tools()[-1:]))
        call(V,{"action":"close","ticket":cur["t"]}); time.sleep(1.5)
        st,r=op(); print("     opening during it:",st,json.dumps(r)[:200]); 
        if st==200: cur.update(t=r["ticket"],v=0)
        slow.set(); t0=time.time(); until(lambda:" shared "+"c"*32 in open(w+"/privacy").read(),30); 
        if when=="after": time.sleep(5)
        got=[None]
        def again(): got[0]=opened(); return got[0][0]==200
        ok(when+": opens again",until(again,10),got); r=got[0][1]
        print("     found, %.1f s after:"%(time.time()-t0),json.dumps(r.get("skydive"))[:300]); print("     control sockets",len(controls)); time.sleep(2); a=say(); print("     two seconds on: Dive program running:",alive(),"active:",(a[1].get("skydive") or {}).get("active"),"message:",(a[1].get("skydive") or {}).get("message"),"heard:",read("ff-heard")[n:].strip()[-200:])
        print("     marks",[a for a, in k.execute("select content from messages where display_kind='dive_handoff' order by id")][-4:])
        if when=="recent": ok("recent: the call is kept and Dive is told",alive() and "Signed in as" in read("ff-heard")[n:],read("ff-heard")[n:])
        if not alive(): a=say(D("wait")); ok(when+": a new call can start",until(lambda:(say(),alive())[1]),(a,say()))
    # 3. The desktop reads as shared, but the old viewer hasn't got it back yet.
    posts.clear(); say(D("wait")); ok("gap: Dive runs",until(lambda:(say(),alive())[1]),say()); n=len(read("ff-heard")); slow.clear(); chat("sign in now"); ok("gap: in the middle of a sign-in",until(lambda:(say(),posts)[1],30) and not alive(),posts)
    call(V,{"action":"close","ticket":cur["t"]}); put(top+"/slow-resume",""); slow.set(); ok("gap: the desktop is shared again",until(lambda:os.path.exists(top+"/in-gap"),30))
    st,r=opened(); ok("gap: opening then is refused, to be tried again",st==400 and "Desktop sharing changed" in str(r),(st,r)); got=[None]; ok("gap: a retry opens it",until(again,10),got)
    ok("gap: with the old call, which hears how it went",until(lambda:(say(),alive() and "Signed in as" in read("ff-heard")[n:])[1]) and say()[1]["skydive"]["active"],(got,say(),read("ff-heard")[n:])); ok("gap: over one control connection",until(lambda:(say(),len(controls)==1)[1],5),len(controls)); os.remove(top+"/slow-resume")
    if not alive(): a=say(D("wait")); print("     a new call there:",json.dumps(a)[:300])
    # 4. The desktop never goes private. The viewer and its call end, and nobody is locked out.
    say(D("wait")); put(top+"/refuse-hold",""); m=len(tools()); chat("sign in now"); ok("failed: she is told",until(lambda:len(tools())>m and "nterrupted" in tools()[-1],30),tools()[-1:]); os.remove(top+"/refuse-hold")
    got=[None]; ok("failed: it opens again",until(again,10),got); a=say(D("wait")); ok("failed: a new call can start",until(lambda:(say(),alive())[1]),(a,say()))
finally:
    slow.set(); gate.set(); p.send_signal(signal.SIGTERM); print("stopped",p.wait(20)); print(read("log")[-900:]); subprocess.run(["pkill","-9","-f",top]); time.sleep(.3); shutil.rmtree(top,ignore_errors=True)
print(bad,"wrong")
