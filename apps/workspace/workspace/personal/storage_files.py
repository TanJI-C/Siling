"""macOS file boundary for Personal Manager. Never create a mount or a source root."""
from __future__ import annotations

import ctypes
import hashlib
import os
import plistlib
import stat
import subprocess
import sys
import unicodedata
import uuid
from contextlib import contextmanager
from pathlib import Path

MIB = 1024 ** 2
GIB = 1024 ** 3
MARKER = ".siling-archive-id"
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
CREATE = os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY
PACKAGES = (".app", ".bundle", ".framework", ".photoslibrary", ".library", ".plugin",
            ".pkg", ".download", ".icloud", ".xcodeproj", ".xcworkspace", ".sparsebundle",
            ".pages", ".numbers", ".key", ".rtfd", ".playground", ".appex", ".kext")
BLOCKED = {"library", "applications", "node_modules", "deriveddata", "caches",
           "containers", "databases", "xwechat_files", "wechat files", "msgattach", "nt_qq"}
TEMP = (".part", ".partial", ".crdownload", ".download", ".tmp", ".writing", ".icloud",
        ".db", ".sqlite", ".sqlite3", ".db3", ".db-wal", ".db-shm", ".wal", ".ldb", ".realm")
VIDEOS = set("mp4 m4v mov mkv avi wmv webm flv mpg mpeg mts 3gp".split())
ARCHIVES = set("zip 7z rar tar gz tgz bz2 xz zst".split())
OFFICE = set("doc docx xls xlsx ppt pptx pdf pages numbers key odt ods csv".split())
SOURCE = set("py swift c cpp js ts jsx tsx go rs java m h rb sh html css json yaml yml md tex".split())


class Stop(Exception):
    """A display-safe reason. Never log an underlying OS error containing a path."""


class Paused(Stop):
    pass


class Disconnected(Paused):
    pass


class Cancelled(Stop):
    pass


def check(ok, message):
    if not ok:
        raise Stop(message)


def offline(st):
    return bool(getattr(st, "st_flags", 0) & getattr(stat, "SF_DATALESS", 0x40000000))


def forbidden(name):
    name = name.casefold()
    return name.startswith(".") or name in BLOCKED or name.endswith(PACKAGES)


def ordinary(st):
    return stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and not offline(st)


def identity(st):
    return f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}"


