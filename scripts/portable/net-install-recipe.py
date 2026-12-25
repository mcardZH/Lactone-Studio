"""Derive the portable NET installation recipe from a verified portable manifest.

Match installed paths and digests to the publishers' Windows wheels. Generated
bytecode, installer metadata and nested download copies are not runtime inputs.
"""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from email.parser import BytesHeaderParser
import hashlib
import html
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import quote, unquote
from urllib.request import Request, urlopen
import zipfile


NET = "runtime/resources/net/"
TORCH_INDEX = "https://download.pytorch.org/whl/cu128/torch/"
TORCH_CUDA_VERSION = "2.10.0+cu128"
TORCH_CPU_VERSION = "2.10.0+cpu"
TORCH_CPU_ARCHIVE = f"torch-{TORCH_CPU_VERSION}"
TORCH_CPU_SOURCE = {
    "url": "https://download-r2.pytorch.org/whl/cpu/torch-2.10.0%2Bcpu-cp312-cp312-win_amd64.whl",
    "sha256": "21cb5436978ef47c823b7a813ff0f8c2892e266cfe0f1d944879b5fba81bf4e1",
    "bytes": 113671330,
}
WARP_CPU_ARCHIVE = "warp-lang-1.19.0-cpu-py312"
WARP_CPU_SOURCE = {
    "url": "https://conda.anaconda.org/conda-forge/win-64/warp-lang-1.19.0-cpu_py312h9d924d1_1.conda",
    "sha256": "487826452c524c581d13266b87d9f73ac7032ddc9cbf28cb1b155abec1164321",
    "bytes": 32125057,
    "format": "conda-zstd",
    "payload": {"offset": 191, "bytes": 32048189, "tarBytes": 102489088},
}
FAMILIES = ("aimnet", "orb", "pet", "solvent")
COMPACT = "solvent/anysolv/models/model_compact.pt"
D3_TABLE = "aimnet/aimnet/dftd3_data.pt"
D3_LIBRARY = "runtime/resources/chemistry/_internal/libs-dftd3-1.dll"
OPS_PACKAGE = "nvalchemi-toolkit-ops"
OPS_VERSION = "0.5.0"
OPS_ARCHIVE = f"{OPS_PACKAGE}-{OPS_VERSION}"
OPS_COMPATIBILITY = {
    "orb-models": ("orb", "orb_models-0.7.0.dist-info/METADATA"),
    "upet": ("pet", "upet-0.3.1.dist-info/METADATA"),
}
SOLVENT_DEPENDENCIES = {
    "filelock": "4.2.10", "fsspec": "2026.9.0", "jinja2": "3.1.6", "markupsafe": "3.0.4",
    "mpmath": "1.3.0", "networkx": "3.7", "numpy": "2.5.4", "sympy": "1.14.0",
    "typing-extensions": "4.16.0",
}
SOURCE_DISTRIBUTIONS = {("python-hostlist", "2.3.0"), ("antlr4-python3-runtime", "4.9.3")}
# The product supplies local, catalog-verified checkpoints and only runs
# inference. These releases belong to training, CLI or optional data/transfer paths.
NON_INFERENCE_ARCHIVES = {
    "annotated-doc-0.0.6", "asciitree-1.0.0", "configargparse-1.9.0",
    "fasteners-0.20", "gitdb-4.0.12", "gitpython-3.2.1", "hf-xet-1.8.0",
    "numcodecs-0.15.2", "pip-25.0.1", "prettytable-3.18.0",
    "pyarrow-26.0.1", "shellingham-1.5.4", "smmap-5.0.3", "torchani-2.10.0",
    "typer-0.29.1", "wcwidth-0.9.4", "zarr-2.18.7",
}
WEIGHT_URLS = {
    "aimnet2": "https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2/aimnet2_wb97m_d3_0.pt",
    "aimnet2-nse": "https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2NSE/aimnet2nse_wb97m_0.pt",
    "aimnet2-rxn": "https://storage.googleapis.com/aimnetcentral/aimnet2v2/AIMNet2rxn/aimnet2_rxn_0.pt",
    "orbmol-v2": "https://huggingface.co/Orbital-Materials/orbmol-v2/resolve/525a046f7959a6f61730c3ba9cd3afe24c4b1af9/orbmol-v2-teqabfhg-20260523.ckpt?download=true",
    "orb-v3-omat": "https://orbitalmaterials-public-models.s3.us-west-1.amazonaws.com/forcefields/orb-v3/orb-v3-conservative-inf-omat-20250404.ckpt",
    "pet-mad-1.6-xs": "https://huggingface.co/lab-cosmo/upet/resolve/c6c1b881df213680ea946953510f6d4ae5ea43c7/models/pet-mad-xs-v1.6.0.ckpt?download=true",
}
WEIGHT_FALLBACK_URLS = {
    "orbmol-v2": [
        "https://orbitalmaterials-public-models.s3.us-west-1.amazonaws.com/forcefields/orbmol-v2-teqabfhg-20260523.ckpt",
    ],
}


def open_source(url, headers=None, method=None):
    req = Request(url, headers={"User-Agent": "Ester-Studio-release-verification/1", **(headers or {})},
                  method=method)
    return urlopen(req, timeout=35)


