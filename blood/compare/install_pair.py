"""Runs the installer against two slots with a pretend systemctl that starts the real programs: python3 install_pair.py <server binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import hashlib, json, shutil, signal, socket, subprocess, tarfile, tempfile, time, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-install-"); bad = 0
root = top + "/.local/share/nako/blood"; home = top + "/home"; conf = top + "/.config/nako"; web, local, door = 8797, 8798, 8796
for d in (root + "/releases", root + "/slots", home, conf, top + "/bin", top + "/run", top + "/out"): os.makedirs(d)
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else str(got)[-1800:], flush=True)
base = {"PATH": f"{top}/bin:/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(web), "NAKO_BLOOD_LOCAL_PORT": str(local), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_FRONT_PORT": str(door), "NAKO_DRAIN_TIMEOUT_S": "5", "NAKO_BLOOD_MODEL_URL": "http://127.0.0.1:1/v1", "NAKO_BLOOD_MODEL": "fake"}
open(conf + "/server.env", "w").write("".join(f'{k}="{v}"\n' for k, v in base.items() if k.startswith("NAKO")))
# Starts and stops a slot's program as systemd would, and notes every call.
open(top + "/bin/systemctl", "w").write(f'''#!{sys.executable} -I
import json, os, signal, subprocess, sys, time
a = [x for x in sys.argv[1:] if x not in ("--user", "-q")]; top = {top!r}; open(top + "/calls", "a").write(" ".join(a) + "\\n")
def pid(u):
    try: p = int(open(f"{{top}}/run/{{u}}").read()); s = open(f"/proc/{{p}}/stat").read().rsplit(")", 1)[1].split()[0]; return p if s != "Z" else 0
    except (OSError, ValueError): return 0
if a[0] == "is-active": sys.exit(0 if pid(a[1]) else 3)
if a[0] == "start" and "@" in a[1] and not pid(a[1]):
    slot = a[1].split("@")[1][0]; env = {{**json.load(open(top + "/base.json")), **dict(l.strip().split("=", 1) for l in open(f"{root}/slots/{{slot}}.env"))}}
    p = subprocess.Popen([f"{root}/slots/{{slot}}/nako"], env=env, cwd=top, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=open(f"{{top}}/log-{{slot}}", "a"), start_new_session=True); open(f"{{top}}/run/{{a[1]}}", "w").write(str(p.pid))
if a[0] == "stop" and pid(a[1]): os.kill(pid(a[1]), signal.SIGTERM); time.sleep(1)
'''); os.chmod(top + "/bin/systemctl", 0o755); json.dump(base, open(top + "/base.json", "w"))
def release(version, program=None):
    app = f"{top}/app-{version}"; os.makedirs(app + "/scripts"); 
    if program: open(app + "/nako", "w").write(program); os.chmod(app + "/nako", 0o755)
    else: shutil.copy(sys.argv[1], app + "/nako")
    open(app + "/VERSION", "w").write(version + "\n"); shutil.copytree(here + "/../release/systemd", app + "/scripts/systemd"); return app
def publish(version, program=None):
    app = release(version, program); name = f"nako-blood-{version}.tar.gz"
    with tarfile.open(f"{top}/out/{name}", "w:gz") as t: t.add(app, ".")
    open(top + "/out/SHA256SUMS", "w").write(f"{hashlib.sha256(open(f'{top}/out/{name}', 'rb').read()).hexdigest()}  {name}\n"); open(top + "/out/VERSION", "w").write(version + "\n")
def install(): return subprocess.run(["bash", here + "/../release/install.sh"], env={"PATH": base["PATH"], "HOME": top, "NAKO_RELEASE_URL": f"http://127.0.0.1:{files}"}, capture_output=True, text=True, timeout=200)
def ctl(*a): return subprocess.run([top + "/bin/systemctl", *a]).returncode
def on(s): return ctl("is-active", f"nako-server@{s}.service") == 0
def health():
    try: return urllib.request.urlopen(f"http://127.0.0.1:{web}/api/health", timeout=5).status == 200
    except OSError: return False
def until(f, secs=30):
    end = time.time() + secs
    while time.time() < end:
        if f(): return True
        time.sleep(0.1)
    return False
def current(): return os.path.basename(os.path.realpath(root + "/current"))
def logs(): return "".join(open(f"{top}/log-{s}").read()[-600:] for s in "ab" if os.path.exists(f"{top}/log-{s}"))
with socket.socket() as s: s.bind(("127.0.0.1", 0)); files = s.getsockname()[1]
# The installer adds ?t=..., which Python's own file server drops.
web_files = subprocess.Popen([sys.executable, "-m", "http.server", str(files), "--bind", "127.0.0.1", "--directory", top + "/out"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); front = None
try:
    os.rename(release("1.0"), root + "/releases/1.0"); os.symlink(root + "/releases/1.0", root + "/current"); os.symlink(root + "/releases/1.0", root + "/slots/a")
    ports = subprocess.run(["bash", "-c", "source <(grep '^slot_ports()' \"$1\"); slot_ports a", "_", here + "/../release/install.sh"], capture_output=True, text=True).stdout.split()
    open(root + "/slots/a.env", "w").write(f"NAKO_SHARED_HOME=1\nNAKO_BLOOD_SERVE_PORT={ports[0]}\nNAKO_BLOOD_SERVE_LOCAL_PORT={ports[1]}\n")
    front = subprocess.Popen([sys.argv[1], "front"], env={**base, "NAKO_BLOOD_FRONT_PORTAL_PORT": str(web), "NAKO_BLOOD_FRONT_LOCAL_PORT": str(local)}, cwd=top, stderr=open(top + "/front", "w"))
    ctl("start", "nako-server@a.service"); check("the first slot serves through the proxy", until(health), logs())
    publish("2.0"); r = install(); check("an update moves to the other slot", r.returncode == 0 and on("b") and current() == "2.0" and health(), [r, logs()])
    check("the old server stops by itself", until(lambda: not on("a")), logs())
    token = open(home + "/local-token").read().strip(); a = urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{local}/health", headers={"Authorization": "Bearer " + token}), timeout=5).status
    check("the private API follows", a == 200, a)
    calls = open(top + "/calls").read(); check("the next boot starts the new slot, and nothing was restarted", "enable nako-server@b.service" in calls and "disable nako-server@a.service" in calls and "restart" not in calls and "stop" not in calls, calls)
    r = install(); check("nothing happens when it is up to date", r.returncode == 0 and "already on 2.0" in r.stdout, r)
    publish("3.0", "#!/bin/sh\nexit 1\n"); r = install(); check("a release that can't start leaves the running one alone", r.returncode == 1 and on("b") and not on("a") and current() == "2.0" and health(), [r, logs()])
    publish("4.0"); r = install(); check("the next good release still installs", r.returncode == 0 and on("a") and current() == "4.0" and until(lambda: not on("b")) and health(), [r, logs()])
    # Started by hand, the other slot takes over, and the old server still lingers when the next update comes.
    wanted = open(root + "/slots/b.env").read().split("SERVE_PORT=")[1].split()[0]; ctl("start", "nako-server@b.service")
    until(lambda: open(home + "/servers/serving").read().split()[0] == wanted); both = on("a") and on("b")
    publish("5.0"); r = install(); check("an update beside two running servers ends the one that no longer serves", both and "stop nako-server@a.service" in open(top + "/calls").read() and r.returncode == 0 and current() == "5.0" and health(), [both, r, logs()])
finally:
    for f in os.listdir(top + "/run"):
        try: os.kill(int(open(f"{top}/run/{f}").read()), signal.SIGKILL)
        except (OSError, ValueError): pass
    for p in (front, web_files):
        if p: p.kill(); p.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
