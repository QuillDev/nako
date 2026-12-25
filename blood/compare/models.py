"""Compares model choice on made-up logins: python3 models.py <compare binary>. No provider is called and no real login is read."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, json, os, shutil, subprocess, sys, tempfile, time
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-models-")
enc = lambda v: json.dumps(v, separators=(",", ":")); sha = lambda v: hashlib.sha256(enc(v).encode()).hexdigest()
def jwt(**c): return "x." + base64.urlsafe_b64encode(json.dumps(c).encode()).decode().rstrip("=") + ".y"
token = jwt(exp=int(time.time()) + 86400, **{"https://api.openai.com/auth": {"chatgpt_account_id": "acct-made-up"}})
slug, kid, url = "custom-" + "a" * 20, "3f0e7c1a-5b1d-4c55-9f3e-0d6a1b2c3d4e", "http://127.0.0.1:9/v1"
custom = [{"slug": slug, "label": "Mine", "base_url": url, "key_id": kid, "models": ["typed-in", "gpt-5.5"], "icon": ""}, {"slug": "custom-" + "b" * 20, "label": "Open", "base_url": "http://127.0.0.1:8", "models": [], "icon": ""}]
HOMES = {
  "all": {".env": "# keys\nexport ANTHROPIC_API_KEY=\"fake-anthropic\"\nOPENAI_API_KEY='fake-openai'\nOPENROUTER_API_KEY=fake=router\nFIREWORKS_API_KEY= fake-fire \nGOOGLE_API_KEY=fake-google\nGEMINI_API_KEY=\n", "auth.json": json.dumps({"providers": {"openai-codex": {"tokens": {"access_token": token, "refresh_token": "r"}}}})},
  "pool": {"auth.json": json.dumps({"credential_pool": {"openai-codex": [{"access_token": " "}, {"access_token": token}]}})}, "router": {".env": "OPENROUTER_API_KEY=fake-router\r\n"}, "none": {},
}
def cat(provider, identity, *rows): return {f"model_catalog:{provider}:{sha([None, identity])}": enc({"expires": 9e15, "models": [{"id": i, "name": i, "contextWindow": w, "efforts": e, "speeds": s} for i, w, e, s in rows]})}
preset = {"id": "p1", "name": "Deep", "icon": "", "instructions": "Think hard.", "pick": {"provider": "codex", "model": "gpt-6.2-sol", "effort": "high", "speed": "ultrafast"}}
plain = {"id": "p2", "name": "Plain", "icon": "", "pick": {"provider": "anthropic", "model": "claude-opus-5-6", "effort": "", "speed": ""}}
saved = {"portal:model_presets": enc([preset, plain])}
main = {"model": {"provider": "anthropic", "default": "claude-opus-5-6", "reasoning_effort": "medium"}, "fallback_model": {"provider": "google", "model": "gemini-2.5-pro"}}
fast = {"model": {"provider": "openai-codex", "default": "gpt-6.2-astra", "service_tier": "priority"}}
def case(home="all", config=main, **k): return {"home": home, "config": config, **k}
def on(provider, model): return {"provider": provider, "model": model}
CASES = [
  case(), case(config={}), case("pool", {}), case("router", {}), case("none", {}), case("none"), case("router"), case(config=fast), case("pool", fast), case(config={"model": {"default": "gpt-5.5", "provider": "auto"}}),
  case(config={"model": {"default": "gpt-5.5"}, "fallback_model": {"provider": "openrouter", "model": "x/y"}}),
  *[case(session=on(p, m)) for p, m in [("openai", "gpt-5.4"), ("codex", "gpt-6.3-astra"), ("openrouter", "deep/seek"), ("nexus", "auto"), ("google", "gemini-3-pro-preview"), ("anthropic", "claude-opus-5-5[1m]"), ("anthropic", "claude-sonnet-4-5"), ("nobody", "m"), ("anthropic", "claude-opus-5-6")]],
  case(session={"model": "gpt-5.4"}), case(session={"provider": "openai"}), case(config={}, session={"model": "claude-x"}),
  case(config={"model": {"provider": "openai", "default": "m1", "base_url": "http://127.0.0.1:7/v1/", "api_key": "in-config"}}), case(config={"model": {"provider": "my-box", "default": "llama", "base_url": "http://127.0.0.1:7/v1", "api_key": "in-config"}}),
  case(config={"model": {"provider": "my-box", "default": "llama", "base_url": "http://127.0.0.1:7/v1"}}), case(config={"model": {"provider": "my-box", "default": "llama"}}),
  case(config={**main, "custom_providers": custom}, session=on(slug, "typed-in"), changes=[on("custom-" + "b" * 20, "any"), {"provider": slug}, on("custom-" + "c" * 20, "gone")]),
  case(kv={**cat("openai-codex", "acct-made-up", ("gpt-new", 123456, ["low", "max"], ["normal", "fast"])), **cat("anthropic", "fake-anthropic", ("claude-opus-5-6", 777, [], []))}, changes=[{"provider": "openai-codex"}, {"speed": "fast", "effort": "max"}, {"speed": "ultrafast"}, on("anthropic", "claude-opus-5-6")]),
  case(said=True, kv=saved, changes=[{"presetId": "p1"}, {"effort": "low"}, {"presetId": "p2"}, {"presetId": "gone"}, {"reset": True}, on("openai", "gpt-5.5"), on("google", "gemini-2.5-flash"), on("anthropic", "claude-opus-5-6")]),
  case(kv={**saved, "profile_preset:default": "p2"}), case(kv={**saved, "profile_preset:default": "p2"}, session=on("openai", "gpt-5.4")), case(kv={**saved, "session_preset:$ID": "p1"}, session=on("openai-codex", "gpt-6.2-sol")), case(kv={**saved, "session_preset:$ID": "p1"}, session=on("openai", "gpt-6.2-sol")),
  case(kv={"session_effort:$ID": "high", "session_speed:$ID": "normal"}, config=fast), case("none", {}, changes=[{"effort": "low"}, on("openai", "gpt-5.5")]), case(config=fast, said=True, changes=[{"model": "gpt-6.3-astra"}, {"reset": True}]),
]
def run(argv):
    # Without the real agy, which counts as a login wherever it is installed.
    p = subprocess.run([*argv, top + "/c.json", top], capture_output=True, text=True, timeout=90, env={"PATH": "/usr/bin:/bin", "HOME": top + "/user"})
    if p.returncode: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-2500:]}")
    return [json.loads(l) for l in p.stdout.splitlines()]
try:
    os.makedirs(top + "/user"); json.dump(CASES, open(top + "/c.json", "w")); json.dump({f"PROVIDER_{sha([slug, url, kid])[:32]}": "fake-custom"}, open(top + "/s.json", "w"))
    for h, files in HOMES.items():
        os.makedirs(f"{top}/{h}"); subprocess.run(["bun", here + "/secrets.ts", "make", top + "/s.json", f"{top}/{h}"], check=True)
        for n, t in files.items(): open(f"{top}/{h}/{n}", "w", newline="").write(t)
    ts, blood = run([shutil.which("bun"), here + "/models.ts"]), run([sys.argv[1], "models"])
finally: shutil.rmtree(top, ignore_errors=True)
bad = 0
for i, (x, y) in enumerate(zip(ts, blood, strict=True)):
    for j, (a, b) in enumerate(zip(x, y, strict=True)):
        if a != b: bad += 1; print(i, j, json.dumps({k: v for k, v in CASES[i].items() if k != "kv"})[:260], "\n   ts   ", json.dumps(a)[:1100], "\n   blood", json.dumps(b)[:1100])
print(len(ts), "cases,", bad, "different"); sys.exit(bool(bad))