def retrieve_json(url):
    with open_source(url) as response:
        return json.load(response)


class RemoteWheel:
    """Seek over a large wheel with byte ranges and cache the directory reads."""

    def __init__(self, wheel):
        self.url = wheel["url"]
        self.size = wheel["bytes"]
        self.pos = 0
        self.blocks = {}

    def seek(self, offset, whence=io.SEEK_SET):
        bases = {io.SEEK_SET: 0, io.SEEK_CUR: self.pos, io.SEEK_END: self.size}
        self.pos = bases[whence] + offset
        if self.pos < 0:
            raise OSError("negative seek")
        return self.pos

    def tell(self):
        return self.pos

    def seekable(self):
        return True

    def read(self, length=-1):
        if length < 0:
            length = self.size - self.pos
        first = self.pos
        end = min(self.pos + length, self.size)
        if end <= first:
            return b""
        block_size = 1024 * 1024
        output = bytearray()
        while self.pos < end:
            start = self.pos // block_size * block_size
            stop = min(start + block_size, self.size)
            if start not in self.blocks:
                headers = {"Range": f"bytes={start}-{stop - 1}"}
                with open_source(self.url, headers) as response:
                    expected = f"bytes {start}-{stop - 1}/{self.size}"
                    if response.status != 206 or response.headers.get("Content-Range") != expected:
                        raise ValueError(f"Wheel server returned a different byte range for {self.url}")
                    data = response.read(stop - start + 1)
                if len(data) != stop - start:
                    raise ValueError(f"Incomplete wheel range for {self.url}")
                self.blocks[start] = data
            block = self.blocks[start]
            next_pos = min(end, stop)
            output.extend(block[self.pos - start:next_pos - start])
            self.pos = next_pos
        return bytes(output)


def wheel_rank(filename):
    if not filename.endswith(".whl"):
        return 0
    python, abi, platform = filename[:-4].rsplit("-", 3)[-3:]
    if platform == "win_amd64":
        if (python, abi) == ("cp312", "cp312"):
            return 50
        stable = re.fullmatch(r"cp3(\d+)", python)
        if abi == "abi3" and stable and 2 <= int(stable[1]) <= 12:
            return 25 + int(stable[1])
        supported = any(tag == "py3" or re.fullmatch(r"py3(?:[2-9]|1[0-2])", tag)
                        for tag in python.split("."))
        if abi == "none" and supported:
            return 15
    if platform == "any" and abi == "none" and (
        "py3" in python.split(".") or "py312" in python.split(".")
    ):
        return 10
    return 0


def wheel_sources(name, version):
    if name.lower() == 'warp-lang' and version == WARP_CU12_VERSION:
        return [{'url': WARP_CU12_URL, 'sha256': WARP_CU12_SHA256, 'bytes': WARP_CU12_BYTES}]
    if name.lower() == "torch":
        filename = f"torch-{version}-cp312-cp312-win_amd64.whl"
        with open_source(TORCH_INDEX) as index:
            links = re.findall(r'href="([^"]+)"', index.read().decode())
        url, digest = next(
            html.unescape(link).rsplit("#sha256=", 1)
            for link in links if unquote(link.split("#", 1)[0]).endswith("/" + filename)
        )
        with open_source(url, method="HEAD") as response:
            return [{"url": url, "sha256": digest, "bytes": int(response.headers["Content-Length"])}]
    release = retrieve_json(f"https://pypi.org/pypi/{quote(name)}/{quote(version)}/json")
    choices = sorted((row for row in release["urls"] if wheel_rank(row["filename"])),
                     key=lambda row: (-wheel_rank(row["filename"]), row["filename"]))
    if not choices:
        if (name, version) in SOURCE_DISTRIBUTIONS:
            source = next(row for row in release["urls"] if row["packagetype"] == "sdist")
            return [{"url": source["url"], "sha256": source["digests"]["sha256"],
                     "bytes": source["size"], "format": "tar.gz", "package": name}]
        raise ValueError(f"No CPython 3.12 Windows wheel for {name} {version}")
    return [{"url": row["url"], "sha256": row["digests"]["sha256"], "bytes": row["size"]} for row in choices]


def wheel_target(path):
    fields = path.split("/", 2)
    if fields[0].endswith(".data"):
        if len(fields) < 3:
            return None
        if fields[1] in ("purelib", "platlib"):
            return fields[2]
        if fields[1] == "scripts":
            return "scripts/" + fields[2]
        return None
    return path


def wheel_rows(source):
    if source["bytes"] <= 16_000_000:
        with open_source(source["url"]) as response:
            payload = response.read(source["bytes"] + 1)
        if len(payload) != source["bytes"] or hashlib.sha256(payload).hexdigest() != source["sha256"]:
            raise ValueError(f"Wheel download identity changed for {source['url']}")
        reader = io.BytesIO(payload)
    else:
        reader = RemoteWheel(source)
    return archive_rows(reader, source)


