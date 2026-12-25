"""Isolated Personal Manager worker. Only the workspace host supplies the data root and plans."""
from __future__ import annotations

import fcntl
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from storage_files import (
    GIB, Cancelled, Disconnected, Mac, Paused, Stop, check, digest, directory, file_stat, identity, local_path,
    marker, reader, transfer, under,
)
from storage_scan import RULE_VERSION, classify, protection, scan, settings

IO_ERRORS = (OSError, ValueError, subprocess.SubprocessError)
REVIEW = "需要复核"
VERIFIED = "已校验"


def today():
    return time.strftime("%Y-%m-%d")


def validate_space(free, size):
    if size > free:
        raise Paused(f"空间不足，还差 {size - free:,} 字节（{(size - free) / GIB:.2f} GiB）")


class Storage:
    def __init__(self, root, mac=None):
        self.mac = mac or Mac()
        self.root = root
        self.base = root / "data/user/personal-manager/storage"
        self.path = self.base / "index.json"
        self.protected = [root / name for name in ("data", "papers", "普通笔记", "具身学习日志")]
        self.protected += [Path(__file__).resolve().parents[4]]
        self.cancelled = False
        self.lock = None

    def load(self, write=False):
        if write:
            # Never manufacture a missing SILING_HOME or write an index through a symlink.
            with directory(self.base, self.root, self.mac.local_device):
                pass
            self.lock = os.open(self.base / "worker.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Stop("另一项存储操作正在进行")
        try:
            self.state = json.loads(self.path.read_bytes())
        except FileNotFoundError:
            self.state = dict(revision=0, config=settings({}, self.mac.home, self.protected),
                              keep=[], exclude=[], trip=[], binding=None, index={}, scan=None, history=[])
        self.state.setdefault("trip", [])
        if write and self.state["history"] and self.state["history"][-1]["status"] == "处理中":
            job = self.state["history"][-1]
            job.update(status="已中断", reason="请核对待办，清理需重新确认", after=self.mac.capacity(self.mac.home)["free"])
            self.save()
        self.config = self.state["config"]
        self.index = self.state["index"]

    def close(self):
        if self.lock is not None:
            os.close(self.lock)
            self.lock = None

    def checkpoint(self):
        if self.cancelled:
            raise Cancelled("用户已取消，未继续处理后续文件")

    def save(self):
        check(self.lock is not None, "只读操作")
        self.state["revision"] += 1
        with tempfile.NamedTemporaryFile(dir=self.base, delete=False) as f:
            try:
                f.write(json.dumps(self.state, ensure_ascii=False, separators=(",", ":")).encode())
                f.flush()
                os.fsync(f.fileno())
                os.replace(f.name, self.path)
            finally:
                Path(f.name).unlink(missing_ok=True)

    def probe(self, writing=False, size=0):
        binding = self.state["binding"]
        if not binding:
            raise Paused("尚未绑定外盘")
        path = Path(binding["path"])
        try:
            volume = self.mac.volume(path)
            check(volume["uuid"] == binding["uuid"], "外盘身份不符，请核对卷标识")
            check(marker(path, volume["device"]) == binding["marker"], "外盘目录标记不符")
        except IO_ERRORS:
            raise Paused("无法确认卷或目录标记，请检查挂载和权限")
        if writing:
            if volume["readonly"]:
                raise Paused("外盘只读，归档与清理已暂停")
            validate_space(volume["free"], size + self.config["reserve"] * GIB)
        return volume

    def drive(self):
        binding = self.state["binding"] or {}
        result = {"path": binding.get("path"), "uuid": binding.get("uuid"), "online": False}
        try:
            volume = self.probe()
            result.update(volume, online=True, status="已连接，可写")
            if volume["readonly"]:
                result.update(status="只读，可恢复")
            elif volume["free"] < self.config["reserve"] * GIB:
                result.update(status="空间不足，可恢复")
        except Stop as exc:
            result.update(status=str(exc))
            if binding and not isinstance(exc, Disconnected):
                result["blocked"] = True
        return result

    def binding_plan(self, value):
        path = Path(value)
        volume = self.mac.volume(path)
        check(not volume["readonly"], "外盘只读，无法绑定")
        try:
            tag = marker(path, volume["device"])
        except FileNotFoundError:
            tag = None
        return dict(path=str(path), uuid=volume["uuid"], device=volume["device"],
                    connection=volume["connection"], marker=tag,
                    rebind=bool(self.state["binding"]))

    def bind(self, plan):
        check(self.binding_plan(plan["path"]) == plan, "外盘身份或目录已变化，请重新确认")
        path = Path(plan["path"])
        tag = plan["marker"] or marker(path, plan["device"], create=True)
        self.state["binding"] = dict(path=str(path), uuid=plan["uuid"], marker=tag)
        self.probe()
        for item in self.index.values():
            if item.get("pending") and not self.matches(item):
                item.update(pending=None, note="已重新绑定，请复核原任务")
        self.save()

    def matches(self, item):
        binding = self.state["binding"]
        return bool(binding and item["uuid"] == binding["uuid"] and item["marker"] == binding["marker"])

    def local(self, value):
        path = local_path(value, self.mac.home, self.protected)
        with directory(path, device=self.mac.local_device):
            return path

    def source(self, row):
        path = local_path(row["path"], self.mac.home, self.protected)
        root = next((r for r in self.config["roots"] if under(path, r["path"])), None)
        check(root and root["kind"] == row["source"] and row["rule"] == RULE_VERSION,
              "来源已不在授权范围，请重新扫描")
        check(not protection(path, self.state), "文件已标记保留或排除")
        try:
            st = file_stat(path, self.mac.local_device)
            check(identity(st) == row["identity"], "源文件已变化，请重新扫描")
            current = classify(path, st, root["kind"], self.config, self.state, time.time())
            check(current and current["status"] == "copy"
                  and current["relative"] == row.get("plannedRelative", row["relative"]),
                  "筛选条件已变化，请重新扫描")
            for folder in path.parents:
                if any((folder / name).exists() for name in (".git", ".hg", ".svn")):
                    raise Stop("项目目录受保护")
                if folder == Path(root["path"]):
                    break
        except OSError:
            raise Stop("源文件不可访问，请重新扫描")
        return path

    def remote(self, item):
        check(self.matches(item), "请连接并绑定此条目原来的归档目录")
        base = Path(self.state["binding"]["path"])
        path = base / item["relative"]
        check(base in path.parents and ".." not in path.parts, "归档路径异常")
        return path

    def present(self, row):
        for target, fingerprint in [(row.get("restored"), row.get("restoredIdentity")),
                                    (row["path"], row["identity"])]:
            if target:
                try:
                    if identity(file_stat(Path(target), self.mac.local_device)) == fingerprint:
                        return "本机可用"
                except FileNotFoundError:
                    continue
                except (OSError, Stop):
                    return "本机需复核"
        return "本机未找到或已变化"

    def snapshot(self, summary=False):
        state = self.state
        config = self.config
        report = state["scan"] or {}
        disk = self.drive()
        local = self.mac.capacity(self.mac.home)
        rows = []
        for raw in report.get("rows", []):
            row = raw.copy()
            if row["source"] != "微信":
                reason = protection(row["path"], state)
                if reason:
                    row.update(status="protected", reason=reason)
            if self.index.get(row["id"], {}).get("status") == VERIFIED and row["status"] == "copy":
                row.update(status="verified", reason="已校验，跳过重复复制")
            rows.append(row)
        index = []
        trip_scope = state["keep"] + state["trip"] + [r["path"] for r in config["roots"] if r["kind"] == "work"]
        for item in self.index.values():
            row = dict(item, local=self.present(item), bound=self.matches(item))
            row.pop("marker", None)
            row["protected"] = protection(row["path"], state)
            row["canTrash"] = False
            if row["status"] == VERIFIED and row["bound"] and disk["online"] and not disk["readonly"] \
                    and disk["free"] >= config["reserve"] * GIB and not row.get("pending"):
                try:
                    self.source(row)
                    row["canTrash"] = True
                except Stop:
                    pass
            row["trip"] = bool(row.get("sha256") and row["local"] != "本机可用" and
                               any(under(row["path"], p) for p in trip_scope))
            index.append(row)
        pending = sum(bool(i.get("pending")) for i in index)
        review = sum(i["status"] == REVIEW for i in index)
        if summary:
            trip = [i for i in index if i["trip"]]
            def group(items):
                return dict(count=len(items), bytes=sum(i["size"] for i in items))
            return dict(scannedAt=report.get("at"), free=local["free"], drive=disk["status"],
                        unavailable=len(report.get("unavailable", [])), pending=pending, review=review,
                        copy=group([i for i in rows if i["status"] == "copy"]),
                        trashAfterVerification=group([i for i in index if i["canTrash"]]),
                        trip=group(trip) if trip_scope else "请先在存储管理指定工作目录或始终保留范围",
                        appReview=[dict(app=u["label"], groups=u["groups"]) for u in report.get("usage", [])
                                   if not u["path"]],
                        lastTask=state["history"][-1:] or [],
                        guidance="仅本机索引，文件名请到存储管理查看并勾选。缓存需客户端复核，候选量、复制和移到废纸篓均不代表已释放。")
        return dict(config=config, drive=disk, local=local, scan={**report, "rows": rows},
                    keep=state["keep"], exclude=state["exclude"], trip=state["trip"], index=index, pending=pending,
                    review=review, history=state["history"][-12:], revision=state["revision"])

    def prepare(self, q):
        action = q["action"]
        plan = dict(action=action, revision=self.state["revision"])
        if action == "bind":
            return {**plan, "binding": self.binding_plan(q["path"])}
        check(action in ("copy", "restore", "trash"), "无效操作")
        ids = list(dict.fromkeys(q["ids"]))
        check(0 < len(ids) <= 500, "请选取 1–500 项")
        rows = {r["id"]: r for r in (self.state["scan"] or {}).get("rows", [])}
        drive = self.drive()
        check(drive["uuid"], "请先绑定外盘")
        check(not drive.get("blocked"), drive["status"])
        dest = str(self.local(q["destination"])) if action == "restore" and q.get("destination") else ""
        items = []
        for key in ids:
            item = self.index.get(key)
            if action == "copy":
                row = rows.get(key)
                check(row and row["status"] == "copy", "请重新选择可复制的文件")
                check(not item or self.matches(item), "已在其他外盘登记，请复核原归档")
                check(not item or not item.get("sha256"), "已有归档记录，请先复核")
                self.source(row)
            else:
                row = item
                check(row and row.get("sha256") and self.matches(row), "没有匹配的归档记录")
                if action == "trash":
                    check(row["status"] == VERIFIED and not row.get("pending"), "仅限已校验且无待办的副本")
                    self.source(row)
                else:
                    self.local(dest or str(Path(row["path"]).parent))
            items.append(dict(id=key, path=row["path"], size=row["size"], relative=row["relative"]))
        size = sum(i["size"] for i in items)
        if action == "trash":
            volume = self.probe(writing=True)
            plan["connection"] = volume["connection"]
        if action == "restore":
            validate_space(self.mac.capacity(self.mac.home)["free"], size)
        if action == "copy" and drive["online"]:
            self.probe(True, size)
        return {**plan, "items": items, "size": size, "destination": dest,
                "archive": drive["path"], "online": drive["online"], "uuid": drive["uuid"]}

    def execute(self, plan):
        check(plan["revision"] == self.state["revision"], "清单或保护规则已变化，请重新确认")
        action = plan["action"]
        if action == "bind":
            self.bind(plan["binding"])
            return
        ids = [i["id"] for i in plan["items"]]
        if action == "trash":
            # No durable trash queue. A lost connection, a stop or a restart consumes consent.
            volume = self.probe(True)
            check(volume["connection"] == plan["connection"], "外盘连接已变化，请重新确认")
            self.run(ids, trash_connection=plan["connection"])
            return
        rows = {r["id"]: r for r in (self.state["scan"] or {}).get("rows", [])}
        for key in ids:
            if action == "copy":
                item = dict(rows[key], uuid=plan["uuid"], marker=self.state["binding"]["marker"],
                            plannedRelative=rows[key]["relative"], local="本机可用",
                            status="待复制", sha256=None, verifiedAt=None)
                self.index[key] = item
            else:
                item = self.index[key]
            item.update(pending=action, destination=plan["destination"], note="")
        self.save()
        self.run(ids)

    def verify(self, path, device, item, expected=None):
        with reader(path, device, expected) as stream:
            check(digest(stream, self.checkpoint) == (item["size"], item["sha256"]), "校验失败，请复核原件和归档")

    def process(self, item, action, trash_connection):
        mac = self.mac
        remote = self.remote(item)
        size = item["size"]
        volume = self.probe(action != "restore", size if action == "copy" else 0)
        dev = volume["device"]

        def recheck():
            current = self.probe(action != "restore")
            check(current["connection"] == volume["connection"], "外盘连接已变化")
            if action != "restore":
                self.source(item)
            self.checkpoint()

        if action == "copy":
            source = self.source(item)
            item.update(status="待校验")
            self.save()
            base = Path(self.state["binding"]["path"])
            target, sha = transfer(source, mac.local_device, remote, dev, size, self.checkpoint,
                                   recheck, archive=base, expected=item["identity"])
            item.update(relative=str(target.relative_to(base)), sha256=sha)
        elif action == "restore":
            dest = self.local(item["destination"] or str(Path(item["path"]).parent))
            validate_space(mac.capacity(dest)["free"], size)
            target, _ = transfer(remote, dev, dest / item["name"], mac.local_device, size, self.checkpoint,
                                 recheck, checksum=item["sha256"])
            item.update(restored=str(target), restoredIdentity=identity(file_stat(target, mac.local_device)))
        else:
            check(action == "trash" and volume["connection"] == trash_connection and item["status"] == VERIFIED,
                  "清理确认失效")
            path = self.source(item)
            self.verify(path, mac.local_device, item, item["identity"])
            before = identity(file_stat(remote, dev))
            self.verify(remote, dev, item, before)
            recheck()
            check(identity(file_stat(remote, dev)) == before, "归档副本已变化")
            self.checkpoint()
            mac.trash(path, item["identity"])
        item.update(status=VERIFIED, verifiedAt=time.time(), pending=None, note="", local=self.present(item))

    def run(self, ids, trash_connection=None):
        local = self.mac.capacity(self.mac.home)
        kinds = {"trash"} if trash_connection else {self.index[k]["pending"] for k in ids}
        job = dict(id=uuid.uuid4().hex, at=time.time(), before=local["free"], done=0, bytes=0,
                   total=len(ids), status="处理中", reason="", action=next(iter(kinds)) if len(kinds) == 1 else "transfer")
        self.state["history"] = self.state["history"][-99:] + [job]
        self.save()
        try:
            if not trash_connection:
                # An external write restriction must not block an independent restore.
                ids = sorted(ids, key=lambda k: self.index[k]["pending"] == "copy")
            budget_checked = set()
            for key in ids:
                self.checkpoint()
                item = self.index[key]
                action = "trash" if trash_connection else item["pending"]
                if action != "trash" and action not in budget_checked:
                    total = sum(self.index[k]["size"] for k in ids if self.index[k].get("pending") == action)
                    if action == "copy":
                        self.probe(True, total)
                    else:
                        self.probe()
                        validate_space(local["free"], total)
                    budget_checked.add(action)
                try:
                    self.process(item, action, trash_connection)
                    job.update(done=job["done"] + 1, bytes=job["bytes"] + item["size"])
                except (Paused, Cancelled):
                    raise
                except (Stop, *IO_ERRORS) as exc:
                    reason = str(exc) if isinstance(exc, Stop) else "读写失败，请检查文件和目录权限"
                    if not self.drive()["online"]:
                        raise Paused("外盘连接中断，已暂停")
                    item.update(status=REVIEW, pending=None, note=reason)
                    job.update(status=REVIEW, reason=reason)
                self.save()
            if job["status"] == "处理中":
                job["status"] = "已完成"
        except Cancelled as exc:
            if not trash_connection:
                for key in ids:
                    if self.index[key].get("pending"):
                        self.index[key].update(pending=None, note="已取消")
            job.update(status="已取消", reason=str(exc))
        except (Paused, Stop) as exc:
            job.update(status="清理已取消" if trash_connection else "已暂停", reason=str(exc))
        finally:
            job["after"] = self.mac.capacity(self.mac.home)["free"]
            self.save()

    def dispatch(self, q):
        op = q["op"]
        self.load(op not in ("view", "summary", "prepare"))
        if op in ("view", "summary"):
            return self.snapshot(op == "summary")
        if op == "prepare":
            return self.prepare(q)
        if op == "confirm":
            self.execute(q["plan"])
        elif op == "settings":
            config = settings(q["config"], self.mac.home, self.protected)
            changed = any(config[k] != self.config[k] for k in ("roots", "days", "mib", "overrides", "apps"))
            if changed:
                self.state["scan"] = None
                for item in self.index.values():
                    if item.get("pending") == "copy":
                        item.update(pending=None, note="规则已变化，请重新扫描")
            self.state["config"] = config
            self.config = config
            self.save()
        elif op == "mark":
            field = q["field"]
            check(field in ("keep", "exclude", "trip"), "无效标记")
            path = str(local_path(q["path"], self.mac.home, self.protected))
            values = self.state[field]
            if q.get("remove") is True:
                if path in values:
                    values.remove(path)
            elif path not in values:
                values.append(path)
                for item in self.index.values():
                    if field != "trip" and item.get("pending") == "copy" and under(item["path"], path):
                        item.update(pending=None, note="保留或排除规则已变化")
            self.save()
        elif op in ("scan", "tick", "resume"):
            if op == "scan" or (op == "tick" and self.config["daily"] and self.state["scan"]
                                and self.state.get("lastDay") != today()):
                check(self.config["roots"] or self.config["apps"], "请先选择扫描范围")
                report = scan(self.mac, self.config, self.state, self.protected, self.checkpoint)
                self.checkpoint()
                self.state.update(scan=report, lastDay=today())
                self.save()
            if op == "resume" or (op == "tick" and self.config["reconnect"]):
                pending = [i["id"] for i in self.index.values() if i.get("pending") and self.matches(i)]
                if pending:
                    drive = self.drive()
                    current = drive.get("connection")
                    reconnect = drive["online"] and self.state.get("lastConnection") != current
                    if op == "resume" or (reconnect and self.config["auto"]):
                        self.run(pending)
                    elif reconnect:
                        for key in pending:
                            item = self.index[key]
                            try:
                                if item["pending"] == "copy":
                                    self.source(item)
                                else:
                                    file_stat(self.remote(item), drive["device"])
                            except (OSError, Stop):
                                item.update(pending=None, status=REVIEW, note="重连复查失败，请核对源文件")
                    if current != self.state.get("lastConnection"):
                        self.state["lastConnection"] = current
                        self.save()
        elif op == "cancelPending":
            for item in self.index.values():
                if item.get("pending"):
                    item.update(pending=None, note="已取消")
            self.save()
        elif op == "warning":
            low = self.mac.capacity(self.mac.home)["free"] < self.config["warning"] * GIB
            if low and self.state.get("warned") != today():
                self.state["warned"] = today()
                self.save()
                return {"low": True, "threshold": self.config["warning"]}
            return {"low": False}
        else:
            raise Stop("未知存储操作")
        return {} if op == "tick" else self.snapshot()


if __name__ == "__main__":
    worker = Storage(Path(sys.argv[1]).resolve())
    signal.signal(signal.SIGTERM, lambda *_: setattr(worker, "cancelled", True))
    try:
        response = worker.dispatch(json.load(sys.stdin))
    except Stop as exc:
        response = {"error": str(exc)}
    except (KeyError, TypeError, *IO_ERRORS):
        response = {"error": "无法读取存储配置或目录，请检查路径、权限和磁盘状态"}
    finally:
        worker.close()
    print(json.dumps(response, ensure_ascii=False))
