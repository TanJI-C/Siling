"""Build and open the local research workspace alongside the standard DSH profile."""
import argparse
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

PLUGIN = Path(__file__).resolve().parent
CHECKOUT = PLUGIN.parents[1]


def _has_exact_dir_entry(parent: Path, name: str) -> bool:
    try:
        return name in os.listdir(parent) and (parent / name).is_dir()
    except OSError:
        return False


def _read_remote_relay_trusted_hosts(runtime: Path) -> list[str]:
    """Read configured frp relay / custom domain hosts so DSH trusts public browser Host headers."""
    cfg_path = runtime / "remote-relay" / "config.json"
    if not cfg_path.is_file():
        return []
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(data, dict):
        return []
    hosts: list[str] = []
    for key in ("serverAddr", "customDomain"):
        raw = str(data.get(key) or "").strip()
        raw = re.sub(r"^https?://", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"/.*$", "", raw)
        raw = re.sub(r":\d+$", "", raw).strip()
        if raw and re.fullmatch(r"[a-zA-Z0-9._:\-\[\]]{1,253}", raw) and raw not in hosts:
            hosts.append(raw)
    return hosts


def _git_main_checkout(checkout: Path) -> Path:
    try:
        common = subprocess.check_output(
            ["git", "-C", str(checkout), "rev-parse", "--path-format=absolute", "--git-common-dir"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        return Path(common).parent
    except (OSError, subprocess.SubprocessError):
        return checkout


def is_linked_worktree(checkout: Path) -> bool:
    git_entry = checkout / ".git"
    if git_entry.is_file():
        try:
            return git_entry.read_text(encoding="utf-8", errors="ignore").lstrip().startswith("gitdir:")
        except OSError:
            return False
    return False


def find_backend_pythonpath(checkout: Path, fallback_root: Path | None = None) -> Path:
    candidates = [checkout / "services/library-api", checkout / "code"]
    if fallback_root and fallback_root != checkout:
        candidates.extend([fallback_root / "services/library-api", fallback_root / "code"])
    for cand in candidates:
        if (cand / "backend").is_dir():
            return cand
    return checkout / "services/library-api" if (checkout / "services/library-api").is_dir() else checkout / "code"


def find_desktop_dir(checkout: Path, fallback_root: Path | None = None) -> Path:
    candidates = [checkout / "apps/desktop-macos", checkout / "code/mac-clipper"]
    if fallback_root and fallback_root != checkout:
        candidates.extend([fallback_root / "apps/desktop-macos", fallback_root / "code/mac-clipper"])
    for cand in candidates:
        if (cand / "Sources").is_dir() or (cand / "build_app.sh").is_file():
            return cand
    return candidates[0]


def find_dsh_dir(checkout: Path, fallback_root: Path | None = None) -> Path:
    main_checkout = _git_main_checkout(checkout)
    roots = [checkout]
    if main_checkout not in roots:
        roots.append(main_checkout)
    if fallback_root and fallback_root not in roots:
        roots.append(fallback_root)
    for base in roots:
        for rel in ("vendor/deepseek-harness", "code/deepseek-harness"):
            cand = base / rel
            if (cand / "apps/cli").is_dir():
                return cand
    return checkout / "vendor/deepseek-harness"


def siling_home_root(checkout: Path = CHECKOUT) -> Path:
    for key in ("SILING_HOME", "SILING_LIBRARY_ROOT"):
        raw = os.environ.get(key, "").strip()
        if raw:
            return Path(raw).expanduser().resolve()
    main_checkout = _git_main_checkout(checkout)
    for base in (checkout, main_checkout):
        data_container = base / "Data"
        if _has_exact_dir_entry(base, "Data") and (
            (data_container / "data").is_dir()
            or (data_container / "papers").is_dir()
            or (data_container / "具身学习日志").is_dir()
            or (data_container / "普通笔记").is_dir()
        ):
            return data_container.resolve()
        if (base / "papers").is_dir() or (base / "data/runtime/siling.db").is_file():
            return base.resolve()
    return (main_checkout / "Data").resolve()


def library_root():
    return siling_home_root(CHECKOUT)



def healthy(url):
    try:
        # A DSH login URL redirects after setting its owner cookie.
        client = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar())
        )
        with client.open(url, timeout=2) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def start(argv, cwd, env, log):
    # Preserve the previous run's stderr/stdout before truncating so crash diagnostics survive restarts.
    try:
        if log.is_file() and log.stat().st_size > 0:
            os.replace(log, log.with_name(f"{log.name}.prev"))
    except OSError:
        pass
    with os.fdopen(os.open(log, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "wb") as stream:
        return subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)


