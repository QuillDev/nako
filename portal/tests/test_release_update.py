from portal.release_update import ReleaseUpdate


class FakeChannel:
    """The release channel and the update job: a check reads `newest`, the job installs it."""

    def __init__(self, root, installed, newest):
        self.root = root
        self.newest = newest
        self.started = 0
        self.job_succeeds = True
        self.install(installed)

    def install(self, version):
        release = self.root / "releases" / version
        release.mkdir(parents=True, exist_ok=True)
        (release / "VERSION").write_text(version + "\n")
        current = self.root / "current"
        if current.is_symlink():
            current.unlink()
        current.symlink_to(release)

    def run(self, argv):
        if "--check" in argv:
            return 0, self.newest + "\n"
        if argv[-1] == "nako-update.service" and argv[2] == "start":
            self.started += 1
            if self.job_succeeds:
                self.install(self.newest)
            return 0, ""
        if argv[-1] == "nako-update.service" and argv[2] == "is-active":
            return 3, "inactive\n"
        raise AssertionError(argv)


async def test_update_runs_only_for_a_newer_release_and_says_when_it_failed(tmp_path):
    channel = FakeChannel(tmp_path, "0.4.0-nightly.1", "0.4.0-nightly.1")
    now = [0.0]
    update = ReleaseUpdate(tmp_path, run=channel.run, platform="linux", clock=lambda: now[0])

    assert (await update.view())["available"] is False
    try:
        await update.start()
    except ValueError:
        pass
    assert channel.started == 0

    channel.newest = "0.4.0-nightly.2"
    now[0] += 60
    assert (await update.view())["latest"] == "0.4.0-nightly.2"
    assert (await update.start())["updating"] is True
    assert (await update.start())["updating"] is True
    assert channel.started == 1
    now[0] += 60
    done = await update.view()
    assert done == {"installed": "0.4.0-nightly.2", "latest": "0.4.0-nightly.2", "available": False, "updating": False, "error": None, "changes": None}

    channel.newest = "0.4.0-nightly.3"
    channel.job_succeeds = False
    now[0] += 60
    await update.view()
    await update.start()
    now[0] += 60
    failed = await update.view()
    assert failed["installed"] == "0.4.0-nightly.2"
    assert failed["available"] is True
    assert "0.4.0-nightly.3" in failed["error"]


async def test_release_routes_need_sign_in(world, tmp_path):
    channel = FakeChannel(tmp_path, "0.4.0", "0.4.1")
    world.portal.release_update = ReleaseUpdate(tmp_path, run=channel.run, platform="linux")
    assert (await world.http.get(world.url("/api/release"))).status == 401
    assert (await world.post("/api/release/update")).status == 401
    assert channel.started == 0
    await world.sign_up()
    assert (await (await world.http.get(world.url("/api/release"))).json())["available"] is True
    assert (await (await world.post("/api/release/update")).json())["updating"] is True
    assert channel.started == 1


async def test_a_waiting_update_lists_the_commits_it_brings(tmp_path):
    channel = FakeChannel(tmp_path, "0.4.0-nightly.1.aaaaaaa", "0.4.0-nightly.2.bbbbbbb")
    scripts = tmp_path / "current" / "scripts"
    scripts.mkdir()
    (scripts / "install.sh").write_text("repo=https://github.com/example/nako/releases\n")
    asked = []

    def fetch(url):
        asked.append(url)
        return {"commits": [{"commit": {"message": "Fix the composer\n\nbody"}}, {"commit": {"message": "Merge branch x"}}, {"commit": {"message": "Add patch notes"}}]}

    update = ReleaseUpdate(tmp_path, run=channel.run, fetch=fetch, platform="linux")
    assert (await update.view())["changes"] == ["Add patch notes", "Fix the composer"]
    await update.view(fresh=True)
    assert asked == ["https://api.github.com/repos/example/nako/compare/aaaaaaa...bbbbbbb"]