def archive_rows(reader, source):
    if source.get("format") == "tar.gz":
        with tarfile.open(fileobj=reader, mode="r:gz") as source_archive:
            targets = {
                "hostlist.py": "hostlist.py",
                "COPYING": "python_hostlist-2.3.0.dist-info/licenses/COPYING",
                "PKG-INFO": "python_hostlist-2.3.0.dist-info/METADATA",
            }
            rows = []
            for item in source_archive:
                parts = item.name.split("/")
                if not item.isfile():
                    continue
                if source.get("package") == "antlr4-python3-runtime":
                    target = "/".join(parts[2:]) if parts[1:3] == ["src", "antlr4"] else None
                    if parts[1:] == ["bin", "pygrun"]:
                        target = "bin/pygrun"
                else:
                    target = targets.get(parts[1]) if len(parts) == 2 else None
                if not target:
                    continue
                with source_archive.extractfile(item) as stream:
                    data = stream.read()
                rows.append([target, hashlib.sha256(data).hexdigest(), len(data), item.name])
            return rows
    with zipfile.ZipFile(reader) as archive:
        records = [name for name in archive.namelist() if name.count("/") == 1 and
                   name.endswith(".dist-info/RECORD")]
        if len(records) != 1:
            raise ValueError(f"Unexpected wheel RECORD in {source['url']}")
        table = csv.reader(io.StringIO(archive.read(records[0]).decode("utf-8")))
        rows = []
        for member, recorded_hash, size in table:
            target = wheel_target(member)
            if not target or member == records[0] or not recorded_hash.startswith("sha256="):
                continue
            digest = recorded_hash.removeprefix("sha256=")
            digest = base64.urlsafe_b64decode(digest + "=" * (-len(digest) % 4)).hex()
            info = archive.getinfo(member)
            if int(size) != info.file_size:
                raise ValueError(f"Wheel member size disagrees with RECORD for {member}")
            rows.append([target, digest, info.file_size, member])
        return rows


def source_records(name, version, cache):
    cache_file = cache / f"{name.lower()}-{version}.json"
    if cache_file.exists():
        return json.loads(cache_file.read_text(encoding="utf-8"))
    source = wheel_sources(name, version)[0]
    result = {"source": source, "rows": wheel_rows(source)}
    cache_file.write_text(json.dumps(result, separators=(",", ":")) + "\n", encoding="utf-8")
    return result


def generated(path):
    leaf = path.rsplit("/", 1)[-1]
    return (
        "/__pycache__/" in "/" + path
        or leaf.endswith((".pyc", ".whl"))
        or (".dist-info/" in path and leaf in {"INSTALLER", "REQUESTED", "RECORD", "direct_url.json"})
        or path in {"python_hostlist-2.3.0.dist-info/WHEEL", "python_hostlist-2.3.0.dist-info/top_level.txt",
                    "python_hostlist-2.3.0.dist-info/METADATA", "antlr4_python3_runtime-4.9.3.dist-info/WHEEL",
                    "antlr4_python3_runtime-4.9.3.dist-info/top_level.txt",
                    "antlr4_python3_runtime-4.9.3.dist-info/METADATA"}
        or (path.startswith(("scripts/", "bin/")) and leaf.endswith(".exe"))
        or path == "bin/pygrun"
    )


def actual_packages(manifest, catalog):
    lanes = {lane: set() for lane in ("common", *FAMILIES)}
    for row in manifest["files"]:
        path = row["path"]
        if not path.startswith(NET):
            continue
        lane, _, leaf = path.removeprefix(NET).partition("/")
        match = re.fullmatch(r"([^/]+)-([^/-]+)\.dist-info/METADATA", leaf)
        if lane not in lanes or not match:
            continue
        name = re.sub("[-_.]+", "-", match[1]).lower()
        lanes[lane].add((name, match[2]))
    if lanes["common"] != {("torch", "2.10.0+cu128")}:
        raise ValueError("Reference must contain the verified shared Torch 2.10.0+cu128 build")
    for asset in catalog["assets"].values():
        if asset["assetId"] not in WEIGHT_URLS and asset["distribution"] != "user":
            continue
        if (asset["package"], asset["runtimeVersion"]) not in lanes[asset["family"]]:
            raise ValueError(f"Installed provider differs from catalog for {asset['assetId']}")
    return lanes


def package_identity(portable, lane, metadata_path):
    real_file = portable / NET / lane / metadata_path
    with real_file.open("rb") as stream:
        metadata = BytesHeaderParser().parse(stream)
    license_name = str(metadata.get("License-Expression") or metadata.get("License") or "").strip()
    if not license_name or len(license_name) > 240 or "\n" in license_name:
        classifiers = [item.removeprefix("License :: ") for item in metadata.get_all("Classifier", [])
                       if item.startswith("License :: ")]
        license_name = " | ".join(classifiers) or None
    return {"package": metadata["Name"], "version": metadata["Version"],
            "license": license_name, "metadataPath": f"{lane}/{metadata_path}",
            "licenseFiles": metadata.get_all("License-File", [])}


