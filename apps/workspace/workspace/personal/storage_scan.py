"""Read only directory entries and stat metadata. Application files are never transferable."""
from __future__ import annotations

import hashlib
import os
import re
import stat
import time
from pathlib import Path

from storage_files import (
    ARCHIVES, MIB, OFFICE, SOURCE, TEMP, VIDEOS, Cancelled, Stop, age_days, check, directory, file_stat,
    forbidden, identity, local_path, offline, ordinary, under,
)

RULE_VERSION = 1
SOURCES = {"downloads": "下载", "exports": "应用导出件", "work": "工作目录"}
APPS = {
    "微信": (["Library/Containers/com.tencent.xinWeChat", "Library/Containers/com.tencent.WeChat"],
           "先在微信另存视频或压缩包，再扫描导出件。客户端清理后原消息可能打不开附件。"),
    "QQ": (["Library/Containers/com.tencent.qq", "Library/Application Support/QQ"],
           "在 QQ 存储管理检查版本和缩略图。数据库、表情和更新包受保护。"),
    "飞书": (["Library/Application Support/LarkShell", "Library/Application Support/Feishu",
           "Library/Caches/com.bytedance.ee.lark"], "先同步工作，在客户端检查网页缓存和日志，保留离线文档和登录信息。"),
    "VS Code": ([".vscode/extensions"], "多版本仅为线索。先在扩展管理中确认当前版本，再卸载停用的旧版本。"),
    "Chrome": (["Library/Caches/Google/Chrome"], "在浏览器内检查缓存，保留登录数据。"),
    "QQ 音乐": (["Library/Containers/com.tencent.QQMusicMac", "Library/Application Support/QQMusicMac"],
               "仅用客户端管理缓存，保留离线下载和登录信息。"),
}


def settings(raw, home, protected):
    def number(obj, field, default):
        value = obj.get(field, default)
        check(type(value) is int and 0 <= value <= 1000000, "阈值需填写非负整数")
        return value

    def limits(obj, fallback):
        return {k: number(obj, k, v) for k, v in fallback.items()}

    base = limits(raw, {"days": 90, "mib": 20})
    roots = []
    for item in raw.get("roots", []):
        path = local_path(item["path"], home, protected)
        check(item["kind"] in SOURCES, "无效来源")
        check(not any(under(path, r["path"]) or under(r["path"], path) for r in roots),
              "请选择互不重叠的目录")
        roots.append({"path": str(path), "kind": item["kind"]})
    overrides = []
    for item in raw.get("overrides", []):
        field, value = item["field"], item["value"].strip()
        if field == "folder":
            value = str(local_path(value, home, protected))
            check(any(under(value, r["path"]) for r in roots), "覆盖目录须在扫描范围内")
        elif field == "extension":
            value = value.lower().lstrip(".")
            check(re.fullmatch("[a-z0-9]+", value), "扩展名无效")
        else:
            check(field == "source" and value in [*SOURCES, "微信"], "来源无效")
        overrides.append({"field": field, "value": value, **limits(item, base)})
    return dict(**base, roots=roots, overrides=overrides, reserve=number(raw, "reserve", 5),
                warning=number(raw, "warning", 30), apps=raw.get("apps") is True,
                daily=raw.get("daily") is True, reconnect=raw.get("reconnect") is True,
                auto=raw.get("auto") is True)


def threshold(config, path, source):
    ext = path.suffix[1:].lower()
    match = config
    rank = 0
    for rule in config["overrides"]:
        value = rule["value"]
        score = 0
        if rule["field"] == "source" and source == value:
            score = 1
        if rule["field"] == "extension" and ext == value:
            score = 2
        if rule["field"] == "folder" and under(path, value):
            score = 3 + len(value)
        if score and score >= rank:
            rank, match = score, rule
    return match


def protection(path, state):
    for key, label in [("keep", "始终保留在本机"), ("exclude", "已排除")]:
        if any(under(path, root) for root in state[key]):
            return label
    return ""


def classify(path, st, source, config, state, now):
    ext = path.suffix[1:].lower()
    created = getattr(st, "st_birthtime", None)
    days = age_days(created, st.st_mtime, now)
    rule = threshold(config, path, source)
    if days is not None and (st.st_size < rule["mib"] * MIB or days < rule["days"]):
        return None
    if days is None and st.st_size < rule["mib"] * MIB:
        return None
    kind = ("视频" if ext in VIDEOS else "归档包" if ext in ARCHIVES else
            "办公文档" if ext in OFFICE else "源文件" if ext in SOURCE else "其他")
    status = "protected"
    reason = protection(path, state)
    if source == "微信":
        status, reason = "app", "微信内部文件，请在客户端另存"
    elif source == "work" or kind in ("办公文档", "源文件"):
        reason = "工作资料默认保留"
    elif not reason:
        if days is None or kind == "其他":
            status, reason = "review", "时间异常或缺失" if days is None else "未知类型"
        else:
            status, reason = "copy", f"已满 {rule['days']} 天，至少 {rule['mib']} MiB"
    key = hashlib.sha256((str(path) + "\0" + identity(st)).encode()).hexdigest()[:32]
    label = SOURCES.get(source, source)
    date = time.strftime("%Y/%m", time.localtime(st.st_mtime)) if days is not None else ""
    return dict(id=key, path=str(path), name=path.name, source=source, label=label,
                type=kind, ext=ext, size=st.st_size, modified=st.st_mtime, created=created,
                days=days, rule=RULE_VERSION, identity=identity(st), status=status, reason=reason,
                relative=f"{label}/{date}/{path.name}" if status == "copy" else "")


