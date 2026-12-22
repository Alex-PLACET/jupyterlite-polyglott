#!/usr/bin/env python3
# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

"""Stage the Arrow WASM runtime into the Python package, or verify an archive.

The staged directory (``jupyterlite_polyglott/_wasm`` by default) holds the
Arrow C++ side module, the Arrow C++ headers and a ``manifest.json`` recording
the exact Arrow/Emscripten versions and checksums. ``pyproject.toml`` lists it
as a build artifact, so wheels and sdists are self-contained, and
``jupyterlite_polyglott/add_on.py`` mounts it into JupyterLite-Xeus.

    # compile and stage (needs em++, pkg-config and the wasm prefix)
    python scripts/stage-arrow-assets.py --prefix "$WASM_PREFIX_DIR" --build

    # prove a built wheel or sdist really contains the runtime
    python scripts/stage-arrow-assets.py --verify dist/jupyterlite_polyglott-*.whl
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path
from typing import NoReturn

ROOT = Path(__file__).resolve().parent.parent
PACKAGE = ROOT / "jupyterlite_polyglott"
DEFAULT_DEST = PACKAGE / "_wasm"
BUILD_SCRIPT = ROOT / "scripts" / "build-arrow-wasm.sh"

MODULE_PATH = Path("lib") / "libarrow_polyglott.so"
HEADERS_PATH = Path("include") / "arrow"
MANIFEST = "manifest.json"

#: the versions this package's Arrow bindings are built and tested against;
#: override for a different Arrow release, and rebuild the runtime with it
ARROW_VERSION = os.environ.get("POLYGLOTT_ARROW_VERSION", "23.0.0")
EMSCRIPTEN_VERSION = os.environ.get("POLYGLOTT_EMSCRIPTEN_VERSION", "4.0.9")
RUNTIME_PACKAGES = (
    "xeus",
    "xeus-python",
    "xeus-cpp",
    "cppinterop",
    "python",
    "xeus-r",
    "r-base",
    "r-arrow",
)

#: exact builds of the R runtime that xeus-r must use
EXPECTED_R_BUILDS = {
    "r-arrow": os.environ.get("POLYGLOTT_R_ARROW_BUILD", "h072c4ef_1"),
    "r-base": os.environ.get("POLYGLOTT_R_BASE_BUILD", "h6cbd16e_3"),
    "xeus-r": os.environ.get("POLYGLOTT_XEUS_R_BUILD", "r452_h35157d8_0"),
}

#: runtime packages recorded with their build in the manifest
EXACT_R_BUILDS = tuple(EXPECTED_R_BUILDS)

#: ``em++ --version`` prints prose around the version, e.g. ``... 4.0.9-git``
VERSION_RE = re.compile(r"\b(\d+\.\d+\.\d+)")


def fail(message: str) -> NoReturn:
    sys.exit(f"stage-arrow-assets: error: {message}")


def run_version(command: list[str]) -> str:
    try:
        output = subprocess.run(  # noqa: S603
            command, capture_output=True, text=True, check=True
        ).stdout
    except (OSError, subprocess.CalledProcessError) as error:
        fail(f"cannot run {' '.join(command)}: {error}")
    match = VERSION_RE.search(output)
    if match is None:
        fail(f"cannot parse the version reported by {' '.join(command)}: {output!r}")
    return match.group(1)


def conda_package(prefix: Path, name: str) -> dict | None:
    """Version and build metadata of a conda package in ``prefix``, if any."""
    for path in sorted((prefix / "conda-meta").glob(f"{name}-*.json")):
        if not path.name[len(name) + 1 :][:1].isdigit():
            continue
        meta = json.loads(path.read_text(encoding="utf-8"))
        return {"version": meta.get("version", ""), "build": meta.get("build", "")}
    return None


def conda_version(prefix: Path, name: str) -> str | None:
    """Version of a conda package installed in ``prefix``, if any."""
    package = conda_package(prefix, name)
    return package["version"] if package else None


def check_prefix(prefix: Path) -> None:
    """Refuse to package a runtime from an unexpected toolchain or Arrow release."""
    if not prefix.is_dir():
        fail(f"wasm prefix {prefix} is not a directory; create it from .github/wasm-environment.yml")

    arrow = conda_version(prefix, "arrow-cpp")
    if arrow is None:
        fail(
            f"the wasm prefix {prefix} has no arrow-cpp package; install "
            f"arrow-cpp={ARROW_VERSION} pyarrow={ARROW_VERSION} in it"
        )
    if arrow != ARROW_VERSION:
        fail(
            f"the wasm prefix {prefix} installs arrow-cpp {arrow}, but this package "
            f"targets {ARROW_VERSION}; install arrow-cpp={ARROW_VERSION} or set "
            f"POLYGLOTT_ARROW_VERSION and rebuild"
        )

    emscripten = conda_version(prefix, "emscripten-abi") or conda_version(prefix, "emscripten")
    if emscripten is None:
        fail(f"the wasm prefix {prefix} has no emscripten-abi package; recreate the prefix")
    if emscripten != EMSCRIPTEN_VERSION:
        fail(
            f"the wasm prefix {prefix} was built with emscripten-abi {emscripten}, but "
            f"this package targets {EMSCRIPTEN_VERSION}; use emscripten="
            f"{EMSCRIPTEN_VERSION} (see .github/build-environment.yml)"
        )

    if conda_version(prefix, "xeus-r") is not None:
        r_arrow = conda_package(prefix, "r-arrow")
        if r_arrow is None or r_arrow["version"] != ARROW_VERSION:
            fail(
                f"the wasm prefix {prefix} installs xeus-r with r-arrow "
                f"{r_arrow['version'] if r_arrow else None}, but this package targets "
                f"Arrow {ARROW_VERSION}; install r-arrow={ARROW_VERSION} "
                f"(R 4.5.2 build h072c4ef_1 for Arrow 23.0.0)"
            )
        for name, expected_build in EXPECTED_R_BUILDS.items():
            installed = conda_package(prefix, name)
            if installed is None or installed["build"] != expected_build:
                fail(
                    f"the wasm prefix {prefix} installs {name} "
                    f"{installed['version'] + ' ' if installed else 'missing '}build "
                    f"{installed['build'] if installed else ''}, but this package "
                    f"targets build {expected_build} for the R Arrow stack; install "
                    f"the builds from .github/wasm-environment.yml"
                )

    for tool in ("em++", "pkg-config"):
        if shutil.which(tool) is None:
            fail(
                f"{tool} is not on PATH; install emscripten={EMSCRIPTEN_VERSION} and "
                f"pkg-config (see .github/build-environment.yml)"
            )
    compiler = run_version(["em++", "--version"])
    if compiler != EMSCRIPTEN_VERSION:
        fail(
            f"em++ on PATH reports {compiler}, but the runtime must be built with "
            f"{EMSCRIPTEN_VERSION} to match the wasm prefix; activate the build environment"
        )

    pc_version = subprocess.run(  # noqa: S603
        ["pkg-config", "--modversion", "arrow"],
        env={**os.environ, "PKG_CONFIG_PATH": str(prefix / "lib" / "pkgconfig")},
        capture_output=True,
        text=True,
    )
    if pc_version.returncode != 0:
        fail(f"pkg-config cannot find arrow.pc in {prefix / 'lib' / 'pkgconfig'}")
    if pc_version.stdout.strip() != ARROW_VERSION:
        fail(
            f"the wasm prefix {prefix} ships Arrow {pc_version.stdout.strip()}, but this "
            f"package targets {ARROW_VERSION}"
        )

    config = prefix / "include" / "arrow" / "util" / "config.h"
    if not config.is_file():
        fail(f"the wasm prefix {prefix} has no Arrow headers at {config.parent.parent}")
    if f'"{ARROW_VERSION}"' not in config.read_text(encoding="utf-8"):
        fail(f"{config} does not report Arrow {ARROW_VERSION}; reinstall arrow-cpp")


def tree_digest(root: Path) -> tuple[str, int]:
    """Checksum of a directory's names and contents, ignoring timestamps."""
    digest = hashlib.sha256()
    count = 0
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(root).as_posix()
        digest.update(f"{relative}\0".encode())
        digest.update(hashlib.sha256(path.read_bytes()).hexdigest().encode())
        digest.update(b"\n")
        count += 1
    return digest.hexdigest(), count