def shared_ops_compatibility(portable):
    providers = {}
    for name, (lane, file) in OPS_COMPATIBILITY.items():
        with (portable / NET / lane / file).open("rb") as stream:
            metadata = BytesHeaderParser().parse(stream)
        requirement = next(item for item in metadata.get_all("Requires-Dist", [])
                           if item.startswith(OPS_PACKAGE))
        providers[name] = {"version": metadata["Version"], "upstreamRequirement": requirement}
    return providers


def assemble(portable, manifest, runtime, catalog, lanes, records):
    solvent_pairs = set(SOLVENT_DEPENDENCIES.items())
    if not solvent_pairs <= lanes["aimnet"]:
        raise ValueError("The reference is missing a shared AnySolv/Torch dependency")
    lookup = {}
    for lane, requirements in {**lanes, "solvent-dependencies": solvent_pairs}.items():
        keys = {}
        for name, version in sorted(requirements):
            record = records[(name, version)]
            archive_id = f"{name.lower()}-{version}"
            for path, digest, size, member in record["rows"]:
                keys[(path, digest, size)] = (archive_id, record["source"], member)
        lookup[lane] = keys
    identities = {}
    archives = {}
    dependencies = defaultdict(set)
    missing = defaultdict(list)
    for row in manifest["files"]:
        if not row["path"].startswith(NET):
            continue
        target = row["path"].removeprefix(NET)
        lane, _, path = target.partition("/")
        if lane not in lanes:
            continue
        if re.fullmatch(r"[^/]+\.dist-info/METADATA", path):
            name, version = path.removesuffix(".dist-info/METADATA").rsplit("-", maxsplit=1)
            archive_id = f"{re.sub('[-_.]+', '-', name).lower()}-{version}"
            identities.setdefault(archive_id, package_identity(portable, lane, path))
        if generated(path):
            continue
        matched = lookup[lane].get((path, row["sha256"], row["bytes"]))
        if matched is None:
            missing[lane].append(target)
            continue
        archive_id, source, member = matched
        if archive_id.startswith(OPS_PACKAGE + "-"):
            if archive_id != OPS_ARCHIVE:
                continue
            lane, target = "common", f"common/{path}"
        archive = archives.setdefault(archive_id, {**source, "members": []})
        archive["members"].append({"path": member, "target": target, "bytes": row["bytes"],
                                   "sha256": row["sha256"]})
        dependencies[lane].add(archive_id)
        if lane == "aimnet" and (solvent := lookup["solvent-dependencies"].get((path, row["sha256"], row["bytes"]))):
            solvent_id, solvent_source, solvent_member = solvent
            solvent_archive = archives.setdefault(solvent_id, {**solvent_source, "members": []})
            solvent_archive["members"].append({"path": solvent_member, "target": f"solvent/{path}",
                                               "bytes": row["bytes"], "sha256": row["sha256"]})
            dependencies["solvent"].add(solvent_id)
    for name, archive in archives.items():
        archive.update(identities[name])
    archives[OPS_ARCHIVE]["metadataPath"] = f"common/{archives[OPS_ARCHIVE]['metadataPath'].split('/', 1)[1]}"
    compact = next(row for row in manifest["files"] if row["path"] == NET + COMPACT)
    d3_table = next(row for row in manifest["files"] if row["path"] == NET + D3_TABLE)
    d3_library = next(row for row in manifest["files"] if row["path"] == D3_LIBRARY)
    packages = {family: {name: version for name, version in runtime["packages"][family].items()
                         if name != OPS_PACKAGE} for family in FAMILIES}
    packages["solvent"] = {**packages["solvent"], **SOLVENT_DEPENDENCIES}
    profile = {
        "torch": "2.10.0+cu128",
        "cuda": "12.8",
        "devices": ["cpu", "gpu"],
        "common": sorted(dependencies["common"]),
        "torchProbeDependencies": [f"typing-extensions-{SOLVENT_DEPENDENCIES['typing-extensions']}"],
        "sharedOps": {"archive": OPS_ARCHIVE, "package": OPS_PACKAGE, "version": OPS_VERSION,
                      "providerRequirements": shared_ops_compatibility(portable)},
        "families": {family: sorted(dependencies[family]) for family in FAMILIES},
        "archive": archives,
        "weights": {
            asset_id: {"url": url, **{key: catalog["assets"][asset_id][key] for key in
                                     ("bytes", "sha256", "license", "licenseUrl", "version", "file")},
                       **({"fallbackUrls": WEIGHT_FALLBACK_URLS[asset_id]} if asset_id in WEIGHT_FALLBACK_URLS else {})}
            for asset_id, url in WEIGHT_URLS.items()
        },
        "imports": {
            asset_id: {**{key: asset[key] for key in ("bytes", "sha256", "license", "licenseUrl",
                                                    "version", "fileName", "source", "mirrorUrl") if key in asset},
                       **({"url": asset["downloadUrl"]} if asset.get("downloadUrl") else {})}
            for asset_id, asset in catalog["assets"].items() if asset["distribution"] == "user"
        },
        "solvent": {"archive": "anysolv-0.1.0", "version": "0.1.0", "path": COMPACT,
                    "bytes": compact["bytes"], "sha256": compact["sha256"],
                    "license": "MIT",
                    "source": "https://pypi.org/project/anysolv/0.1.0/"},
        "dispersion": {
            "cpu": {"path": D3_LIBRARY, "bytes": d3_library["bytes"], "sha256": d3_library["sha256"],
                    "version": "1.4.0",
                    "source": "https://github.com/dftd3/simple-dftd3", "license": "LGPL-3.0-or-later"},
            "cuda": {"path": D3_TABLE, "bytes": d3_table["bytes"], "sha256": d3_table["sha256"],
                     "coefficientArchive": "aimnet-0.2.6",
                     "evaluatorArchives": [OPS_ARCHIVE, WARP_CU12_ARCHIVE]},
        },
        "methods": {
            method: {key: row[key] for key in ("assetId", "openShellAssetId", "head", "externalDispersion")
                     if key in row}
            for method, row in catalog["methods"].items() if not row.get("retired")
        },
        "packages": packages,
    }
    return profile, dict(missing)