def category(app, path):
    parts = {p.casefold() for p in path.parts[:-1]}
    if app == "微信":
        if parts & {"update", "updates", "updater"}:
            return "更新（受保护）"
        if parts & {"file", "files", "video"} and not parts & {"image", "thumb", "pic"}:
            return "视频" if "video" in parts else "文件"
    if app == "QQ":
        if parts & {"versions", "version", "versions_data"}:
            return "版本"
        if parts & {"thumb", "thumbnail", "thumbnails", "thumbs"}:
            return "缩略图"
    if app == "VS Code":
        return "扩展（需核对当前版本）"
    if app == "QQ 音乐" and parts & {"download", "downloads", "music", "offline"}:
        return "下载（受保护）"
    if path.name.lower().endswith(TEMP) or parts & {"db", "database", "databases", "msgdb"}:
        return "数据库及临时文件（受保护）"
    if parts & {"logs", "log"} or path.suffix.lower() == ".log":
        return "日志"
    if app == "Chrome" or parts & {"cache", "caches", "code cache", "gpucache", "cache_storage",
                                  "webcache", "cachestorage", "cache_data", "httpcache"}:
        return "缓存"
    return "其他（受保护）"


def scan(mac, config, state, protected, checkpoint):
    now = time.time()
    result = dict(at=now, rows=[], usage=[], unavailable=[], skipped=0)
    visited = set()

    def unavailable(path):
        result["unavailable"].append(str(path))

    def walk(path, summary, source, app=None, blocked=False, depth=0, old_extension=False):
        if depth > 120:
            unavailable(path)
            return
        try:
            with directory(path, device=mac.local_device) as fd:
                st = os.fstat(fd)
                if (st.st_dev, st.st_ino) in visited:
                    return
                visited.add((st.st_dev, st.st_ino))
                names = os.listdir(fd)
                older = set()
                if app == "VS Code" and depth == 0:
                    versions = {}
                    for name in names:
                        match = re.fullmatch(r"(.+?)-(\d+\.\d+\.\d+)(?:-darwin-\w+)?", name)
                        if match:
                            version = tuple(map(int, match[2].split(".")))
                            versions.setdefault(match[1], []).append((version, name))
                    for entries in versions.values():
                        latest = max(entries)[0]
                        older.update(name for ver, name in entries if ver < latest)
                blocked = blocked or (not app and any(x in names for x in (".git", ".hg", ".svn")))
                for name in names:
                    checkpoint()
                    p = path / name
                    try:
                        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                        if (st.st_dev != mac.local_device or offline(st) or stat.S_ISLNK(st.st_mode)
                                or (not app and (forbidden(name) or any(under(p, r) for r in protected)))):
                            result["skipped"] += 1
                            continue
                        if stat.S_ISDIR(st.st_mode):
                            walk(p, summary, source, app, blocked, depth + 1, old_extension or name in older)
                            continue
                        if not stat.S_ISREG(st.st_mode):
                            continue
                        summary["bytes"] += st.st_size
                        summary["count"] += 1
                        if app:
                            group = "疑似旧版本（按目录名）" if old_extension else category(app, p)
                            groups = summary["groups"]
                            groups[group] = groups.get(group, 0) + st.st_size
                            if app != "微信" or group not in ("视频", "文件"):
                                continue
                        if not ordinary(st) or name.casefold().endswith(TEMP) or name.startswith((".", "~$")):
                            result["skipped"] += 1
                            continue
                        row = classify(p, st, "work" if blocked else source, config, state, now)
                        if row:
                            if identity(st) != identity(file_stat(p, mac.local_device)):
                                result["skipped"] += 1
                                continue
                            result["rows"].append(row)
                    except (OSError, UnicodeError):
                        unavailable(p)
        except Cancelled:
            raise
        except (OSError, Stop):
            unavailable(path)

    def summary(label, hint, path=""):
        item = dict(label=label, path=path, hint=hint, bytes=0, count=0, groups={})
        result["usage"].append(item)
        return item

    for item in config["roots"]:
        path = local_path(item["path"], mac.home, protected)
        walk(path, summary(SOURCES[item["kind"]], "仅筛选普通视频和归档包" if item["kind"] != "work"
                           else "工作资料受保护", str(path)), item["kind"])
    if config["apps"]:
        for app, (paths, hint) in APPS.items():
            item = summary(app, hint)
            for name in paths:
                path = mac.home / name
                try:
                    path.lstat()
                except FileNotFoundError:
                    continue
                except OSError:
                    unavailable(path)
                    continue
                walk(path, item, app, app)
    result["rows"].sort(key=lambda r: (r["status"] != "copy", -r["size"]))
    return result