def wait_for(probe, process, label, log):
    for _ in range(150):
        if process.poll() is not None:
            raise SystemExit(f"{label} exited ({process.returncode}). Log: {log}")
        result = probe()
        if result:
            return result
        time.sleep(.4)
    raise SystemExit(f"{label} startup timed out. Log: {log}")


def entry(log, port):
    if not log.exists():
        return None
    matches = re.findall(rf"^dsh web: (http://127\.0\.0\.1:{port}/\S*)", log.read_text(errors="replace"), re.M)
    if matches and healthy(matches[-1]):
        return matches[-1]
    return None


def compute_clipper_source_fingerprint(clipper_dir):
    if not clipper_dir or not clipper_dir.is_dir():
        return ""
    rel_files = []
    build_script = clipper_dir / "build_app.sh"
    if build_script.is_file():
        rel_files.append("build_app.sh")
    sources_dir = clipper_dir / "Sources"
    if sources_dir.is_dir():
        for path in sources_dir.rglob("*.swift"):
            if path.is_file():
                rel_files.append(path.relative_to(clipper_dir).as_posix())
    resources_dir = clipper_dir / "Resources"
    if resources_dir.is_dir():
        for path in resources_dir.rglob("*"):
            if path.is_file() and path.suffix.lower() in {".json", ".webp", ".png"}:
                rel_files.append(path.relative_to(clipper_dir).as_posix())
    if not rel_files:
        return ""
    rel_files.sort()
    lines = []
    for rel in rel_files:
        digest = hashlib.sha256((clipper_dir / rel).read_bytes()).hexdigest()
        lines.append(f"{rel}\t{digest}\n")
    return hashlib.sha256("".join(lines).encode("utf-8")).hexdigest()


def read_bundle_source_fingerprint(app_path):
    plist_path = app_path / "Contents/Info.plist"
    if not plist_path.is_file():
        return ""
    try:
        data = plistlib.loads(plist_path.read_bytes())
        return str(data.get("SilingSourceFingerprint") or "").strip()
    except Exception:
        return ""


def _pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError):
        return False


def _bridge_http_json(port, token, path, method="GET", payload=None, timeout=1.8):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"X-Recorder-Token": str(token)}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode("utf-8") or "{}")
            return resp.status, body
    except urllib.error.HTTPError as err:
        return err.code, {}
    except (OSError, ValueError):
        return 0, {}


