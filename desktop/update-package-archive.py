"""Read signed portable metadata and expand only the verified update inventory."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import zipfile

sys.path.insert(0, str(Path(__file__).absolute().parent / 'chemistry'))
from net_install import native_file, ordinary

MANIFEST = "runtime/provenance/update-manifest.json"
SIGNATURE = "runtime/provenance/update-manifest.sig"
MANIFEST_LIMIT = 32 * 1024 * 1024
ENVELOPE_LIMIT = ((MANIFEST_LIMIT + 2) // 3) * 4 + 2048


def require(valid, message):
    if not valid:
        raise ValueError(message)


def ordinary_windows_path(path, directory):
    try:
        item = ordinary(path, directory)
    except ValueError as error:
        raise ValueError("更新准备目录包含链接或已被替换。") from error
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


def prepare_member_inventory(archive, root, rows, legacy):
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
    for name in ((MANIFEST, SIGNATURE) if legacy else ()):
        item = archive.getinfo(root + name)
        row = files[root + name]
        content = metadata_bytes(archive, item, MANIFEST_LIMIT if name == MANIFEST else 88)
        require(hashlib.sha256(content).hexdigest() == row["sha256"], "更新 ZIP 的清单或签名已经变化。")
    return members


def extract_verified(archive, stage, proof, legacy=True):
    require(stage.is_absolute(), "更新准备目录需要绝对路径。")
    stage = native_file(stage)
    for ancestor in (stage, *stage.parents):
        ordinary_windows_path(ancestor, True)
    if legacy:
        require(next(stage.iterdir(), None) is None, "更新准备目录已有内容。")
    members = prepare_member_inventory(archive, proof["zipRoot"], proof["files"], legacy)
    for item, row in members:
        destination = stage.joinpath(*row["path"].split("/"))
        require(stage in destination.parents, "更新文件超出准备目录。")
        folders = destination.parent.relative_to(stage).parts
        folder = stage
        for part in folders:
            folder = folder / part
            folder.mkdir(exist_ok=True)
            ordinary_windows_path(folder, True)
        extract_member(archive, item, destination, row)
    return {"members": len(members)}


def extract_member(archive, item, destination, row):
    digest = hashlib.sha256()
    count = 0
    with archive.open(item) as source, native_file(destination).open("xb") as output:
        while chunk := source.read(1024 * 1024):
            count += len(chunk)
            require(count <= row["bytes"], "更新文件大小超过清单。")
            digest.update(chunk)
            output.write(chunk)
    require(count == row["bytes"] and digest.hexdigest() == row["sha256"],
            f"更新文件校验未通过: {item.filename}")


def offline_inventory(archive):
    members = {}
    for item in archive.infolist():
        name = item.filename
        require(name and "/" not in name and "\\" not in name and ":" not in name
                and name.lower() not in members and member_type(item, False),
                "离线分层包包含无效或重复成员。")
        members[name.lower()] = item
    require("update.json" in members and members["update.json"].filename == "update.json",
            "离线分层包缺少根目录 update.json 签名清单。")
    return members


def extract_offline_layer(archive, destination, proof):
    members = offline_inventory(archive)
    require(all(item.filename in proof["assets"] or item.filename == "update.json" for item in members.values()),
            "离线分层包包含未签名的成员。")
    envelope = metadata_bytes(archive, members["update.json"], ENVELOPE_LIMIT)
    require(hashlib.sha256(envelope).hexdigest() == proof["envelopeSha256"], "离线分层包的清单已变化。")
    row = proof["layer"]
    item = members.get(row["asset"].lower())
    require(item is not None and item.filename == row["asset"] and item.file_size == row["bytes"],
            "离线分层包缺少当前安装所需的更新层。")
    require(destination.is_absolute(), "更新准备目录需要绝对路径。")
    for ancestor in destination.parents:
        ordinary_windows_path(ancestor, True)
    extract_member(archive, item, destination, row)
    return {"members": 1}


def main():
    command, filename, *arguments = sys.argv[1:]
    with native_file(filename).open("rb") as source, zipfile.ZipFile(source) as archive:
        if command == "read":
            print(json.dumps(read_metadata(archive)))
        elif command == "extract":
            proof = json.loads(sys.stdin.buffer.read().decode("utf-8"))
            print(json.dumps(extract_verified(archive, Path(arguments[0]), proof)))
        elif command == "extract-layer":
            proof = json.loads(sys.stdin.buffer.read().decode("utf-8"))
            print(json.dumps(extract_verified(archive, Path(arguments[0]), proof, legacy=False)))
        elif command == "read-offline":
            members = offline_inventory(archive)
            envelope = metadata_bytes(archive, members["update.json"], ENVELOPE_LIMIT)
            inventory = [{"name": item.filename, "size": item.file_size}
                         for name, item in members.items() if name != "update.json"]
            print(json.dumps({"envelope": base64.b64encode(envelope).decode("ascii"), "inventory": inventory}))
        elif command == "extract-offline-layer":
            proof = json.loads(sys.stdin.buffer.read().decode("utf-8"))
            print(json.dumps(extract_offline_layer(archive, Path(arguments[0]), proof)))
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