WARP_CU12_VERSION = '1.19.0+cu12'
WARP_CU12_ARCHIVE = 'warp-lang-' + WARP_CU12_VERSION
WARP_CU12_NAME = 'warp_lang-1.19.0+cu12-py3-none-win_amd64.whl'
WARP_CU12_URL = 'https://github.com/NVIDIA/warp/releases/download/v1.19.0/' + WARP_CU12_NAME
WARP_CU12_SHA256 = '2f2b90e1d8efced743a7ecacc2b12679825392d7cf0883f9ff87f97afd87ead0'
WARP_CU12_BYTES = 151952294


def pin_warp_cuda12(profile, wheel):
    old = 'warp-lang-1.19.0'
    with wheel.open('rb') as stream:
        checksum = hashlib.file_digest(stream, 'sha256').hexdigest()
    if checksum != WARP_CU12_SHA256 or wheel.stat().st_size != WARP_CU12_BYTES:
        raise ValueError('Warp CUDA 12 wheel differs from the NVIDIA release asset')
    key = old if old in profile['archive'] else WARP_CU12_ARCHIVE
    archive = profile['archive'].pop(key)
    old_dist, new_dist = 'warp_lang-1.19.0.dist-info', 'warp_lang-1.19.0+cu12.dist-info'
    with zipfile.ZipFile(wheel) as z:
        meta = BytesHeaderParser().parsebytes(z.read(new_dist + '/METADATA'))
        if meta['Version'] != WARP_CU12_VERSION or meta['Name'].lower().replace('_','-') != 'warp-lang':
            raise ValueError('Unexpected Warp package metadata')
        records = {name:(digest,size) for name,digest,size in csv.reader(io.StringIO(z.read(new_dist + '/RECORD').decode()))}
        checked = {}
        for row in archive['members']:
            name = row['path'].replace(old_dist,new_dist)
            if name not in checked:
                with z.open(name) as stream:
                    content = hashlib.file_digest(stream,'sha256')
                size = z.getinfo(name).file_size
                record_digest = 'sha256=' + base64.urlsafe_b64encode(content.digest()).decode().rstrip('=')
                if records[name] != (record_digest,str(size)):
                    raise ValueError('Warp member digest differs from wheel RECORD: ' + name)
                checked[name] = (size,content.hexdigest())
            row.update(path=name,target=row['target'].replace(old_dist,new_dist),bytes=checked[name][0],sha256=checked[name][1])
    archive.update(url=WARP_CU12_URL,bytes=WARP_CU12_BYTES,sha256=checksum,version=WARP_CU12_VERSION,
                   metadataPath=archive['metadataPath'].replace(old_dist,new_dist))
    profile['archive'][WARP_CU12_ARCHIVE] = archive
    for packages in profile['packages'].values():
        if 'warp-lang' in packages:
            packages['warp-lang'] = WARP_CU12_VERSION
    for names in [profile['common'], *profile['families'].values(), profile['dispersion']['cuda']['evaluatorArchives']]:
        names[:] = [WARP_CU12_ARCHIVE if name == old else name for name in names]
    profile['warpCuda'] = dict(archive=WARP_CU12_ARCHIVE, package='warp-lang', version=WARP_CU12_VERSION,
                               moduleVersion='1.19.0', toolkit='12.9', minimumDriverCuda='12.0')


def patch_existing_warp_recipe(recipe_path, wheel):
    bundle, profile = load_existing_recipe(recipe_path)
    pin_warp_cuda12(profile, wheel)
    write_recipe(recipe_path, profile, bundle['python'], bundle['reference'])


def load_existing_recipe(recipe_path):
    bundle = read_json(recipe_path)
    profile = bundle['profiles']['win32-x64']
    for name, archive in profile['archive'].items():
        archive['members'] = []
    for shard in profile.pop('memberFiles'):
        contents = (recipe_path.parent / shard['file']).read_bytes()
        if hashlib.sha256(contents).hexdigest() != shard['sha256']:
            raise ValueError('Prior component shard differs: ' + shard['file'])
        for name, rows in json.loads(contents).items():
            profile['archive'][name]['members'].extend(rows)
    return bundle, profile


