"""Extract only the Temurin files from the built-in MolVec catalogue."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import stat
import zipfile


def native(value):
    value = os.path.abspath(value)
    if os.name != "nt" or value.startswith("\\\\?\\"):
        return Path(value)
    return Path("\\\\?\\UNC\\" + value[2:] if value.startswith("\\\\") else "\\\\?\\" + value)


def ordinary_dir(path):
    if not path.is_dir() or path.is_symlink() or getattr(path, "is_junction", lambda: False)():
        raise ValueError("OCR archive path is not a private directory")


def extract(archive, destination, catalogue, byte_count):
    archive, destination, catalogue = map(native, (archive, destination, catalogue))
    manifest = json.loads(catalogue.read_text(encoding="utf-8"))
    expected = {name.removeprefix("runtime/"): spec for name, spec in manifest["files"].items()
                if name.startswith("runtime/")}
    folders = {str(parent) for name in expected for parent in PurePosixPath(name).parents} - {"."}
    ordinary_dir(destination)
    if any(destination.iterdir()):
        raise ValueError("OCR archive destination is not empty")
    info = archive.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size != byte_count:
        raise ValueError("OCR archive size or kind differs")
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != manifest["sources"]["runtimeArchiveSHA256"]:
            raise ValueError("OCR runtime archive SHA-256 differs")
        source.seek(0)
        with zipfile.ZipFile(source) as bundle:
            found, members = set(), {}
            for entry in bundle.infolist():
                name = entry.orig_filename.removesuffix("/")
                if not name or any(c in name for c in "\\:\0") or any(p in {"", ".", ".."} for p in name.split("/")):
                    raise ValueError("OCR archive has an unsafe member path")
                mode = entry.external_attr >> 16
                if (name.casefold() in found or entry.flag_bits & 1 or entry.external_attr & 0x400
                        or stat.S_IFMT(mode) not in (0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG)):
                    raise ValueError("OCR archive has duplicate or non-ordinary members")
                found.add(name.casefold())
                if entry.is_dir():
                    if name not in folders:
                        raise ValueError("OCR archive has an unapproved directory")
                elif name not in expected or expected[name]["bytes"] != entry.file_size:
                    raise ValueError("OCR archive has an unapproved file or length")
                else:
                    members[name] = entry
            if members.keys() != expected.keys():
                raise ValueError("OCR archive lacks required members")
            for name, entry in members.items():
                target = destination.joinpath(*name.split("/"))
                target.parent.mkdir(parents=True, exist_ok=True)
                for parent in target.parents:
                    ordinary_dir(parent)
                    if parent == destination:
                        break
                checksum, size = hashlib.sha256(), 0
                with bundle.open(entry) as reader, target.open("xb") as output:
                    while chunk := reader.read(1024 * 1024):
                        size += len(chunk)
                        if size > expected[name]["bytes"]:
                            raise ValueError("OCR archive expands beyond the approved length")
                        checksum.update(chunk)
                        output.write(chunk)
                if size != expected[name]["bytes"] or checksum.hexdigest() != expected[name]["sha256"]:
                    raise ValueError("OCR archive member SHA-256 differs")


if __name__ == "__main__":
    try:
        extract(*sys.argv[1:4], int(sys.argv[4]))
    except Exception as error:
        sys.stderr.write(str(error) + "\n")
        raise SystemExit(1)
