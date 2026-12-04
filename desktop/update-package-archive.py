"""Read signed portable metadata and expand only the verified update inventory."""

import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import zipfile


MANIFEST = "runtime/provenance/update-manifest.json"
SIGNATURE = "runtime/provenance/update-manifest.sig"
MANIFEST_LIMIT = 32 * 1024 * 1024


def require(valid, message):
    if not valid:
        raise ValueError(message)


def ordinary_windows_path(path, directory):
    item = path.lstat()
    reparse_point = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    is_right_type = stat.S_ISDIR(item.st_mode) if directory else stat.S_ISREG(item.st_mode)
    require(is_right_type and not (getattr(item, "st_file_attributes", 0) & reparse_point),
            "更新准备目录包含链接或已被替换。")
    require(directory or item.st_nlink == 1, "更新准备文件为硬链接。")


def metadata_name(archive, path):
    expected = "/" + path
    candidates = [item for item in archive.infolist()
                  if item.filename == path or item.filename.endswith(expected)]
    require(len(candidates) == 1, "找不到唯一的官方更新清单和签名。")
    return candidates[0]


def member_type(item, directory):
    mode = stat.S_IFMT(item.external_attr >> 16)
    expected = stat.S_IFDIR if directory else stat.S_IFREG
    return (
        item.filename == item.orig_filename
        and mode in (0, expected)
        and not (item.external_attr & 0x400)
        and not (item.flag_bits & 1)
        and item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
    )


def metadata_bytes(archive, item, limit):
    require(member_type(item, False) and 0 < item.file_size <= limit,
            "更新清单或签名不是有效的文件。")
    with archive.open(item) as member:
        return member.read(limit + 1)


def read_metadata(archive):
    manifest = metadata_name(archive, MANIFEST)
    signature = metadata_name(archive, SIGNATURE)
    root = manifest.filename[:-len(MANIFEST)]
    require(root == "" or (
        root.count("/") == 1 and root.endswith("/") and root[:-1].startswith("Ester-Studio-v")
        and "\\" not in root and ":" not in root
    ), "更新 ZIP 的根目录无效。")
    require(signature.filename == root + SIGNATURE, "更新清单和签名不在同一目录。")
    return {
        "root": root,
        "manifest": base64.b64encode(metadata_bytes(archive, manifest, MANIFEST_LIMIT)).decode("ascii"),
        "signature": base64.b64encode(metadata_bytes(archive, signature, 88)).decode("ascii"),
    }


def expected_inventory(root, rows):
    files = {root + row["path"]: row for row in rows}
    dirs = set()
    for filename in files:
        parts = filename.split("/")
        for i in range(1, len(parts)):
            dirs.add("/".join(parts[:i]) + "/")
    return files, dirs


def prepare_member_inventory(archive, root, rows):
    files, dirs = expected_inventory(root, rows)
    seen = set()
    members = []
    for item in archive.infolist():
        name = item.filename
        require(name not in seen, "更新 ZIP 包含重复的文件或目录。")
        seen.add(name)
        if item.is_dir():
            require(name in dirs and item.file_size == 0 and member_type(item, True),
                    "更新 ZIP 含清单以外或无法安装的目录。")
            continue
        row = files.get(name)
        require(row is not None and item.file_size == row["bytes"] and member_type(item, False),
                "更新 ZIP 含清单以外或无法校验的文件。")
        members.append((item, row))
    require(len(members) == len(files), "更新 ZIP 缺少清单指定的文件。")
    # Verify the manifest and its signature again before opening payloads. The
    # user may have selected writable media and replaced the ZIP since preview.
    for name in (MANIFEST, SIGNATURE):
        item = archive.getinfo(root + name)
        row = files[root + name]
        content = metadata_bytes(archive, item, MANIFEST_LIMIT if name == MANIFEST else 88)
        require(hashlib.sha256(content).hexdigest() == row["sha256"], "更新 ZIP 的清单或签名已经变化。")
    return members


def extract_verified(archive, stage, proof):
    require(stage.is_absolute(), "更新准备目录需要绝对路径。")
    for ancestor in (stage, *stage.parents):
        ordinary_windows_path(ancestor, True)
    require(next(stage.iterdir(), None) is None, "更新准备目录已有内容。")
    members = prepare_member_inventory(archive, proof["zipRoot"], proof["files"])
    for item, row in members:
        destination = stage.joinpath(*row["path"].split("/"))
        require(stage in destination.parents, "更新文件超出准备目录。")
        folders = destination.parent.relative_to(stage).parts
        folder = stage
        for part in folders:
            folder = folder / part
            folder.mkdir(exist_ok=True)
            ordinary_windows_path(folder, True)
        digest = hashlib.sha256()
        count = 0
        with archive.open(item) as source, destination.open("xb") as output:
            while chunk := source.read(1024 * 1024):
                count += len(chunk)
                require(count <= row["bytes"], "更新文件大小超过清单。")
                digest.update(chunk)
                output.write(chunk)
        require(count == row["bytes"] and digest.hexdigest() == row["sha256"],
                f"更新文件校验未通过: {row['path']}")
    return {"members": len(members)}


def main():
    command, filename, *arguments = sys.argv[1:]
    with Path(filename).open("rb") as source, zipfile.ZipFile(source) as archive:
        if command == "read":
            print(json.dumps(read_metadata(archive)))
        elif command == "extract":
            proof = json.loads(sys.stdin.buffer.read().decode("utf-8"))
            print(json.dumps(extract_verified(archive, Path(arguments[0]), proof)))
        else:
            raise ValueError("无效的 ZIP 校验操作。")


if __name__ == "__main__":
    try:
        main()
    except OSError as error:
        message = "准备更新的磁盘空间不足。" if error.errno == 28 else "无法读取更新 ZIP 或写入准备目录。"
        print(message, file=sys.stderr)
        sys.exit(1)
    except (ValueError, RuntimeError, zipfile.BadZipFile, NotImplementedError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
