"""Read the Library archive and local Codex reports. Only reading markers are writable."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import sys
from datetime import date
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import ProxyHandler, build_opener

DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
REPORT = re.compile(r"report(?:[-_]\d[\dT_.-]*)?\.md")
FLAGS = ("read", "starred")


def valid_day(value):
    try:
        return isinstance(value, str) and DAY.fullmatch(value) and date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def optional_json(path):
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def automation(root):
    try:
        import tomllib
    except ImportError:
        return {"error": "读取任务配置需要 Python 3.11 或以上版本"}
    home = Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
    for path in sorted((home / "automations").glob("*/automation.toml")):
        try:
            with path.open("rb") as stream:
                task = tomllib.load(stream)
        except (ValueError, OSError):
            continue
        if task.get("kind") != "cron" or not any(Path(p).resolve() == root for p in task.get("cwds", [])):
            continue
        if "data/output/codex" not in task.get("prompt", "") or "archive-report" not in task["prompt"]:
            continue
        task_id = task.get("id")
        if not isinstance(task_id, str) or task_id != path.parent.name:
            continue
        rule = dict(part.split("=", 1) for part in task.get("rrule", "").removeprefix("RRULE:").split(";") if "=" in part)
        clock = ""
        if (rule.get("FREQ") == "DAILY" and rule.get("INTERVAL", "1") == "1"
                and set(rule) <= {"FREQ", "BYHOUR", "BYMINUTE", "INTERVAL", "BYSECOND"}
                and rule.get("BYSECOND", "0") == "0" and rule.get("BYHOUR", "").isdigit()
                and rule.get("BYMINUTE", "0").isdigit()):
            clock = f"每天 {int(rule['BYHOUR']):02d}:{int(rule.get('BYMINUTE', 0)):02d}"
        return {"name": task["name"], "status": task.get("status"), "schedule": clock,
                "manageUrl": "codex://automations/" + quote(task_id, safe="") + "?automationSource=local&edit=true"}
    return {"error": "当前项目未找到对应的 Codex 日报任务"}


def preview(text):
    lines = [s.strip() for s in text.splitlines() if s.strip()]
    title = next((s[2:] for s in lines if s.startswith("# ")), "")
    lead = next((s for s in lines if not s.startswith(("#", "---", "|", ">"))), "")
    return title, lead.replace("**", "")[:180]


def legacy_body(record):
    report = record["report"]
    content = report.get("content") or report.get("daily_analysis") or {}
    if isinstance(content, dict) and isinstance(content.get("content"), dict):
        content = content["content"]
    parts = [record.get("summary") or ""]
    chapters = content.get("chapters") if isinstance(content, dict) else None
    if isinstance(chapters, dict):
        chapters = [{"title": k, "prose": v} for k, v in chapters.items()]
    for chapter in chapters if isinstance(chapters, list) else []:
        if isinstance(chapter, dict) and isinstance(chapter.get("prose"), str):
            parts.extend(["## " + str(chapter.get("title") or "摘要"), chapter["prose"]])
    if not any(parts) and isinstance(content, dict) and content.get("reason") == "no_processed_papers":
        parts.append("本次准备未得到已处理的论文，归档中记录了跳过生成的原因。")
    return "\n\n".join(filter(None, parts))


class News:
    def __init__(self, root, api):
        self.root = Path(root).resolve()
        self.archive = self.root / "data/output/codex"
        self.marks = self.root / "data/user/daily-news"
        self.api = api.rstrip("/")
        self.http = build_opener(ProxyHandler({}))
        dest = optional_json(self.root / "data/runtime/storage-offload.json").get("destination")
        self.mirror = Path(dest).resolve() / "data/output/codex" if isinstance(dest, str) and Path(dest).is_absolute() else None

    def remote(self, suffix):
        with self.http.open(self.api + "/api/daily-reports" + suffix, timeout=4) as response:
            result = json.load(response)
        if not result.get("ok"):
            raise ValueError("日报归档接口返回错误")
        return result["data"]

    def files(self, day):
        folder = self.archive / day
        resolved = folder.resolve()
        if resolved != folder and (not self.mirror or resolved != self.mirror / day):
            return {}
        if not resolved.is_dir():
            return {}
        return {p.name: p for p in resolved.iterdir()
                if REPORT.fullmatch(p.name) and not p.is_symlink() and p.is_file()}

    def archive_rows(self):
        rows = {}
        warnings = []
        try:
            page = 1
            while True:
                batch = self.remote(f"?page={page}&page_size=100")
                for item in batch["items"]:
                    day = item["date"]
                    if valid_day(day):
                        rows[day] = {"date": day, "title": item.get("title", ""), "status": item.get("status"),
                                     "papers": item.get("paper_count"), "updated": item.get("updated_at")}
                if not batch.get("has_more") or not batch["items"]:
                    break
                page += 1
        except (OSError, URLError, ValueError, KeyError):
            warnings.append("归档接口暂不可用，显示可读取的本地日报。")
        return rows, warnings

    def local_previews(self):
        previews = {}
        for folder in self.archive.glob("????-??-??"):
            if not valid_day(folder.name):
                continue
            try:
                versions = self.files(folder.name)
                if not versions:
                    continue
                path = max(versions.values(), key=lambda p: p.stat().st_mtime_ns)
                with path.open(encoding="utf-8", errors="replace") as stream:
                    title, lead = preview(stream.read(1700))
                previews[folder.name] = (title, lead)
            except OSError:
                continue
        return previews

    def catalog(self):
        with ThreadPoolExecutor(max_workers=1) as pool:
            remote = pool.submit(self.archive_rows)
            previews = self.local_previews()
            rows, warnings = remote.result()
        for day, (title, lead) in previews.items():
            row = rows.setdefault(day, {"date": day, "status": "local"})
            row.update(title=title or row.get("title", ""), lead=lead)
        for flag in FLAGS:
            marked = {p.name for p in (self.marks / flag).glob("????-??-??")}
            for day, row in rows.items():
                row[flag] = day in marked
        health = optional_json(self.archive / "source-health.json")
        raw_sources = health.get("sources")
        sources = [{"id": k, **{field: v.get(field) for field in
                    ("state", "last_checked_at", "last_success_at", "next_action", "consecutive_failure_runs")}}
                   for k, v in (raw_sources.items() if isinstance(raw_sources, dict) else []) if isinstance(v, dict)]
        return {"rows": [rows[k] for k in sorted(rows, reverse=True)], "task": automation(self.root),
                "health": {"updated": health.get("updated_at"), "sources": sources}, "warnings": warnings}

    def detail(self, day, version):
        versions = self.files(day)
        record = {}
        warning = ""
        if version == "archive":
            try:
                record = self.remote("/" + day + "?include_papers=false")
            except HTTPError as exc:
                if exc.code != 404:
                    warning = "归档接口读取失败，已尝试本地版本。"
            except (OSError, URLError, ValueError):
                warning = "归档接口暂不可用，已尝试本地版本。"
        choices = sorted(versions, reverse=True)
        if record:
            body = record.get("report")
            version = "archive"
        else:
            if version == "archive" and choices:
                version = max(versions, key=lambda name: versions[name].stat().st_mtime_ns)
            if version not in versions:
                raise ValueError("这一版日报暂不可读取，请刷新或检查归档盘")
            body = versions[version].read_text(encoding="utf-8")
        return {"date": day, "body": body if isinstance(body, str) else legacy_body(record),
                "structured": body if isinstance(body, dict) else None, "version": version, "files": choices,
                "status": record.get("status") or "local", "warning": warning}

    def run(self, q):
        if q["op"] == "list":
            return self.catalog()
        day = q.get("date")
        if not valid_day(day):
            raise ValueError("日报日期无效")
        if q["op"] == "read":
            return self.detail(day, q.get("version", "archive"))
        if q["op"] != "mark" or q.get("field") not in FLAGS or type(q.get("value")) is not bool:
            raise ValueError("无效的日报操作")
        path = self.marks / q["field"] / day
        if q["value"]:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch(mode=0o600, exist_ok=True)
        else:
            path.unlink(missing_ok=True)
        return {"date": day, "field": q["field"], "value": q["value"]}


if __name__ == "__main__":
    try:
        print(json.dumps({"data": News(*sys.argv[1:]).run(json.load(sys.stdin))}, ensure_ascii=False))
    except (OSError, ValueError, KeyError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