def archive_tree_digest(files: dict[str, bytes], root: str) -> tuple[str, int]:
    """Checksum a directory tree the same way as ``tree_digest``."""
    entries = {
        name[len(root) + 1 :]: data
        for name, data in files.items()
        if name.startswith(root + "/")
    }
    digest = hashlib.sha256()
    count = 0
    for relative in sorted(entries, key=Path):
        digest.update(f"{relative}\0".encode())
        digest.update(hashlib.sha256(entries[relative]).hexdigest().encode())
        digest.update(b"\n")
        count += 1
    return digest.hexdigest(), count



def build_module(prefix: Path, module: Path) -> None:
    module.parent.mkdir(parents=True, exist_ok=True)
    env = {
        **os.environ,
        "POLYGLOTT_ARROW_VERSION": ARROW_VERSION,
        "POLYGLOTT_EMSCRIPTEN_VERSION": EMSCRIPTEN_VERSION,
    }
    subprocess.run([str(BUILD_SCRIPT), str(prefix), str(module)], check=True, env=env)  # noqa: S603


def stage(prefix: Path, module: Path | None, dest: Path, build: bool) -> None:
    check_prefix(prefix)
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)

    if build:
        module = dest / MODULE_PATH
        build_module(prefix, module)
    if module is None:
        fail("pass --module or --build to provide the Arrow side module")
    if not module.is_file():
        fail(f"Arrow side module {module} does not exist; build it with --build")
    if not build:
        (dest / MODULE_PATH).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(module, dest / MODULE_PATH)

    headers = prefix / "include" / "arrow"
    if not (headers / "util" / "config.h").is_file():
        fail(f"Arrow headers are missing from {headers}")
    shutil.copytree(headers, dest / HEADERS_PATH)

    module_digest = hashlib.sha256((dest / MODULE_PATH).read_bytes()).hexdigest()
    header_digest, header_count = tree_digest(dest / HEADERS_PATH)
    runtime = {}
    runtime_builds = {}
    for package in RUNTIME_PACKAGES:
        info = conda_package(prefix, package)
        if info is not None:
            runtime[package] = info["version"]
            if package in EXACT_R_BUILDS:
                runtime_builds[package] = info["build"]
    manifest = {
        "format": 1,
        "arrow": {"version": ARROW_VERSION},
        "pyarrow": {"version": ARROW_VERSION},
        "r-arrow": {"version": ARROW_VERSION},
        "emscripten": {"version": EMSCRIPTEN_VERSION},
        "runtime": runtime,
        "runtime_builds": runtime_builds,
        "module": {
            "path": MODULE_PATH.as_posix(),
            "sha256": module_digest,
            "size": (dest / MODULE_PATH).stat().st_size,
        },
        "headers": {
            "path": HEADERS_PATH.as_posix(),
            "sha256": header_digest,
            "files": header_count,
        },
    }
    (dest / MANIFEST).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        f"staged Arrow {ARROW_VERSION} (emscripten {EMSCRIPTEN_VERSION}) in {dest}: "
        f"{manifest['module']['size']} byte module, {header_count} headers"
    )


