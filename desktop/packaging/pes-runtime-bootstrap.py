"""Start the PES worker using the portable, product-owned Python closure."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

import os
from pathlib import Path
import runpy


_DLL_HANDLES = []


def activate():
    root = Path(__file__).resolve().parent
    python = root / "python"
    expected_python = python / "python.exe" if os.name == "nt" else python / "bin" / "python3"
    if Path(sys.executable).resolve() != expected_python.resolve():
        raise RuntimeError("The PES worker requires its bundled Python executable")
    expected_version = sys.version_info[:3] == (3, 12, 13) if os.name == "nt" else sys.version_info[:2] == (3, 12)
    if not expected_version or not sys.flags.isolated:
        raise RuntimeError("The PES worker requires the locked isolated Python runtime")

    if hasattr(os, "add_dll_directory") and os.name == "nt":
        libraries = python / "Library" / "bin"
        for directory in (libraries, python, python / "DLLs"):
            if directory.is_dir():
                _DLL_HANDLES.append(os.add_dll_directory(str(directory)))
    if os.name == "nt":
        sys.path[:] = [
            str(root / "chemistry"),
            str(root / "site-packages"),
            str(python / "Lib"),
            str(python / "DLLs"),
            str(python),
        ]
    else:
        py_version_dir = f"python{sys.version_info.major}.{sys.version_info.minor}"
        candidates = [
            root / "chemistry",
            root / "site-packages",
            root / "lib" / py_version_dir / "site-packages",
            python / "lib" / py_version_dir / "site-packages",
            python / "lib" / py_version_dir,
            python / "lib" / py_version_dir / "lib-dynload",
        ]
        sys.path[:] = [str(p) for p in candidates if p.is_dir()]
    os.environ["MPLBACKEND"] = "Agg"
    os.environ["JAX_PLATFORMS"] = "cpu"
    return root


if __name__ == "__main__":
    entries = {
        "--pes-worker": "pes_worker.py",
        "--pes-path-lane": "pes_path_pool.py",
        "--pes-delta-alpb-lane": "pes_delta_alpb_worker.py",
        "--fingertip-worker": "fingertip_worker.py",
    }
    if len(sys.argv) != 2 or sys.argv[1] not in entries:
        raise SystemExit("Expected the PES worker entrypoint")
    runtime = activate()
    runpy.run_path(str(runtime / "chemistry" / entries[sys.argv[1]]), run_name="__main__")
