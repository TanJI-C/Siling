"""The DSH adapter for the personal Markdown checklist and public notes CLI."""

import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit, urlunsplit

LINK = r"\[((?:\\.|[^\]\\])+)\]\((?:<([^>]+)>|((?:[^()\s]|\([^()]*\))+))\)"
ROW = re.compile(r"^(\s*- \[)([ xX])(\] )" + LINK)
SECTIONS = re.compile(r"(?m)^## (.+?)\s*$")
DATE = re.compile(r"^### (\d{4}-\d{2}-\d{2})\s*$")
NOTE = re.compile(r"\[研究笔记\]\(<[^>]+/([^/>]+)\.md>\)")


def digest_text(value):
    return hashlib.sha256(value.encode()).hexdigest()


def section(text, name):
    headings = list(SECTIONS.finditer(text))
    for i, match in enumerate(headings):
        if match[1] == name:
            return match.end(), headings[i + 1].start() if i + 1 < len(headings) else len(text)
    raise ValueError("找不到章节「" + name + "」")


def title_text(value):
    if (
        not isinstance(value, str)
        or not value.strip()
        or len(value) > 500
        or "\n" in value
        or "\r" in value
    ):
        raise ValueError("请提供单行材料标题")
    return value.strip()


def label(value):
    return re.sub(r"([\\\[\]])", r"\\\1", value)


def url(value):
    if not value:
        return ""
    p = urlsplit(value)
    if p.scheme not in ("http", "https") or not p.hostname or re.search(r"[\s<>]", value):
        raise ValueError("无效的材料网址")
    return value


def identity(value):
    p = urlsplit(value)
    host = (p.hostname or "").lower().removeprefix("www.")
    if host in ("arxiv.org", "alphaxiv.org"):
        match = re.fullmatch(r"/(?:abs|pdf|html)/(.+?)(?:v\d+)?(?:\.pdf)?/?", unquote(p.path))
        if match:
            return "arxiv:" + match[1].casefold()
    if host in ("doi.org", "dx.doi.org"):
        return "doi:" + unquote(p.path).strip("/").casefold()
    return urlunsplit((p.scheme.lower(), p.netloc.lower(), p.path.rstrip("/"), p.query, ""))


def atomic(path, text, expected=None):
    # Recheck the original immediately before replacing, including manual edits.
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf8", newline="", dir=path.parent, delete=False
    ) as out:
        temporary = Path(out.name)
        out.write(text)
    try:
        if expected is not None and path.read_bytes() != expected.encode():
            raise ValueError("文件已在其他窗口修改，请刷新后重试")
        if path.exists():
            temporary.chmod(path.stat().st_mode & 0o777)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def relative_link(path, base):
    return quote(os.path.relpath(path, base), safe="/-._~")


def target_path(base, target):
    if urlsplit(target).scheme:
        return None
    path = (base / unquote(target)).resolve()
    if not path.is_relative_to(base.resolve()):
        return None
    return path