def probe_clipper_bridge(library):
    bridge_path = library / "data/runtime/meetings/recorder-bridge.json"
    if not bridge_path.is_file():
        return None
    try:
        info = json.loads(bridge_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    pid = info.get("pid")
    port = info.get("port")
    token = info.get("token")
    if not port or not token or (pid and not _pid_alive(pid)):
        return None
    status, data = _bridge_http_json(port, token, "/assistant/status")
    if status == 200 and isinstance(data, dict):
        return {
            "info": info,
            "supports_live": True,
            "recording_state": str(data.get("recordingState") or "idle"),
            "source_fingerprint": str(data.get("sourceFingerprint") or "").strip(),
            "pid": int(data.get("pid") or pid or 0),
        }
    if status == 404:
        legacy_status, legacy_data = _bridge_http_json(port, token, "/status")
        if legacy_status == 200 and isinstance(legacy_data, dict):
            return {
                "info": info,
                "supports_live": False,
                "recording_state": str(legacy_data.get("state") or "idle"),
                "source_fingerprint": "",
                "pid": int(pid or 0),
            }
    return None


def stop_clipper_instance(bridge_state):
    if not bridge_state:
        return
    info = bridge_state.get("info") or {}
    pid = int(bridge_state.get("pid") or info.get("pid") or 0)
    if bridge_state.get("supports_live") and info.get("port") and info.get("token"):
        _bridge_http_json(info["port"], info["token"], "/assistant/action", method="POST", payload={"action": "quit"})
    elif pid > 0:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    if pid > 0:
        deadline = time.time() + 2.5
        while time.time() < deadline and _pid_alive(pid):
            time.sleep(0.1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", "--siling-home", dest="library", type=Path, help="SILING_HOME corpus and data root")
    parser.add_argument("--dsh", type=Path, help="Built deepseek-harness checkout")
    parser.add_argument("--port", type=int)
    parser.add_argument("--restart", action="store_true", help="Stop the existing DSH web process on this port before launching")
    parser.add_argument("--apply-update", nargs=2, metavar=("VERSION", "HOST_PID"), help=argparse.SUPPRESS)
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--native", action="store_true", help="Open workspace inside the native macOS WebKit window instead of the system browser")
    parser.add_argument("--browser", action="store_true", help="Always open workspace in the system browser even if openMode=native")
    parser.add_argument("--no-clipper", action="store_true", help="Do not launch the macOS Quick Clip menu bar helper")
    parser.add_argument("--no-memory-opt", action="store_true", help="Launch legacy pnpm/tsx mode without memory optimizations")
    args = parser.parse_args()
    library = (args.library or siling_home_root(CHECKOUT)).expanduser().resolve()
    backend_pythonpath = find_backend_pythonpath(CHECKOUT, library)
    if not (backend_pythonpath / "backend").is_dir():
        raise SystemExit(f"Backend package not found under {CHECKOUT}/services/library-api or {CHECKOUT}/code.")
    linked = is_linked_worktree(CHECKOUT)
    args.port = args.port or (3082 if linked else 3081)
    if args.dsh:
        args.dsh = args.dsh.expanduser().resolve()
    else:
        args.dsh = find_dsh_dir(CHECKOUT, library).resolve()
    runtime = library / "data/runtime" / (f"dsh-worktree-{args.port}" if linked else "dsh-siling")
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    log = runtime / f"web-{args.port}.log"
    env = os.environ.copy()
    env["SILING_HOME"] = str(library)
    env["SILING_CODE_ROOT"] = str(CHECKOUT)
    # Prefer the local toolchain provisioned for the source checkout when available.
    cache = Path.home() / ".cache/dsh-build-tools"
    bins = [
        cache / "node24/node_modules/node-bin-darwin-arm64/bin",
        cache / "node_modules/.bin",
        Path.home() / ".local/bin",
    ]
    env["PATH"] = os.pathsep.join([*(str(p) for p in bins if p.is_dir()), env["PATH"]])
    api = "http://127.0.0.1:8787"
    if not healthy(api + "/api/health"):
        backend_log = runtime / "siling-api.log"
        api_proc = start([sys.executable, "-u", "-m", "backend.cli", "web", "--host", "127.0.0.1", "--port", "8787"],
                         CHECKOUT, {**env, "PYTHONPATH": str(backend_pythonpath)}, backend_log)
        wait_for(lambda: healthy(api + "/api/health"), api_proc, "Siling API", backend_log)
    pid_file = runtime / f"web-{args.port}.pid"
    if args.restart or args.apply_update:
        old_pid = None
        try:
            old_pid = int(pid_file.read_text().strip())
        except (ValueError, FileNotFoundError):
            pass
        if args.apply_update:
            version, host_pid = args.apply_update
            if not re.fullmatch(r"[0-9a-f]{64}", version) or not host_pid.isdecimal():
                raise SystemExit("Invalid workspace update request.")
            try:
                owner_pgid = os.getpgid(int(host_pid))
            except OSError:
                owner_pgid = -1
            if not old_pid or old_pid <= 1 or owner_pgid != old_pid:
                raise SystemExit("The requesting workspace no longer owns this launcher process group.")
            # Build in memory first. A failed build or a newer edit leaves the
            # currently running host (and its active sessions) serving requests.
            subprocess.run(["npm", "run", "build", "--", f"--verify-update={version}"], cwd=PLUGIN, env=env, check=True)
            args.no_open = True
        if old_pid:
            try:
                os.killpg(old_pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                try:
                    os.kill(old_pid, signal.SIGTERM)
                except OSError:
                    pass
            for _ in range(50):
                if not _pid_alive(old_pid) and not entry(log, args.port):
                    break
                time.sleep(0.2)
            if args.apply_update and entry(log, args.port):
                raise SystemExit("Existing workspace process did not stop in time for update.")
    url = entry(log,args.port)
    if not url:
        compiled_bin = args.dsh / "apps/cli/lib/bin.js"
        node_bin = shutil.which("node", path=env["PATH"])
        use_direct = (not args.no_memory_opt) and compiled_bin.is_file() and bool(node_bin)
        if not (args.dsh/"apps/cli").is_dir() or (not use_direct and not shutil.which("pnpm", path=env["PATH"])):
            raise SystemExit("Provide a built DSH checkout via --dsh and add node/pnpm to PATH.")
        if not (PLUGIN/"node_modules/esbuild").exists():
            subprocess.run(["npm","ci","--no-audit","--no-fund"],cwd=PLUGIN,env=env,check=True)
        if not args.apply_update:
            subprocess.run(["npm","run","build"],cwd=PLUGIN,env=env,check=True)
        # Capture the exact host fingerprint being launched so update:notify can detect
        # server edits even if a later plain `npm run build` overwrites dist/client.js.
        try:
            with (PLUGIN / "workspace/dist/client.js").open("r", encoding="ascii", errors="ignore") as f:
                header = f.readline(256)
            m = re.match(r"^// siling-release ([0-9a-f]{64}) ([0-9a-f]{64}) (?:built|announced)\n$", header)
            if m:
                env["SILING_WORKSPACE_HOST_HASH"] = m.group(2)
        except OSError:
            pass
        restart_args = [sys.executable, str(PLUGIN / "launch.py"), "--library", str(library),
                        "--dsh", str(args.dsh), "--port", str(args.port), "--no-open"]
        if args.no_memory_opt:
            restart_args.append("--no-memory-opt")
        if args.no_clipper:
            restart_args.append("--no-clipper")
        env["SILING_WORKSPACE_RESTART_ARGS"] = json.dumps(restart_args)
        overlay = runtime / "siling.patch.yml"
        plugins = [
            {"id":"siling-paper-index","name":str(PLUGIN/"paper-index/index.mjs"),"config":{"root":str(library),"api":api}},
            {"id":"unified-agent-hub","name":str(PLUGIN/"agent-hub/index.mjs"),"config":{"defaultCwd":str(library)}},
            {"id":"unified-agent-dsh","name":str(PLUGIN/"agent-plugins/dsh/index.mjs")},
            {"id":"unified-agent-codex","name":str(PLUGIN/"agent-plugins/codex/index.mjs")},
            {"id":"unified-agent-antigravity","name":str(PLUGIN/"agent-plugins/antigravity/index.mjs")},
            {"id":"siling-workspace","name":str(PLUGIN/"workspace/index.mjs")},
            {"id":"siling-mail-hub","name":str(PLUGIN/"mail-hub/index.mjs"),"config":{"libraryRoot":str(library)}},
        ]
        chatgpt_web_plugin = PLUGIN / "agent-plugins/chatgpt-web/index.mjs"
        if chatgpt_web_plugin.is_file():
            plugins.append({"id":"unified-agent-chatgpt-web","name":str(chatgpt_web_plugin)})
        patch_rows = [{"id":"ui-settings-models","config":{"credentialOnboarding":False}}]
        if not args.no_memory_opt:
            # Skip no-op telemetry exporters when no OTLP collector endpoint is configured.
            if not env.get("DSH_PRODUCT_ANALYTICS_OTLP_URL") and not env.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
                patch_rows.extend([
                    {"id":"otel","disabled":True},
                    {"id":"session-telemetry-otel","disabled":True},
                ])
            # Skip harness-dev hot-reload file watchers unless explicitly requested.
            if env.get("DSH_ENABLE_HMR") != "1":
                patch_rows.extend([
                    {"id":"hmr","disabled":True},
                    {"id":"client-hmr","disabled":True},
                ])
        patch_rows.append({"insert":plugins})
        overlay.write_text(json.dumps(patch_rows,ensure_ascii=False))
        env["DSH_HOME"] = str(runtime/"harness")
        trusted_host_args = []
        for trusted_host in _read_remote_relay_trusted_hosts(runtime):
            trusted_host_args.extend(["--trusted-host", trusted_host])
        if use_direct:
            cache_builder = PLUGIN / "build-runtime-cache.mjs"
            runtime_loader = PLUGIN / "runtime-loader.mjs"
            if cache_builder.is_file():
                subprocess.run(
                    [node_bin, str(cache_builder), "--dsh", str(args.dsh), "--plugin-dir", str(PLUGIN), "--quiet"],
                    cwd=PLUGIN,
                    env=env,
                    check=False,
                )
            env.setdefault("UV_THREADPOOL_SIZE", "2")
            try:
                max_old_space_mb = int(env.get("SILING_NODE_MAX_OLD_SPACE_MB", "512") or "512")
            except ValueError:
                max_old_space_mb = 512
            max_old_space_mb = max(256, min(4096, max_old_space_mb))
            dsh_argv = [
                node_bin,
                "--expose-gc",
                "--optimize-for-size",
                "--max-semi-space-size=4",
                "--max-opt=1",
                f"--max-old-space-size={max_old_space_mb}",
            ]
            if runtime_loader.is_file():
                dsh_argv.extend(["--import", str(runtime_loader)])
            dsh_argv.extend([
                str(compiled_bin),
                "--patch", str(overlay),
                "--profile", "web",
                "--no-open",
                "--host", "127.0.0.1",
                "--port", str(args.port),
                *trusted_host_args,
            ])
            server = start(dsh_argv, args.dsh, env, log)
        else:
            server = start(["pnpm","dsh","--patch",str(overlay),"--profile","web","--no-open","--host","127.0.0.1","--port",str(args.port),*trusted_host_args],
                           args.dsh, env, log)
        (runtime/f"web-{args.port}.pid").write_text(str(server.pid))
        url = wait_for(lambda: entry(log,args.port),server,"DSH",log)
    clipper_cfg = {}
    if sys.platform == "darwin":
        clipper_cfg_path = Path.home() / ".siling.json"
        if clipper_cfg_path.is_file():
            try:
                loaded = json.loads(clipper_cfg_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    clipper_cfg = loaded
            except (OSError, ValueError):
                clipper_cfg = {}

    prefer_native_window = (
        sys.platform == "darwin"
        and not args.no_clipper
        and not args.browser
        and (args.native or clipper_cfg.get("openMode") == "native")
    )
    opened_native_window = False

    if not args.no_open and not prefer_native_window:
        if sys.platform == "darwin":
            subprocess.run(["/usr/bin/open", url], check=True)
        elif not webbrowser.open(url):
            raise SystemExit(f"Could not open the system browser. DSH printed its login URL in {log}.")
    if sys.platform == "darwin" and not args.no_clipper:
        auto_launch = clipper_cfg.get("autoLaunchOnWorkspaceStart", True)
        if auto_launch is not False or prefer_native_window:
            system_siling = Path("/Applications/Siling.app")
            user_siling = Path.home() / "Applications" / "Siling.app"
            clipper_dir = find_desktop_dir(CHECKOUT, library)
            checkout_siling = clipper_dir / "build/Siling.app"
            library_siling = find_desktop_dir(library) / "build/Siling.app"
            build_script = clipper_dir / "build_app.sh"
            expected_fp = compute_clipper_source_fingerprint(clipper_dir)
            bridge_state = probe_clipper_bridge(library)
            is_recording = bool(bridge_state and bridge_state.get("recording_state", "idle") != "idle")

            preferred_app = checkout_siling if linked else (system_siling if system_siling.is_dir() else user_siling)
            preferred_fp = read_bundle_source_fingerprint(preferred_app) if preferred_app.is_dir() else ""
            did_rebuild = False
            if (
                expected_fp
                and preferred_fp != expected_fp
                and build_script.is_file()
                and os.environ.get("SILING_CLIPPER_NO_AUTO_REBUILD") != "1"
                and not is_recording
            ):
                print(
                    f"Rebuilding Siling.app ({'worktree build' if linked else '/Applications'}) to match current mac-clipper sources...",
                    flush=True,
                )
                build_cmd = ["/bin/bash", str(build_script)] + (["--no-install"] if linked else [])
                try:
                    res = subprocess.run(build_cmd, cwd=clipper_dir, check=False, timeout=180)
                    if res.returncode == 0:
                        did_rebuild = True
                    else:
                        print(f"Warning: mac-clipper auto-rebuild exited with code {res.returncode}; continuing with existing bundle.", file=sys.stderr)
                except (OSError, subprocess.SubprocessError) as err:
                    print(f"Warning: mac-clipper auto-rebuild skipped ({err}).", file=sys.stderr)

            candidates = (
                (checkout_siling, system_siling, user_siling, library_siling)
                if linked
                else (system_siling, user_siling, checkout_siling, library_siling)
            )
            def _app_exec(app_bundle):
                exe = app_bundle / "Contents/MacOS/Siling"
                return exe if exe.is_file() else None

            existing_candidates = [p for p in candidates if _app_exec(p) is not None]
            clipper_app = None
            if expected_fp:
                clipper_app = next(
                    (p for p in existing_candidates if read_bundle_source_fingerprint(p) == expected_fp),
                    None,
                )
            if clipper_app is None:
                clipper_app = existing_candidates[0] if existing_candidates else next((p for p in candidates if p.is_dir()), None)

            if clipper_app is not None:
                dsh_pid = ""
                if pid_file.exists():
                    dsh_pid = pid_file.read_text(errors="replace").strip()
                running_stale = bool(
                    bridge_state
                    and expected_fp
                    and (
                        not bridge_state.get("supports_live")
                        or bridge_state.get("source_fingerprint") != expected_fp
                    )
                )
                already_bound = False
                if (did_rebuild or running_stale) and bridge_state and not is_recording:
                    stop_clipper_instance(bridge_state)
                else:
                    try:
                        ps_out = subprocess.check_output(["/bin/ps", "-axo", "command="], text=True, stderr=subprocess.DEVNULL)
                        exec_path = _app_exec(clipper_app)
                        exec_prefix = str(exec_path) if exec_path else str(clipper_app / "Contents/MacOS/Siling")
                        for line in ps_out.splitlines():
                            tokens = line.split()
                            if exec_prefix in line and (
                                f"--port {args.port} " in f"{line} "
                                or (args.port == 3081 and "--port" not in tokens)
                            ):
                                if not dsh_pid.isdigit() or (
                                    "--dsh-pid" in tokens and f"--dsh-pid {dsh_pid} " in f"{line} "
                                ) or "--follow-dsh" not in tokens:
                                    already_bound = True
                                    break
                    except OSError:
                        already_bound = False
                if already_bound:
                    if prefer_native_window and not args.no_open and bridge_state and bridge_state.get("supports_live"):
                        binfo = bridge_state.get("info") or {}
                        if binfo.get("port") and binfo.get("token"):
                            st_code, _ = _bridge_http_json(
                                binfo["port"],
                                binfo["token"],
                                "/assistant/action",
                                method="POST",
                                payload={"action": "openWorkspace"},
                            )
                            opened_native_window = st_code == 200
                else:
                    follow_dsh = clipper_cfg.get("followDshLifecycle", True) is not False
                    show_dock = clipper_cfg.get("showFloatingDock", True) is not False
                    clip_args = [
                        "/usr/bin/open",
                        "-n",
                    ]
                    if not (prefer_native_window and not args.no_open):
                        clip_args.append("-g")
                    clip_args.extend([
                        "-a",
                        str(clipper_app),
                        "--args",
                        "--port",
                        str(args.port),
                        "--workspace",
                        str(CHECKOUT),
                        "--library",
                        str(library),
                        "--follow-dsh" if follow_dsh else "--standalone",
                        "--show-dock" if show_dock else "--hide-dock",
                    ])
                    if prefer_native_window and not args.no_open:
                        clip_args.extend(["--mode", "native", "--open-workspace"])
                    if dsh_pid.isdigit() and follow_dsh:
                        clip_args.extend(["--dsh-pid", dsh_pid])
                    res = subprocess.run(clip_args, check=False)
                    if prefer_native_window and not args.no_open and res.returncode == 0:
                        opened_native_window = True

    if not args.no_open and prefer_native_window and not opened_native_window:
        subprocess.run(["/usr/bin/open", url], check=True)
    print(f"Siling Workspace is ready on local port {args.port}.")


if __name__ == "__main__":
    main()