def verify(archive: Path) -> None:
    """Assert ``archive`` carries a runtime that matches its manifest."""
    if not archive.is_file():
        fail(f"{archive} does not exist")
    if archive.suffix == ".whl":
        with zipfile.ZipFile(archive) as zip_file:
            names = set(zip_file.namelist())
            prefix = "jupyterlite_polyglott/_wasm/"
            manifest_entry = prefix + MANIFEST
            if manifest_entry not in names:
                fail(f"{archive} does not contain {manifest_entry}; build it after staging the runtime")
            manifest = json.loads(zip_file.read(manifest_entry))
            module = prefix + manifest["module"]["path"]
            if module not in names:
                fail(f"{archive} does not contain {module}")
            digest = hashlib.sha256(zip_file.read(module)).hexdigest()
            headers_root = prefix + manifest["headers"]["path"]
            files = {
                name: zip_file.read(name)
                for name in names
                if name.startswith(headers_root + "/")
            }
            header_digest, header_count = archive_tree_digest(files, headers_root)
    elif archive.name.endswith((".tar.gz", ".tgz")):
        with tarfile.open(archive) as tar_file:
            names = {member.name for member in tar_file.getmembers() if member.isfile()}
            matches = [name for name in names if name.endswith("/jupyterlite_polyglott/_wasm/" + MANIFEST)]
            if not matches:
                fail(f"{archive} does not contain jupyterlite_polyglott/_wasm/{MANIFEST}; build it after staging the runtime")
            top = matches[0][: -len("jupyterlite_polyglott/_wasm/" + MANIFEST)]
            prefix = top + "jupyterlite_polyglott/_wasm/"
            manifest = json.loads(tar_file.extractfile(prefix + MANIFEST).read())
            module = prefix + manifest["module"]["path"]
            if module not in names:
                fail(f"{archive} does not contain {module}")
            digest = hashlib.sha256(tar_file.extractfile(module).read()).hexdigest()
            headers_root = prefix + manifest["headers"]["path"]
            files = {
                name: tar_file.extractfile(name).read()
                for name in names
                if name.startswith(headers_root + "/")
            }
            header_digest, header_count = archive_tree_digest(files, headers_root)
    else:
        fail(f"{archive} is neither a wheel nor an sdist")

    if "r-arrow" in manifest and manifest["r-arrow"]["version"] != manifest["arrow"]["version"]:
        fail(f"the manifest of {archive} records an incompatible r-arrow version")
    builds = manifest.get("runtime_builds", {})
    if any(key not in manifest.get("runtime", {}) for key in builds):
        fail(f"the manifest of {archive} records a build for a missing runtime package")
    for package, expected in EXPECTED_R_BUILDS.items():
        if package in manifest.get("runtime", {}) and builds.get(package) != expected:
            fail(
                f"the manifest of {archive} does not record the verified R build "
                f"{package}={expected} (recorded {builds.get(package)!r})"
            )
    if digest != manifest["module"]["sha256"]:
        fail(f"the Arrow module in {archive} does not match its manifest checksum")
    if header_count != manifest["headers"]["files"]:
        fail(
            f"{archive} carries {header_count} Arrow headers but the manifest lists "
            f"{manifest['headers']['files']}"
        )
    if header_digest != manifest["headers"]["sha256"]:
        fail(f"the Arrow headers in {archive} do not match their manifest checksum")
    print(
        f"{archive.name}: Arrow {manifest['arrow']['version']}, "
        f"emscripten {manifest['emscripten']['version']}, "
        f"{manifest['module']['size']} byte module, {header_count} headers"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--prefix",
        type=Path,
        default=Path(os.environ["POLYGLOTT_WASM_PREFIX"]) if os.environ.get("POLYGLOTT_WASM_PREFIX") else None,
        help="the emscripten webassembly prefix (default: $POLYGLOTT_WASM_PREFIX)",
    )
    parser.add_argument("--module", type=Path, help="a prebuilt libarrow_polyglott.so")
    parser.add_argument("--dest", type=Path, default=DEFAULT_DEST, help=f"staging directory ({DEFAULT_DEST})")
    parser.add_argument("--build", action="store_true", help="compile the side module with scripts/build-arrow-wasm.sh")
    parser.add_argument(
        "--verify",
        type=Path,
        nargs="+",
        metavar="ARCHIVE",
        help="check wheels and sdists instead of staging",
    )
    args = parser.parse_args()

    if args.verify:
        for archive in args.verify:
            verify(archive)
        return
    if args.prefix is None:
        fail(
            "no wasm prefix given; pass --prefix or set POLYGLOTT_WASM_PREFIX, and "
            "create it from .github/wasm-environment.yml"
        )
    if not (args.build or args.module):
        parser.error("pass --build or --module to provide the Arrow side module")
    stage(args.prefix, args.module, args.dest, args.build)


if __name__ == "__main__":
    main()