class ReadingQueue:
    def __init__(self, root):
        self.root = root.resolve()
        self.folder = self.root / "papers/待读"
        self.file = self.folder / "待读清单.md"

    def load(self):
        original = self.file.read_bytes().decode()
        start, end = section(original, "我的清单")
        rows, date = [], ""
        occurrences = {}
        for match in re.finditer(r"[^\r\n]+", original[start:end]):
            line = match[0]
            heading, row = DATE.match(line), ROW.match(line)
            if heading:
                date = heading[1]
            if not row:
                continue
            target = row[5] or row[6]
            name = re.sub(r"\\(.)", r"\1", row[4])
            note_ids = NOTE.findall(line)
            entry = {
                "id": digest_text(target)[:24],
                "title": name,
                "target": target,
                "done": row[2].lower() == "x",
                "date": date,
                "noteIds": note_ids,
                "line": line,
                "offset": start + match.start(),
                "linkEnd": row.end(),
                "check": row.start(2),
                "primary": [],
                "related": [],
                "paperTitle": name,
            }
            dossier = target_path(self.folder, target)
            if dossier and dossier.name == "条目.md" and dossier.is_file():
                text = dossier.read_text()
                h = re.search(r"(?m)^# (.+)$", text)
                if h:
                    entry["paperTitle"] = h[1].strip()
                for heading, key in [("主读材料", "primary"), ("关联材料", "related")]:
                    try:
                        a, b = section(text, heading)
                    except ValueError:
                        continue
                    for link in re.finditer(LINK, text[a:b]):
                        destination = link[2] or link[3]
                        entry[key].append(
                            {
                                "label": link[1],
                                "url": destination
                                if destination.startswith(("http://", "https://"))
                                else "",
                                "file": "" if urlsplit(destination).scheme else unquote(destination),
                            }
                        )
            elif target.startswith(("https://", "http://")):
                entry["primary"].append({"label": name, "url": target, "file": ""})
            ordinal = occurrences.get(target, 0)
            if ordinal:
                entry["id"] = digest_text(f"{target}\0{ordinal}")[:24]
            occurrences[target] = ordinal + 1
            rows.append(entry)
        return original, rows

    @staticmethod
    def public(row):
        return {k: v for k, v in row.items() if k not in ("offset", "line", "check", "linkEnd")}

    def list(self):
        _, rows = self.load()
        return [self.public(row) for row in rows]

    def material(self, q):
        kinds = ("primary", "related")
        if q.get("group") not in kinds or not isinstance(q.get("index"), int) or q["index"] < 0:
            raise ValueError("无效的材料定位")
        row = next((r for r in self.list() if r["id"] == q["id"]), None)
        if not row or q["index"] >= len(row[q["group"]]):
            raise ValueError("材料已变化，请刷新清单")
        file = row[q["group"]][q["index"]]["file"]
        dossier = target_path(self.folder, row["target"])
        if not dossier or not file:
            raise ValueError("没有本地附件")
        path = (dossier.parent / file).resolve(strict=True)
        roots = (
            "papers",
            "docs",
            "具身学习日志",
            "普通笔记",
            "data/processed/documents",
            "data/output/readings",
            "data/user/notes/attachments",
        )
        if not path.is_file() or not any(path.is_relative_to(self.root / r) for r in roots):
            raise ValueError("此文件不在可浏览的资料目录")
        return str(path)

    def replace(self, original, row, line):
        idx = row["offset"]
        if line != row["line"]:
            atomic(
                self.file,
                original[:idx] + line + original[idx + len(row["line"]) :],
                original,
            )

    def mark(self, row_id, done, note=None):
        if not isinstance(done, bool):
            raise TypeError("已读状态无效")
        original, rows = self.load()
        matches = [r for r in rows if r["id"] == row_id]
        if len(matches) != 1:
            raise ValueError("清单条目已变化或目标重复，请核对原清单")
        row, today = matches[0], datetime.date.today().isoformat()
        line = row["line"]
        if row["done"] != done:
            i = row["check"]
            line = line[:i] + ("x" if done else " ") + line[i + 1 :]
            line = re.sub(r" · 读完于 \d{4}-\d{2}-\d{2}(?=\s|$)", "", line)
            if done:
                line += " · 读完于 " + today
        if note and note not in row["noteIds"]:
            view = self.root / "data/user/notes/views" / (note + ".md")
            line += " · [研究笔记](<" + relative_link(view, self.folder) + ">)"
        self.replace(original, row, line)
        return {"id": row_id, "done": done}

    def matching(self, rows, title, link, files=()):
        def normalized(t):
            return " ".join(t.casefold().split())

        key = identity(link) if link else None
        hits = []
        for row in rows:
            urls = {identity(x["url"]) for x in row["primary"] if x["url"]}
            dossier = target_path(self.folder, row["target"])
            primary_files = (
                {(dossier.parent / x["file"]).resolve() for x in row["primary"] if x["file"]}
                if dossier
                else set()
            )
            same_title = normalized(title) in {normalized(row[k]) for k in ("title", "paperTitle")}
            if key in urls or (primary_files & set(files)) or (same_title and (not key or not urls)):
                hits.append(row)
        if len(hits) > 1:
            raise ValueError("有多个匹配的主读材料，请提供更具体的论文链接或修正重复项")
        return hits[0] if hits else None

    def files(self, supplied):
        results = []
        for value in supplied:
            path = Path(value["path"]).resolve(strict=True)
            if not path.is_file():
                raise ValueError("材料必须是文件")
            results.append((path, Path(value.get("name") or path.name).name))
        return results

    def archive(self, source, name, folder):
        # Stable corpus sources keep their original paths. Uploads and temporary external files get a copy.
        if source.is_relative_to(self.root) and not any(
            source.is_relative_to(self.root / d) for d in ("data/runtime", "data/tmp")
        ):
            return source
        folder.mkdir(parents=True, exist_ok=True)
        if not folder.resolve().is_relative_to(self.root):
            raise ValueError("附件目录已指向 Library 外部")
        name = re.sub(r"[\x00-\x1f/\\]", "_", name).strip(". ")[:145] or "attachment"
        with source.open("rb") as data:
            digest = hashlib.file_digest(data, "sha256").hexdigest()
        dest = folder / name

        def identical(p):
            if p.is_symlink():
                raise ValueError("附件目标是符号链接")
            with p.open("rb") as stream:
                return hashlib.file_digest(stream, "sha256").hexdigest() == digest

        if dest.exists() and not identical(dest):
            dest = dest.with_name(dest.stem + "-" + digest[:12] + dest.suffix)
        if dest.exists():
            if not identical(dest):
                raise ValueError("附件名已占用")
            return dest
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as out:
            temp = Path(out.name)
            try:
                with source.open("rb") as data:
                    shutil.copyfileobj(data, out)
                out.flush()
                os.link(temp, dest)
            finally:
                temp.unlink(missing_ok=True)
        return dest

    def add(self, q):
        original, rows = self.load()
        title, link, files = (
            title_text(q["title"]),
            url(q.get("url")),
            self.files(q.get("files", [])),
        )
        if not link and not files:
            raise ValueError("每个事项至少需要一个链接或附件")
        row = self.matching(rows, title, link, [p for p, _ in files])
        related = [
            (title_text(x["title"]), url(x.get("url")), self.files(x.get("files", [])))
            for x in q.get("related", [])
        ]
        if any(not u and not docs for _, u, docs in related):
            raise ValueError("每份关联材料需要链接或文件")
        if row and not files and not related:
            return {"id": row["id"], "title": row["title"], "status": "已在清单"}
        target = link
        if files or related:
            if row and row["target"].startswith(("http://", "https://")):
                link = row["target"]
            slug = re.sub(r"[^\w.-]+", "-", title, flags=re.UNICODE).strip(".-")[:48] or "item"
            seed = identity(link) if link else title.casefold()
            entry = (target_path(self.folder, row["target"]) if row else None) or self.folder / "事项" / (
                slug + "-" + digest_text(seed)[:10]
            ) / "条目.md"
            if (
                entry.name != "条目.md"
                or not entry.resolve().is_relative_to((self.folder / "事项").resolve())
                or not entry.resolve().is_relative_to(self.root)
                or entry.is_symlink()
            ):
                raise ValueError("无法安全更新事项目录")
            entry.parent.mkdir(parents=True, exist_ok=True)
            before = entry.read_bytes().decode() if entry.exists() else None
            text = before if before is not None else "# " + title + "\n\n## 主读材料\n\n"
            main = ([f"- [原文](<{link}>)"] if link else []) + [
                f"- [{label(name)}](<{relative_link(self.archive(p, name, entry.parent / '附件'), entry.parent)}>)"
                for p, name in files
            ]
            related_lines = []
            for t, u, docs in related:
                if u:
                    related_lines.append(f"- [{label(t)}](<{u}>)")
                for path, name in docs:
                    stored = self.archive(path, name, entry.parent / "附件")
                    related_lines.append(
                        f"- [{label(t)} · {label(name)}](<{relative_link(stored, entry.parent)}>)"
                    )
            for heading, lines in [("主读材料", main), ("关联材料", related_lines)]:
                if not lines:
                    continue
                if "## " + heading not in text:
                    text = text.rstrip() + "\n\n## " + heading + "\n\n"
                a, b = section(text, heading)
                links = {unquote(m[2] or m[3]) for m in re.finditer(LINK, text[a:b])}
                for item in lines:
                    dest = unquote(re.search(LINK, item)[2])
                    if dest not in links:
                        text = text[:b].rstrip() + "\n" + item + "\n\n" + text[b:]
                        links.add(dest)
                        _, b = section(text, heading)
            if text != before:
                atomic(entry, text, before)
            target = os.path.relpath(entry, self.folder)
        markdown = "[" + label(row["title"] if row else title) + "](<" + target + ">)"
        if row:
            if target != row["target"]:
                self.replace(
                    original,
                    row,
                    row["line"][: row["check"] + 3] + markdown + row["line"][row["linkEnd"] :],
                )
        else:
            today = datetime.date.today().isoformat()
            a, b = section(original, "我的清单")
            content = original[a:b]
            heading = re.search(r"(?m)^### " + today + r"[ \t]*\r?$", content)
            if heading:
                pos = a + heading.end()
                insert = "\n\n- [ ] " + markdown
            else:
                first = re.search(r"(?m)^### ", content)
                pos = a + first.start() if first else b
                insert = "\n### " + today + "\n\n- [ ] " + markdown + "\n\n"
            atomic(self.file, original[:pos] + insert + original[pos:], original)
        return {"id": digest_text(target)[:24], "title": title, "status": "已整理"}

    def organize(self, q):
        title, link = title_text(q["title"]), url(q.get("url"))
        files = self.files(q.get("files", []))
        body = q.get("body", "")
        if not isinstance(body, str) or not body.strip():
            raise ValueError("请提供保留用户原意的阅读笔记正文")
        _, rows = self.load()
        matched = self.matching(rows, title, link, [p for p, _ in files])
        paper_id = q.get("paperId") or ""
        if not (link or paper_id or matched or files):
            raise ValueError("请核对论文来源或文件")
        folder = (
            self.root / "data/user/notes/attachments" / digest_text(identity(link) if link else title)[:20]
        )
        sources = [
            {"kind": "file", "path": str(self.archive(p, name, folder)), "label": name} for p, name in files
        ]
        if link:
            sources.append({"kind": "url", "url": link, "label": title})
        if matched:
            target = target_path(self.folder, matched["target"])
            if target:
                sources.append({"kind": "file", "path": str(target), "label": matched["title"]})
            elif not link:
                sources.append({"kind": "url", "url": matched["target"], "label": matched["title"]})
        fields = {
            "title": title,
            "body": body,
            "type": "paper",
            "state": "organized",
            "sources": sources,
            "paper_ids": [paper_id] if paper_id else [],
            "authorship": "agent_assisted",
            "origin": {"channel": "dsh-siling"},
        }
        # arXiv identifiers in Library use the canonical arxiv:<id> form. Let the
        # notes CLI validate the candidate against its own catalog in the same DB.
        primary_urls = ([link] if link else []) + (
            [v["url"] for v in matched["primary"] if v["url"]] if matched else []
        )
        candidates = {identity(v) for v in primary_urls if identity(v).startswith("arxiv:")}
        inferred = q.get("indexedPaperId") or (next(iter(candidates)) if len(candidates) == 1 else None)
        if not paper_id and inferred:
            fields["paper_ids"] = [inferred]

        def _backend_pythonpath() -> str:
            candidates = [self.root / "services/library-api", self.root / "code"]
            code_root_env = os.environ.get("SILING_CODE_ROOT", "").strip()
            if code_root_env:
                base = Path(code_root_env).expanduser().resolve()
                candidates.extend([base / "services/library-api", base / "code"])
            for parent in Path(__file__).resolve().parents:
                candidates.extend([parent / "services/library-api", parent / "code"])
            for cand in candidates:
                if (cand / "backend").is_dir():
                    return str(cand)
            return str(self.root / "code")

        # Commit the note before changing a checkbox. A retry can replay the CLI receipt.
        def create():
            request = "dsh-paper-" + digest_text(json.dumps(fields, sort_keys=True))
            result = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "backend.cli",
                    "--db",
                    str(self.root / "data/runtime/siling.db"),
                    "notes",
                    "--notes-dir",
                    str(self.root / "data/user/notes"),
                    "create",
                    "--file",
                    "-",
                    "--request-id",
                    request,
                ],
                cwd=self.root,
                env={**os.environ, "PYTHONPATH": _backend_pythonpath(), "SILING_HOME": str(self.root)},
                input=json.dumps(fields),
                capture_output=True,
                check=False,
                text=True,
            )
            try:
                return json.loads(result.stdout)
            except ValueError:
                raise ValueError("笔记服务未返回结果，请检查 Library CLI")

        receipt = create()
        if (
            not receipt["ok"]
            and not paper_id
            and inferred
            and receipt["error"].get("code") == "unknown_paper"
        ):
            fields["paper_ids"] = []
            receipt = create()
        if not receipt["ok"]:
            raise ValueError(receipt["error"].get("message", "笔记保存失败"))
        note = receipt["data"]["note"]
        if matched:
            try:
                self.mark(matched["id"], True, note["note_id"])
            except (ValueError, OSError) as error:
                return {
                    "noteId": note["note_id"],
                    "title": title,
                    "matched": None,
                    "queueError": str(error),
                }
        return {
            "noteId": note["note_id"],
            "title": title,
            "matched": matched["title"] if matched else None,
            "viewError": receipt["data"].get("view_error"),
        }


def main():
    q = json.load(sys.stdin)
    queue = ReadingQueue(Path(sys.argv[1]))
    if q["op"] == "material":
        return queue.material(q)
    if q["op"] == "list":
        return queue.list()
    lock_dir = queue.root / "data/runtime/dsh-siling"
    lock_dir.mkdir(parents=True, exist_ok=True)
    with (lock_dir / "reading-queue.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if q["op"] == "mark":
            return queue.mark(q["id"], q["done"], q.get("noteId"))
        if q["op"] == "add":
            return queue.add(q)
        if q["op"] == "organize":
            return queue.organize(q)
        raise ValueError("未知待读操作")


if __name__ == "__main__":
    try:
        print(json.dumps({"data": main()}, ensure_ascii=False))
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
