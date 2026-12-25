"""Import this first. The whole run, with the Blood server and every stand-in, starts again in a sandbox
whose only network is this machine's loopback, with an empty environment and a made-up home folder. Only bun and the system's programs are on its PATH."""
import errno, os, shutil, socket, subprocess, sys, tempfile
def has_network(): return any(l.split(":")[0].strip() != "lo" for l in open("/proc/net/dev").read().splitlines()[2:])
if os.environ.get("NAKO_OFFLINE") != "1" and has_network():
    with tempfile.TemporaryDirectory(prefix="nako-offline-") as home:
        os.mkdir(home + "/bin"); os.symlink(os.path.realpath(shutil.which("bun")), home + "/bin/bun")
        env = {"PATH": home + "/bin:/usr/bin:/bin", "HOME": home, "TMPDIR": tempfile.gettempdir(), "LANG": "C.UTF-8", "NAKO_OFFLINE": "1"}
        code = subprocess.run(["bwrap", "--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", sys.executable, *sys.orig_argv[1:]], env=env, stdin=subprocess.DEVNULL).returncode
    sys.exit(code)
if has_network(): sys.exit("this needs a sandbox without a network")
# 192.0.2.1 is kept for documentation.
with socket.socket() as s:
    s.settimeout(3)
    if s.connect_ex(("192.0.2.1", 443)) != errno.ENETUNREACH: sys.exit("an outside address didn't fail in the sandbox")

def put_secrets(home, values):
    """Seed a made-up vault using the server under test."""
    env = {"PATH": os.environ["PATH"], "HOME": home, "NAKO_BUN_HOME": home}
    for name, value in values.items():
        subprocess.run([os.path.abspath(sys.argv[1]), "secret", "set", name], input=value, text=True, env=env, check=True, stdout=subprocess.DEVNULL)
