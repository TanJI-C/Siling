#!/usr/bin/env python3
"""Inventory Word drawing and attachment relationships; stage original bytes for reading."""
import argparse
import json
import posixpath
import re
import shutil
from collections import defaultdict
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

ASSET_DIRS = ("word/media/", "word/embeddings/", "word/charts/", "word/diagrams/")
REL_TYPES = {
    "image", "chart", "chartEx", "oleObject", "package", "aFChunk", "audio", "video",
    "diagramData", "diagramLayout", "diagramQuickStyle", "diagramColors", "diagramDrawing",
}
REL_NS = {
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
}
WORD_NS = {
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
}


def xml_name(qname):
    namespace, _, name = qname.rpartition("}")
    return namespace.lstrip("{"), name


def anchors(package, owner, wanted, issues):
    """Index references by relationship ID and Word paragraph (including table cells)."""
    hits = defaultdict(list)
    paragraph_count = 0

    def walk(element, paragraph):
        nonlocal paragraph_count
        namespace, tag = xml_name(element.tag)
        if tag == "p" and namespace in WORD_NS:
            paragraph_count += 1
            paragraph = paragraph_count
        for key, value in element.attrib.items():
            ns, attr = xml_name(key)
            if value in wanted and (ns in REL_NS or (ns == "urn:schemas-microsoft-com:office:office" and attr == "relid")):
                hits[value].append({"element": tag, "paragraph": paragraph})
        for child in element:
            walk(child, paragraph)

    try:
        walk(ET.fromstring(package.read(owner)), None)
    except (ET.ParseError, KeyError) as exc:
        issues.append(f"{owner}: {exc}")
    return hits


def inspect(package, output):
    members = {item.filename for item in package.infolist() if not item.is_dir()}
    parts = {name for name in members if name.startswith(ASSET_DIRS) and "/_rels/" not in name}
    relationships = []
    issues = []
    for name in sorted(members):
        if "/_rels/" not in name or not name.endswith(".rels"):
            continue
        parent, tail = name.rsplit("/_rels/", 1)
        owner = posixpath.join(parent, tail[:-5])
        try:
            definitions = ET.fromstring(package.read(name))
        except ET.ParseError as exc:
            issues.append(f"{name}: {exc}")
            continue
        related = []
        for rel in definitions:
            target = rel.get("Target", "")
            kind = rel.get("Type", "").rsplit("/", 1)[-1]
            external = rel.get("TargetMode", "").lower() == "external"
            part = None
            if not external and target:
                path = target.split("#", 1)[0]
                part = posixpath.normpath(posixpath.join(posixpath.dirname(owner), path)).lstrip("/")
                if part not in members:
                    part = unquote(part)
            if kind not in REL_TYPES and part not in parts:
                continue
            if part in members:
                parts.add(part)
            elif not external:
                issues.append(f"{owner} {rel.get('Id')}: missing target {target}")
            related.append(dict(owner=owner, id=rel.get("Id"), kind=kind, target=target,
                                external=external, part=part))
        if related:
            locations = anchors(package, owner, {entry["id"] for entry in related}, issues)
            for entry in related:
                entry["anchors"] = locations[entry["id"]]
            relationships.extend(related)

    staged = {}
    for number, part in enumerate(sorted(parts), 1):
        # Never use a package path as an output path.
        leaf = re.sub(r"[^\w. -]", "_", posixpath.basename(part))
        filename = f"{number:04d}-{leaf}"
        with package.open(part) as source, (output / filename).open("xb") as dest:
            shutil.copyfileobj(source, dest)
        staged[part] = filename
    return dict(parts=staged, relationships=relationships, issues=issues)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("docx", type=Path)
    parser.add_argument("new_staging_directory", type=Path)
    args = parser.parse_args()
    try:
        with ZipFile(args.docx) as package:
            if "word/document.xml" not in package.namelist():
                parser.exit(1, "Word main part word/document.xml was not found; inspect this file separately.\n")
            output = args.new_staging_directory
            output.mkdir(parents=True, exist_ok=False)
            result = inspect(package, output)
        inventory = output / "inventory.json"
        result["source"] = args.docx.name
        inventory.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"{inventory} ({len(result['parts'])} parts, {len(result['issues'])} reported issues)")
    except (BadZipFile, OSError, RuntimeError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
