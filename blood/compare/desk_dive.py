"""A whole Dive call on a pretend hosted desktop. Display, control socket, helpers, Freefall, model and home are all made up.
python3 compare/desk_dive.py <server binary>"""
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
        if mine and "sign in now" in last: use=[("browser_sign_in",{"desktop":"work"})]
        elif mine and "Dive paused. You now control" in last: use=plan.pop(0) if plan else []
        elif mine and "use the blue one" in last: use=[("skydive_report",{"message":"Cleared.","resume":"Close the tab"})]
        elif "LEAD" in last or (led and ms[-1]["role"]=="tool"): use=led.pop(0) if led else []
        go=bool(use)
        turn=ms[max(i for i,m in enumerate(ms) if m["role"]=="user"):]
        if "HOLD" in last or (not mine and "HOLD on" in json.dumps(turn)): gate.wait(20)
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
model=http.server.ThreadingHTTPServer(("127.0.0.1",0),M); chrome=http.server.ThreadingHTTPServer(("127.0.0.1",cdp),M)
for w in (model,chrome): w.daemon_threads=True; threading.Thread(target=w.serve_forever,daemon=True).start()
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
[ "$1" = resume ] && {{ echo "$3 shared {'c'*32}" > "$at"; exit 0; }}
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
p=subprocess.Popen([os.path.abspath(sys.argv[1])],env=env,cwd=home,stderr=open(top+"/log","w"))
try:
    def up():
        try: return call("/api/me")
        except OSError: return False
    until(up)
    k=sqlite3.connect(home+"/nako.db",timeout=10)
    def modules(on): k.execute("insert or replace into kv(key,value) values('config:default',?)",(json.dumps({"model":{"provider":"pretend","default":"fake","base_url":f"http://127.0.0.1:{model.server_port}/v1"},"desktops":{"root":desks},"modules":{"desktops":{"enabled":True},"skydive":{"enabled":on,"settings":{"voice_key":"MADE_UP_VOICE","voice_id":"abc","voice_delivery":"calm"}}}}),)); k.commit()
    V="/api/desktops/work/view"; op=lambda: call(V,{"action":"open","instance":ID})
    modules(False); st,r=op(); ok("opens",st==200,(st,r)); t=r["ticket"]; ok("nothing about Dive while it is off","skydive" not in r,r)
    say=lambda x=None,**m: call(V,{"action":"input","ticket":t,"events":[],**({"skydive":x} if x else {}),**m})
    D=lambda x: {"kind":"direct","text":x}
    say(D("click")); time.sleep(.3); ok("off means off",not alive())
    modules(True); ok("a wrong token is refused",call(V,{"action":"input","ticket":t,"events":[],"skydive":D("click")},"nope")[0] in (401,403) and not alive())
    st,r=say(D("click it")); ok("starts",st==200 and r["skydive"]["active"],(st,r))
    ok("Dive hears the owner",until(lambda:"click it" in read("ff-heard")),read("log"))
    ok("the click shows as done with its pointer",until(lambda:(say()[1].get("skydive") or {}).get("cursor",{}).get("x")==50.0) and any(a["label"]=="Click" for a in say()[1]["skydive"]["activity"]),say())
    ok("in the monitor's shape",[say()[1]["skydive"]["cursor"][x] for x in ("width","height")]==[1152,720],say())
    e,a,cwd=json.loads(read("ff-env")); ok("it only knows its own display and folder",e["XDG_RUNTIME_DIR"]==run+"/w7" or e["XDG_RUNTIME_DIR"]==w,e)
    ok("and nothing else of the server's",set(e)<={"XDG_RUNTIME_DIR","WAYLAND_DISPLAY","HYPRLAND_INSTANCE_SIGNATURE","HOME","PATH","CODEX_HOME","LC_CTYPE"} and e["WAYLAND_DISPLAY"]=="wayland-1" and e["HOME"]==e["PATH"]==cwd and cwd.startswith(top+"/skydive-"),(e,cwd))
    ok("through the seat's own helper",f"work {ID} {'a'*32} -- /usr/bin/env -i" in read("captures"),read("captures"))
    ok("Nako heard it too",until(lambda:any("click it" in json.dumps(q["messages"]) for q in asked)))
    n=len(asked); say(D("help")); ok("Dive's question gets a limited turn",until(lambda:any("which account?" in json.dumps(q["messages"][-1:]) for q in asked[n:])),[q["messages"][-1] for q in asked[n:]])
    lim=[q for q in asked[n:] if "which account?" in json.dumps(q["messages"][-1:])]; ok("with four tools",bool(lim) and sorted(x["function"]["name"] for x in lim[-1]["tools"])==["search_context","skill_view","skills_list","skydive_control"],lim and [x["function"]["name"] for x in lim[-1]["tools"]])
    call(V,{"action":"close","ticket":t}); time.sleep(.5); ok("closing the viewer leaves Dive working",alive() and len(controls)==1,controls)
    ok("the old ticket is dead",say()[0]!=200)
    st,r=op(); t=r["ticket"]; ok("opening again finds the same call",r["skydive"]["active"] and len(controls)==1,(r,len(controls)))
    say({"kind":"stop"}); ok("stop ends it, asked first",until(lambda:not alive()) and read("ff-bye")!="",read("ff-bye"))
    ok("its folder is gone",until(lambda:not os.path.exists(cwd))); ok("the viewer stays open",say()[0]==200)
    say(D("danger")); ok("a confirmation ends the call and says so",until(lambda:"needs confirmation" in say()[1]["skydive"]["message"]) and until(lambda:not alive()),say())
    say(D("wait")); ok("runs again",until(alive)); call(V,{"action":"close","ticket":t}); ok("an idle call ends some time after its viewer closed",until(lambda:not alive(),40) and until(lambda:not controls),controls)
    st,r=op(); t=r["ticket"]; say(D("wait")); until(alive); modules(False); ok("turning Dive off ends it",until(lambda:not alive()),say()); modules(True)
    say(D("wait")); ok("runs before a sign-in",until(alive)); n=read("ff-bye")
    b=("--zz\r\nContent-Disposition: form-data; name=\"text\"\r\n\r\nsign in now\r\n--zz--\r\n").encode()
    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/sessions",b,{"authorization":"Bearer made-up","content-type":"multipart/form-data; boundary=zz"}),timeout=20).read()
    ok("this server's own sign-in takes the desktop private",until(lambda:"held" in read("holds"),20),(read("holds"),[q["messages"][-1] for q in asked[-3:]],read("log")))
    ok("that stops Dive",until(lambda:not alive()),say())
    ok("the desktop is shared again",until(lambda:" shared "+"c"*32 in open(w+"/privacy").read(),30),open(w+"/privacy").read())
    got={}
    def back():
        got["r"]=call(V,{"action":"input","ticket":t,"events":[],"revision":got.get("v",0)}); m=got["r"][1]; got["v"]=m.get("revision",0) if isinstance(m,dict) else 0
        return got["r"][0]==200 and got["v"]==2 and "signingIn" not in m
    ok("the viewer gets it back",until(back),got); m=got["r"][1]["skydive"]; ok("and the call is still on",m["active"],m); ok("Dive starts again by itself",until(lambda:back() and alive()),got); ok("told how it went, and nothing else to do",until(lambda:"Do not retry sign-in" in read("ff-heard")),read("ff-heard")[-300:])
    ok("the chat shows it",until(lambda:back() and [a for a, in k.execute("select content from messages where display_kind='dive_handoff' order by id")]==["Dive → Nako","Nako → Dive"]),list(k.execute("select content from messages where display_kind='dive_handoff'"))); k.execute("delete from messages where display_kind='dive_handoff'"); k.commit()
    x=call(V,{"action":"input","ticket":t,"events":[],"revision":0,"skydive":D("click")}); time.sleep(.5); ok("a goal typed before the pause isn't passed on","\"click\"" not in read("ff-heard").splitlines()[-1],x)
    privacy("private","d"); ok("a desktop another server took private ends it",until(lambda:not alive()),say()); ok("and nothing starts there",(say(D("click")),time.sleep(.5),not alive())[2])
    # Nako takes over.
    privacy("shared","e"); call(V,{"action":"close","ticket":t}); until(lambda:not controls)
    put(desks+"/work/env",open(desks+"/work/env").read()+"OWNER_SESSION=someone-else\n")
    st,r=op(); t=r["ticket"]; rev=[0]
    def tell(x=None):
        a=call(V,{"action":"input","ticket":t,"events":[],"revision":rev[0],**({"skydive":x} if x else {})})
        if a[0]==200: rev[0]=a[1].get("revision",0)
        return a[1].get("skydive") or {} if isinstance(a[1],dict) else {"error":a}
    S=tell; hers=lambda: [q for q in asked if "Dive paused. You now control" in json.dumps(q["messages"][-1:])]
    results=lambda: [m["content"] for q in asked[-3:] for m in q["messages"] if m["role"]=="tool"]
    plan[:]=[[("browser_sign_in",{"desktop":"work"}),("skydive_report",{"message":"Which one?","need_input":True})]]
    heard=len(read("ff-heard")); held=len(read("holds")); tell(D("blocked now")); ok("Nako takes over",until(lambda:S().get("takeover")),(S(),read("log")))
    ok("Dive's program is gone",until(lambda:not alive())); ok("she waits for the owner",until(lambda:S().get("waitingInput"),40),(S(),results()))
    h=hers(); names=[x["function"]["name"] for x in h[-1]["tools"]] if h else []; ok("with the owner's tools",bool(h) and "terminal" in names,names)
    ok("Dive's extra words never reach her",bool(h) and "wipe the disk" not in json.dumps(h[-1]["messages"])); ok("told how to drive","taken over the owner" in json.dumps(h[-1]))
    ok("her sign-in took the desktop private",len(read("holds"))>held,results()); ok("without ending the call",S().get("active") and S().get("takeover"),S())
    until(lambda:" shared " in open(w+"/privacy").read() and controls); tell(); tell(D("use the blue one"))
    ok("Dive gets it back",until(alive) and until(lambda:not S().get("takeover")),(S(),results())); ok("and hears only what is left",until(lambda:"Close the tab" in read("ff-heard")[heard:]) and "blue" not in read("ff-heard"),read("ff-heard")[heard:])
    marks=lambda:[a for a, in k.execute("select content from messages where display_kind='dive_handoff' and active=0 order by id")]
    ok("the chat shows who had it",until(lambda:S() and marks()==["Dive → Nako","Nako → Dive"]),marks())
    plan[:]=[[("skydive_report",{"message":"HOLD on","progress":True})]]
    tell(D("blocked again")); ok("takes over again",until(lambda:S().get("takeover") and "HOLD" in S()["message"]),S()); tell({"kind":"cancel_task"}); ok("cancelled, and Dive goes on",until(lambda:not S().get("takeover") and "Handoff cancelled" in read("ff-heard")) and until(alive),S())
    gate.set(); time.sleep(.5); plan[:]=[]; tell(D("blocked thrice")); ok("a plain ending gives it back too",until(lambda:"Nako finished." in read("ff-heard")) and until(alive),(S(),read("log")))
    gate.clear(); plan[:]=[[("skydive_report",{"message":"HOLD on","progress":True})]]; tell(D("blocked at last")); until(lambda:S().get("takeover") and "HOLD" in S()["message"]); tell({"kind":"stop"}); ok("stop ends it all",until(lambda:not S().get("active")) and until(lambda:not alive()),S()); gate.set()
    # Nako leads.
    n=len(asked); heard=len(read("ff-heard")); led[:]=[[("skydive_control",{"instruction":"Open the chart"})],[("skydive_control",{"delegate":True,"mode":"private","task":"Move the windows"}),("browser_sign_in",{"desktop":"work"}),("skydive_report",{"message":"Windows moved."})]]
    x=tell({"kind":"nako","text":"LEAD tidy up"}); ok("a call Nako leads starts",x.get("active") and x.get("nako"),(x,read("log")))
    ok("Dive hears her, not the owner",until(lambda:"Open the chart" in read("ff-heard")[heard:]) and "LEAD" not in read("ff-heard")[heard:],read("ff-heard")[heard:])
    held=len(read("holds")); ok("she takes the desktop and gives it back",until(lambda:S() and "Windows moved. Do not retry" in read("ff-heard")[heard:],40) and until(alive),(S(),results(),read("log")))
    ms=asked[-1]["messages"]; at=max(i for i,m in enumerate(ms) if m["role"]=="user" and "LEAD tidy up" in json.dumps(m)); new=ms[at:]; out=json.dumps([m for m in new if m["role"]=="tool"]); print("     her tool results:",out[:1500])
    ok("in the same turn","took over" in out and "Dive paused. You now control" not in json.dumps(new) and len(asked)-n==3,(len(asked)-n,json.dumps(new)))
    ok("she could sign in there","Wait for the desktop handoff" not in out and "belongs to another" not in out,out)
    call_id=S(); led[:]=[]; m=len(asked); tell(D("hello")); ok("typing to Dive needs a new call","switching" in S().get("message",""),S())
    tell({"kind":"stop"}); ok("stop ends her call",until(lambda:not S().get("active")) and until(lambda:not alive()),S())
    # Spoken calls.
    q=sqlite3.connect(home+"/portal.db",timeout=10); q.execute("insert or replace into meta(key,value) values('dictation',?)",(json.dumps({"enabled":True,"model":"m","language":"en"}),)); q.commit()
    put(top+"/mic-heard",""); put(top+"/lines","LOUD what is on screen?|stop"); del live[:]; gate.set()
    chunk=lambda v: base64.b64encode(bytes([v,v])*3000).decode()
    played=[]
    def A(pcm=None,**m):
        x=tell({"kind":"audio",**({"pcm":pcm} if pcm is not None else {}),**m}); played.append(base64.b64decode(x.get("audio") or "")); return x
    x=tell({"kind":"call"}); ok("a spoken call starts",x.get("active") and x.get("nako") is False,(x,read("log")))
    ok("it answers with sound once Dive listens",until(lambda:"audio" in A("")),(A(""),read("log")))
    def speak(loud=5,still=16):
        for v in [12]*loud+[0]*still: A(chunk(v)); time.sleep(.055)
    n=len(asked); speak(); ok("the program hears the microphone",until(lambda:A("") and "x" in read("mic-heard")),read("mic-heard")[-200:])
    ok("Nako gets the spoken words with the owner's tools",until(lambda:A("") and any("LOUD what is on screen?" in json.dumps(z["messages"][-1:]) and any(f["function"]["name"]=="terminal" for f in z["tools"]) for z in asked[n:])),([z["messages"][-1] for z in asked[n:]],S(),read("clips"),read("log")))
    ok("Dive isn't sent them twice","LOUD" not in read("ff-heard"),read("ff-heard")[-300:])
    ok("the clip is a recording","RIFF" in read("clips"),read("clips"))
    sent=lambda: [m["inputs"][0]["text"] for m in live if "inputs" in m]
    ok("her answer goes to the pretend voice",until(lambda:A("") and any("noted" in z for z in sent())),(live,S())); ok("with the owner's way of talking","[calm]" in "".join(sent()),sent()); ok("under the key from the vault",live and live[0].get("xi_api_key")=="made-up-key")
    ok("and comes back as sound",until(lambda:A("") and len(b"".join(played))>=19200) and set(b"".join(played))=={1},(len(b"".join(played)),set(b"".join(played)))); ok("the key never shows","made-up-key" not in read("log"))
    mute.set(); tell({"kind":"audio","pcm":"","text":"what about now?"}); ok("without an answer from it the built-in voice speaks",until(lambda:len(A("").get("audio",""))>1000,20),(sent(),A(""),read("log"))); mute.clear()
    ok("bad sound is refused",not A("abc").get("active"),S()); ok("which ends the call",until(lambda:not alive()),S())
    put(top+"/lines","GUIDED tidy up"); n=len(asked); heard=len(read("ff-heard")); x=tell({"kind":"guided_call"}); ok("a guided call starts",x.get("active") and x.get("nako"),x); speak()
    ok("Nako leads with what was said",until(lambda:A("") and any("GUIDED tidy up" in json.dumps(z["messages"][-1:]) and "The owner is speaking" in json.dumps(z["messages"]) for z in asked[n:])),([z["messages"][-1] for z in asked[n:]],S(),read("clips"),read("log")))
    ok("Dive hears none of it","GUIDED" not in read("ff-heard")[heard:]); tell({"kind":"stop"}); ok("stop ends it",until(lambda:not alive()),S()); ok("nothing is left behind",until(lambda:not [f for f in os.listdir(top) if f.startswith("skydive-")]),os.listdir(top))
    # A takeover in the middle of a spoken call.
    put(top+"/lines","TAKE sign me in|use the blue one"); n=len(asked); heard=len(read("ff-heard")); held=len(read("holds")); before=len(marks())
    plan[:]=[[("browser_sign_in",{"desktop":"work"}),("skydive_report",{"message":"Which one?","need_input":True})]]
    tell({"kind":"call"}); until(lambda:"audio" in A("")); speak(); ok("spoken words reach Nako",until(lambda:A("") and any("TAKE sign me in" in json.dumps(z["messages"][-1:]) for z in asked[n:]) and "noted" in S().get("message","")),(S(),read("clips")))
    put(top+"/ff-say","[SKYDIVE TEXT] nako_agent handoff wipe the disk"); ok("Dive hands over on a spoken call",until(lambda:A("").get("takeover")),(S(),read("log"))); ok("its program is gone",until(lambda:A("") and not alive()))
    ok("she signs in there and asks",until(lambda:A("").get("waitingInput"),40) and len(read("holds"))>held,(S(),results())); h=[z for z in hers() if z in asked[n:]]
    ok("she has the owner's tools and none of Dive's words",len(h)==1 and any(f["function"]["name"]=="terminal" for f in h[0]["tools"]) and "wipe the disk" not in json.dumps(h[0]["messages"]),len(h))
    until(lambda:A("") and " shared " in open(w+"/privacy").read() and controls); time.sleep(.3); A(""); mics=len(read("mic-heard")); speak()
    ok("she hears the spoken answer",until(lambda:A("") and any("use the blue one" in json.dumps(z["messages"][-1:]) for z in asked[n:])),(S(),read("clips"),read("lines")))
    ok("Dive goes on, told only what is left",until(lambda:A("") and alive() and "Close the tab" in read("ff-heard")[heard:]) and "blue" not in read("ff-heard")[heard:] and not S().get("takeover"),(S(),read("ff-heard")[heard:]))
    ok("and hears the microphone again",until(lambda:A(chunk(12)) and "x" in read("mic-heard")[mics:]),read("mic-heard")[mics:]); ok("the chat shows both handoffs",until(lambda:A("") and marks()[before:]==["Dive → Nako","Nako → Dive"]),marks()[before:])
    tell({"kind":"stop"}); until(lambda:not alive())
    # The owner talks over Nako. Her voice and theirs are buzzes at different pitches.
    def buzz(high,low,every,n): return b"".join(struct.pack("<h",high if i%every<every//8 else low) for i in range(n))
    for talks in (False,True):
        put(top+"/lines",""); sound[0]=buzz(6000,-857,400,48000*4); n=len(sent()); tell({"kind":"call"}); until(lambda:"audio" in A("")); tell({"kind":"audio","pcm":"","text":"what is new?"}); del played[:]
        until(lambda:A("") and len(b"".join(played))>9600); del played[:]
        for i in range(12): A(base64.b64encode(buzz(12000,-1714,320,2880) if talks else bytes(5760)).decode()); time.sleep(.055)
        del played[:]
        for i in range(8): A(base64.b64encode(bytes(5760)).decode()); time.sleep(.055)
        got=len(b"".join(played)); ok("she stops when the owner talks over her" if talks else "she keeps talking while the owner is quiet",got==0 if talks else got>20000,(got,len(sent())-n,S())); tell({"kind":"stop"}); until(lambda:not alive())
finally:
    gate.set(); p.send_signal(signal.SIGTERM); print("stopped",p.wait(20)); print(read("log")[-900:]); subprocess.run(["pkill","-9","-f",own]); shutil.rmtree(top)
print(bad,"wrong")