def pin_torch_cpu(profile, wheel):
    """Lock the byte-identical official CPU release and its own file inventory."""
    with wheel.open("rb") as stream:
        if wheel.stat().st_size != TORCH_CPU_SOURCE["bytes"] or (
                hashlib.file_digest(stream, "sha256").hexdigest() != TORCH_CPU_SOURCE["sha256"]):
            raise ValueError("Torch CPU wheel differs from the official Windows x64 release")
        stream.seek(0)
        members = [
            {"path": member, "target": f"common/{name}", "bytes": size, "sha256": digest}
            for name, digest, size, member in archive_rows(stream, TORCH_CPU_SOURCE)
            if not generated(name)
        ]
    metadata_path = f"torch-{TORCH_CPU_VERSION}.dist-info/METADATA"
    with zipfile.ZipFile(wheel) as archive:
        metadata = BytesHeaderParser().parsebytes(archive.read(metadata_path))
    if metadata["Name"] != "torch" or metadata["Version"] != TORCH_CPU_VERSION:
        raise ValueError("Unexpected Torch CPU wheel metadata")
    profile["archive"][TORCH_CPU_ARCHIVE] = {
        **TORCH_CPU_SOURCE, "package": "torch", "version": TORCH_CPU_VERSION,
        "license": metadata["License-Expression"] or metadata["License"],
        "licenseFiles": metadata.get_all("License-File", []),
        "metadataPath": f"common/{metadata_path}", "members": sorted(members, key=lambda row: row["target"]),
    }
    overrides = profile.setdefault("deviceOverrides", {})
    overrides["cpu"] = {**overrides.get("cpu", {}),
        "torch": TORCH_CPU_VERSION, "cuda": None,
        "common": [TORCH_CPU_ARCHIVE if name == f"torch-{TORCH_CUDA_VERSION}" else name
                   for name in profile["common"]],
    }


def pin_warp_cpu(profile, archive, temporary_root):
    """Inventory the pinned no-CUDA Windows CPython 3.12 build of Warp 1.19."""
    with archive.open("rb") as content:
        if (archive.stat().st_size != WARP_CPU_SOURCE["bytes"]
                or hashlib.file_digest(content, "sha256").hexdigest() != WARP_CPU_SOURCE["sha256"]):
            raise ValueError("The Conda CPU Warp package differs from the pinned release")
    support = profile["deviceOverrides"]["cpu"]
    families = [name for name, packages in profile["families"].items() if profile["warpCuda"]["archive"] in packages]
    if not families:
        raise ValueError("CPU Warp has no consumers in the signed recipe")
    module = Path(__file__).resolve().parents[2] / "desktop/net-download-pool.cjs"
    # Use the same bounded native Zstd reader that the application uses.
    decode = ("const [module,file,tar,identity]=process.argv.slice(1); "
              "require(module).stageNetComponentArchive(JSON.parse(identity),file,tar)"
              ".catch(error=>{console.error(error);process.exitCode=1})")
    prefix = "Lib/site-packages/"
    metadata_path = "warp_lang-1.19.0.dist-info/METADATA"
    rows = []
    with tempfile.TemporaryDirectory(prefix="net-warp-cpu-", dir=temporary_root) as stage:
        payload = Path(stage) / "payload.tar"
        subprocess.run(["node", "-e", decode, str(module), str(archive.resolve()), str(payload),
                        json.dumps(WARP_CPU_SOURCE)], check=True)
        with tarfile.open(payload, "r:") as tar:
            metadata = BytesHeaderParser().parsebytes(tar.extractfile(prefix + metadata_path).read())
            if metadata["Name"] != "warp-lang" or metadata["Version"] != "1.19.0":
                raise ValueError("Unexpected CPU Warp distribution metadata")
            for entry in tar:
                if not entry.name.startswith(prefix):
                    continue
                relative = entry.name.removeprefix(prefix)
                if entry.isdir() or generated(relative):
                    continue
                if not entry.isfile():
                    raise ValueError("Linked or special file in the CPU Warp release: " + entry.name)
                with tar.extractfile(entry) as content:
                    sha = hashlib.file_digest(content, "sha256").hexdigest()
                for family in families:
                    rows.append({"path": entry.name, "target": f"{family}/{relative}", "bytes": entry.size, "sha256": sha})
    profile["archive"][WARP_CPU_ARCHIVE] = {
        **WARP_CPU_SOURCE, "package": "warp-lang", "version": "1.19.0",
        "license": metadata["License-Expression"] or metadata["License"],
        "licenseFiles": metadata.get_all("License-File", []),
        "metadataPath": f"{families[0]}/{metadata_path}",
        "members": sorted(rows, key=lambda row: row["target"]),
    }
    support["warpCpu"] = {"archive": WARP_CPU_ARCHIVE, "package": "warp-lang",
                          "version": "1.19.0", "moduleVersion": "1.19.0"}


def pin_weight_sources(profile):
    for asset_id, row in profile["weights"].items():
        if asset_id in WEIGHT_URLS:
            row["url"] = WEIGHT_URLS[asset_id]
        if asset_id in WEIGHT_FALLBACK_URLS:
            row["fallbackUrls"] = list(WEIGHT_FALLBACK_URLS[asset_id])