def age_days(created, modified, now):
    if not (created and modified and 0 < created <= now and 0 < modified <= now):
        return None
    return int((now - max(created, modified)) // 86400)


def under(path, root):
    # Respect the common case-insensitive and Unicode-normalizing macOS filesystems.
    def key(p):
        return unicodedata.normalize("NFD", str(p)).casefold().rstrip("/")
    return key(path) == key(root) or key(path).startswith(key(root) + "/")


def local_path(value, home, protected):
    path = Path(value).expanduser()
    check(path.is_absolute() and ".." not in path.parts and path != home and home in path.parents,
          "请选择个人主目录下的本机子目录")
    check(not any(forbidden(p) for p in path.relative_to(home).parts)
          and not any(under(path, p) for p in protected), "此位置受保护，请另选普通文件目录")
    return path


@contextmanager
def directory(path, create_below=None, device=None):
    """Pin each ancestor, refuse links, and only mkdir below an already open archive root."""
    path = Path(path)
    check(path.is_absolute() and ".." not in path.parts, "无效目录")
    fd = os.open("/", DIRECTORY)
    try:
        for i, part in enumerate(path.parts[1:], 1):
            below = create_below and i >= len(create_below.parts)
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except FileNotFoundError:
                if not below:
                    raise
                os.mkdir(part, 0o700, dir_fd=fd)
                child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
            st = os.fstat(fd)
            check(not offline(st), "目录未下载")
            if below or i == len(path.parts) - 1 or (create_below and i == len(create_below.parts) - 1):
                check(device is None or st.st_dev == device, "目录所在磁盘已变化")
        yield fd
    finally:
        os.close(fd)


def file_stat(path, device=None):
    with directory(path.parent, device=device) as fd:
        st = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        check(ordinary(st) and (device is None or device == st.st_dev), "文件类型或位置已变化")
        return st


@contextmanager
def reader(path, device, expected=None):
    with directory(path.parent, device=device) as fd:
        before = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        check(ordinary(before) and before.st_dev == device, "文件受保护或尚未下载")
        with os.fdopen(os.open(path.name, READ, dir_fd=fd), "rb") as stream:
            initial = identity(os.fstat(stream.fileno()))
            check(initial == identity(before) and (not expected or initial == expected),
                  "源文件已变化，请重新扫描")
            yield stream
            check(identity(os.fstat(stream.fileno())) == initial
                  and identity(file_stat(path, device)) == initial, "文件在校验期间变化，请重新扫描")


def digest(stream, checkpoint, output=None):
    sha = hashlib.sha256()
    count = 0
    while True:
        checkpoint()
        block = stream.read(MIB)
        if not block:
            return count, sha.hexdigest()
        sha.update(block)
        count += len(block)
        if output is not None:
            output.write(block)


def publish(fd, temp, name):
    # os.rename / os.replace would overwrite a racing writer. exFAT lacks hard links.
    if sys.platform == "darwin":
        rename = ctypes.CDLL(None, use_errno=True).renameatx_np
        if rename(fd, os.fsencode(temp), fd, os.fsencode(name), 0x00000004):  # RENAME_EXCL
            raise OSError(ctypes.get_errno(), "无法独占命名")
    else:
        os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        os.unlink(temp, dir_fd=fd)


def transfer(source, device, target, dest_device, size, checkpoint, before_publish,
             *, archive=None, expected=None, checksum=None):
    """Copy into a private partial file, verify by reading back, commit without replacement."""
    temp = f".siling-{uuid.uuid4().hex}.writing"
    with directory(target.parent, archive, dest_device) as fd:
        out = os.open(temp, CREATE, 0o600, dir_fd=fd)
        original = os.fstat(out)
        try:
            with os.fdopen(out, "wb") as output, reader(source, device, expected) as stream:
                count, sha = digest(stream, checkpoint, output)
                output.flush()
                os.fsync(output.fileno())
                check(count == size and (checksum is None or checksum == sha), "源文件大小或校验值不符")
            with reader(target.parent / temp, dest_device) as copied:
                verified = os.fstat(copied.fileno())
                check(os.path.samestat(original, verified), "临时文件已变化")
                check(digest(copied, checkpoint) == (size, sha), "回读校验失败，已保留原件")
            for version in range(1, 10001):
                checkpoint()
                name = target.name if version == 1 else f"{target.stem} ({version}){target.suffix}"
                candidate = target.with_name(name)
                if archive:
                    # Recover a publish interrupted before the local index was committed.
                    try:
                        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        if ordinary(st) and st.st_size == size:
                            with reader(candidate, dest_device) as existing:
                                if digest(existing, checkpoint) == (size, sha):
                                    before_publish()
                                    return candidate, sha
                        continue
                before_publish()
                with directory(target.parent, device=dest_device) as current:
                    check(os.path.samestat(os.fstat(fd), os.fstat(current)), "目标目录已变化")
                check(identity(os.stat(temp, dir_fd=fd, follow_symlinks=False)) == identity(verified),
                      "临时文件已变化")
                checkpoint()
                try:
                    publish(fd, temp, name)
                except FileExistsError:
                    continue
                # exFAT can assign a different file number when the name changes.
                final = file_stat(candidate, dest_device)
                if not os.path.samestat(verified, final) or final.st_size != size:
                    with reader(candidate, dest_device) as stream:
                        check(digest(stream, checkpoint) == (size, sha), "最终文件校验失败")
                return candidate, sha
            raise Stop("同名版本过多，请选择其他位置")
        finally:
            try:
                if os.path.samestat(original, os.stat(temp, dir_fd=fd, follow_symlinks=False)):
                    os.unlink(temp, dir_fd=fd)
            except OSError:
                pass  # The volume may have disconnected. A partial is never indexed as verified.


class Mac:
    def __init__(self, home=None):
        self.home = Path(home or Path.home()).resolve()
        self.local_device = self.home.stat().st_dev

    def capacity(self, path):
        fs = os.statvfs(path)
        return {"free": fs.f_frsize * fs.f_bavail, "total": fs.f_frsize * fs.f_blocks}

    def volume(self, root):
        check(sys.platform == "darwin" and root.is_absolute() and ".." not in root.parts
              and len(root.parts) >= 4 and root.parts[1] == "Volumes"
              and not any(forbidden(part) for part in root.parts[3:]),
              "请选择已挂载外盘内已有的专用目录")
        mount = Path(*root.parts[:3])
        if not mount.exists() or not mount.is_mount():
            raise Disconnected("未连接，已暂停")
        info = plistlib.loads(subprocess.check_output(
            ["/usr/sbin/diskutil", "info", "-plist", str(mount)], timeout=6, stderr=subprocess.DEVNULL))
        check(info.get("VolumeUUID") and info.get("MountPoint") == str(mount)
              and info.get("Internal") is False, "无法确认外置卷身份")
        st = mount.lstat()
        # A device number can be reused after unplugging. Tie short-lived approval
        # to this incarnation of the disk device as well as the persistent UUID.
        check(info.get("DeviceNode"), "无法确认外盘连接")
        node = os.stat(info["DeviceNode"])
        connection = f"{st.st_dev}:{node.st_ino}:{node.st_ctime_ns}"
        with directory(root, device=st.st_dev):
            return dict(uuid=info["VolumeUUID"], device=st.st_dev, connection=connection,
                        readonly=bool(info.get("ReadOnlyVolume") or info.get("ReadOnlyMedia")
                                      or not os.access(root, os.W_OK)), **self.capacity(root))

    def trash(self, path, expected):
        # Resolve a file reference in Finder's filesystem, then use Foundation's reversible
        # operation only. Never fall back to unlink or a cross-volume copy.
        script = """
        ObjC.import('Foundation')
        function run(args) {
          const fm = $.NSFileManager.defaultManager
          const url = $.NSURL.fileURLWithPath(args[0]).fileReferenceURL
          const attrs = fm.attributesOfItemAtPathError(url.path, null)
          if (!attrs || attrs.fileSystemFileNumber.toString() !== args[1] ||
              attrs.fileSystemNumber.toString() !== args[2] ||
              attrs.fileSize.toString() !== args[3] ||
              Math.abs(attrs.fileModificationDate.timeIntervalSince1970 - Number(args[4])) > 0.000001 ||
              !fm.trashItemAtURLResultingItemURLError(url, null, null)) throw Error('trash')
          return 'ok'
        }
        """
        st = file_stat(path, self.local_device)
        check(identity(st) == expected, "源文件已变化，已取消清理")
        result = subprocess.run(["/usr/bin/osascript", "-l", "JavaScript", "-e", script,
                                 str(path), str(st.st_ino), str(st.st_dev), str(st.st_size), str(st.st_mtime)],
                                timeout=30, capture_output=True)
        check(result.returncode == 0 and result.stdout.strip() == b"ok", "移到废纸篓失败，请检查系统权限")


def marker(root, device, create=False):
    with directory(root, device=device) as fd:
        if create:
            with os.fdopen(os.open(MARKER, CREATE, 0o600, dir_fd=fd), "wb") as f:
                f.write(str(uuid.uuid4()).encode())
                f.flush()
                os.fsync(f.fileno())
        st = os.stat(MARKER, dir_fd=fd, follow_symlinks=False)
        check(ordinary(st) and st.st_size == 36, "归档目录标记异常")
        with os.fdopen(os.open(MARKER, READ, dir_fd=fd), "rb") as f:
            return str(uuid.UUID(f.read(37).decode()))