def pin_legacy_shared_views(profile, source):
    views = read_json(source)
    for row in views.values():
        row.update(torch=TORCH_CUDA_VERSION, cuda="12.8")
        if {"aimnet", "orb", "pet"}.intersection(row["mounts"]):
            row["warpArchiveSha256"] = WARP_CU12_SHA256
    profile["legacySharedViews"] = views


def strip_non_inference_archives(profile):
    removed = {name for name in NON_INFERENCE_ARCHIVES if name in profile["archive"]}
    for family, archives in profile["families"].items():
        dropped = {
            (re.sub("[-_.]+", "-", profile["archive"][name]["package"]).lower(),
             profile["archive"][name]["version"])
            for name in removed.intersection(archives)
        }
        profile["families"][family] = [name for name in archives if name not in removed]
        profile["packages"][family] = {
            name: version for name, version in profile["packages"][family].items()
            if (re.sub("[-_.]+", "-", name).lower(), version) not in dropped
        }
    for name in removed:
        del profile["archive"][name]


def verify_weight(asset_id, row):
    for url in [row["url"], *row.get("fallbackUrls", [])]:
        checksum = hashlib.sha256()
        length = 0
        with open_source(url) as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                length += len(chunk)
                if length > row["bytes"]:
                    raise ValueError(f"Upstream weight exceeds the catalog size for {asset_id} at {url}")
                checksum.update(chunk)
        if length != row["bytes"] or checksum.hexdigest() != row["sha256"]:
            raise ValueError(f"Upstream weight differs from the catalog for {asset_id} at {url}")
    return asset_id


def write_recipe(output, profile, python, reference):
    # Keep each component inventory as an independently inspectable release input.
    members_by_lane = defaultdict(dict)
    for archive_id, archive in profile["archive"].items():
        for member in archive.pop("members"):
            lane = "common-cpu" if archive_id == TORCH_CPU_ARCHIVE else member["target"].partition("/")[0]
            members_by_lane[lane].setdefault(archive_id, []).append(member)
    member_files = []
    for lane, archives in sorted(members_by_lane.items()):
        file = output.with_name(f"net-install-members-{lane}.json")
        with file.open("w", encoding="utf-8", newline="\n") as stream:
            stream.write("{\n")
            for index, (archive_id, members) in enumerate(sorted(archives.items())):
                separator = ",\n" if index else ""
                stream.write(separator + "  " + json.dumps(archive_id) + ": [\n")
                stream.write(",\n".join(
                    "    " + json.dumps(member, ensure_ascii=False, sort_keys=True) for member in members
                ))
                stream.write("\n  ]")
            stream.write("\n}\n")
        member_files.append({"file": file.name, "sha256": hashlib.sha256(file.read_bytes()).hexdigest()})
    profile["memberFiles"] = member_files
    recipe = {"schema": "es-net-install/v1", "python": python,
              "profiles": {"win32-x64": profile}, "reference": reference}
    with output.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(recipe, stream, ensure_ascii=False, sort_keys=True, indent=2)
        stream.write("\n")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def main():
    arguments = argparse.ArgumentParser(description=__doc__)
    arguments.add_argument("--portable", type=Path, required=True)
    arguments.add_argument("--manifest-sha256", required=True)
    arguments.add_argument("--catalog", type=Path, required=True)
    arguments.add_argument("--cache", type=Path, required=True)
    arguments.add_argument("--output", type=Path, required=True)
    arguments.add_argument("--legacy-views", type=Path)
    arguments.add_argument("--legacy-shared-views", type=Path)
    arguments.add_argument("--cpu-torch-wheel", type=Path, help="Official PyTorch 2.10.0+cpu Windows x64 wheel")
    arguments.add_argument("--cpu-warp-conda", type=Path, help="Pinned no-CUDA Windows CPython 3.12 Warp package")
    arguments.add_argument("--verify-weights", action="store_true")
    arguments.add_argument("--warp-cu12-wheel", type=Path, help="NVIDIA v1.19.0 CUDA 12 Windows wheel")
    args = arguments.parse_args()
    if args.cpu_torch_wheel and not args.cpu_warp_conda:
        arguments.error("--cpu-torch-wheel requires the matching pinned --cpu-warp-conda package")
    raw_manifest = (args.portable / "runtime/provenance/portable-manifest.json").read_bytes()
    if hashlib.sha256(raw_manifest).hexdigest() != args.manifest_sha256:
        raise SystemExit("Portable manifest SHA-256 differs from the reference receipt")
    manifest = json.loads(raw_manifest)
    runtime_file = (args.portable / NET / "runtime.json").read_bytes()
    runtime_entry = next(row for row in manifest["files"] if row["path"] == NET + "runtime.json")
    if hashlib.sha256(runtime_file).hexdigest() != runtime_entry["sha256"]:
        raise SystemExit("Portable NET inventory differs from manifest")
    runtime = json.loads(runtime_file)
    catalog = read_json(args.catalog)
    args.cache.mkdir(parents=True, exist_ok=True)
    lanes = actual_packages(manifest, catalog)
    packages = set().union(*lanes.values())
    records = {}
    with ThreadPoolExecutor(max_workers=12) as pool:
        pending = {pool.submit(source_records, *key, args.cache): key for key in sorted(packages)}
        for future in as_completed(pending):
            key = pending[future]
            try:
                records[key] = future.result()
            except Exception as exc:
                print(f"{key[0]} {key[1]}: {exc}", file=sys.stderr, flush=True)
    if packages != records.keys():
        raise SystemExit(f"Unresolved wheel identities: {sorted(packages - records.keys())}")
    profile, missing = assemble(args.portable, manifest, runtime, catalog, lanes, records)
    if missing:
        output = args.cache / "unmatched-members.json"
        output.write_text(json.dumps(missing, indent=2) + "\n", encoding="utf-8")
        raise SystemExit(f"Unresolved portable files in {output}")
    wheel = args.warp_cu12_wheel or args.cache / WARP_CU12_NAME
    if args.warp_cu12_wheel is None and not wheel.exists():
        from tempfile import NamedTemporaryFile
        with NamedTemporaryFile(dir=args.cache, delete=False) as destination:
            temp = Path(destination.name)
            try:
                with open_source(WARP_CU12_URL) as incoming:
                    total = 0
                    checksum = hashlib.sha256()
                    for chunk in iter(lambda: incoming.read(1024 * 1024), b''):
                        total += len(chunk)
                        if total > WARP_CU12_BYTES:
                            raise ValueError('NVIDIA Warp wheel exceeds its pinned size')
                        checksum.update(chunk)
                        destination.write(chunk)
                if total != WARP_CU12_BYTES or checksum.hexdigest() != WARP_CU12_SHA256:
                    raise ValueError('NVIDIA Warp wheel failed its release digest')
                destination.close()
                temp.replace(wheel)
            finally:
                destination.close()
                temp.unlink(missing_ok=True)
    pin_warp_cuda12(profile, wheel)
    if args.cpu_torch_wheel:
        pin_torch_cpu(profile, args.cpu_torch_wheel)
        strip_non_inference_archives(profile)
        pin_warp_cpu(profile, args.cpu_warp_conda, args.cache)
    if args.verify_weights:
        with ThreadPoolExecutor(max_workers=5) as pool:
            pending = {pool.submit(verify_weight, name, row): name for name, row in profile["weights"].items()}
            for future in as_completed(pending):
                print(f"Verified weight: {future.result()}", flush=True)
    if args.legacy_views:
        profile["legacyViews"] = read_json(args.legacy_views)
    if args.legacy_shared_views:
        pin_legacy_shared_views(profile, args.legacy_shared_views)
    reference = {"candidateId": manifest["candidateId"], "sourceCommit": manifest["sourceCommit"],
                 "manifestSha256": args.manifest_sha256}
    write_recipe(args.output, profile, runtime["python"], reference)


if __name__ == "__main__":
    if sys.argv[1:2] == ['pin-warp-cu12']:
        parser = argparse.ArgumentParser(description='Replace the verified Warp wheel in an existing portable recipe.')
        parser.add_argument('--recipe', type=Path, required=True)
        parser.add_argument('--wheel', type=Path, required=True)
        options = parser.parse_args(sys.argv[2:])
        patch_existing_warp_recipe(options.recipe, options.wheel)
    elif sys.argv[1:2] == ["split-devices"]:
        parser = argparse.ArgumentParser(description="Split the device recipes of an existing verified inventory.")
        parser.add_argument("--recipe", type=Path, required=True)
        parser.add_argument("--output", type=Path)
        parser.add_argument("--cpu-torch-wheel", type=Path, required=True)
        parser.add_argument("--legacy-shared-views", type=Path, required=True)
        parser.add_argument("--cpu-warp-conda", type=Path)
        options = parser.parse_args(sys.argv[2:])
        bundle, profile = load_existing_recipe(options.recipe)
        pin_torch_cpu(profile, options.cpu_torch_wheel)
        strip_non_inference_archives(profile)
        if options.cpu_warp_conda:
            pin_warp_cpu(profile, options.cpu_warp_conda, (options.output or options.recipe).parent)
        elif not profile["deviceOverrides"]["cpu"].get("warpCpu"):
            parser.error("The prior recipe has no CPU-only Warp. Supply --cpu-warp-conda.")
        pin_legacy_shared_views(profile, options.legacy_shared_views)
        pin_weight_sources(profile)
        write_recipe(options.output or options.recipe, profile, bundle["python"], bundle["reference"])
    elif sys.argv[1:2] == ["pin-warp-cpu"]:
        parser = argparse.ArgumentParser(description="Pin the Windows CPU-only Warp distribution and current weight sources.")
        parser.add_argument("--recipe", type=Path, required=True)
        parser.add_argument("--output", type=Path, required=True)
        parser.add_argument("--cpu-warp-conda", type=Path, required=True)
        options = parser.parse_args(sys.argv[2:])
        bundle, profile = load_existing_recipe(options.recipe)
        pin_warp_cpu(profile, options.cpu_warp_conda, options.output.parent)
        pin_weight_sources(profile)
        write_recipe(options.output, profile, bundle["python"], bundle["reference"])
    else:
        main()
