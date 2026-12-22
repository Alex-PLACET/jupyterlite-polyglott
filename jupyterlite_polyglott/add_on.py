# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

"""Mount the bundled Arrow WebAssembly runtime into JupyterLite-Xeus kernels.

The Python package ships an Arrow C++ side module and the matching Arrow C++
headers under ``jupyterlite_polyglott/_wasm``. This JupyterLite addon adds them
as ``XeusAddon`` mounts, so a site build only needs ``--XeusAddon.prefix``:

    jupyter lite build --XeusAddon.prefix "$WASM_PREFIX_DIR"

The bundled runtime is built against one Arrow version and one Emscripten ABI.
When the site installs Arrow packages, their versions are compared with the
packaged manifest and the build stops instead of producing a site whose Arrow
directives fail in the browser. Sites that do not install Arrow are unaffected:
the mounts are added but never used.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

from jupyterlite_core.addons.base import BaseAddon

#: mount points used by ``src/arrow_cpp.ts`` (``/lib/libarrow_polyglott.so`` and
#: ``Cpp::AddIncludePath("/include")``)
MODULE_MOUNT = "/lib"
INCLUDE_MOUNT = "/include/arrow"

#: the addon whose ``mounts`` trait is extended; XeusAddon packs them
XEUS_ADDON = "jupyterlite-xeus"

#: environment file entries that must agree with the bundled runtime
ARROW_DEPENDENCIES = ("arrow-cpp", "pyarrow", "r-arrow")

#: runtime-stack groups; each is validated only when its kernel is installed
RUNTIME_GROUPS = {
    "xeus-python": ("python", "xeus-python", "pyarrow"),
    "xeus-cpp": ("cppinterop", "xeus-cpp", "arrow-cpp"),
    "xeus-r": ("r-base", "r-arrow", "xeus-r"),
}

#: packages whose exact build is part of the verified R ABI
R_BUILD_PACKAGES = ("r-arrow", "r-base", "xeus-r")

#: a conda dependency line in an environment file
DEPENDENCY = re.compile(r"^\s*-\s*(?P<name>[A-Za-z0-9_.-]+)\s*(?P<spec>.*?)\s*$")

#: override the staged runtime directory, e.g. ``jupyterlite_polyglott/_wasm``
#: while testing the runtime; only the location can be overridden, never the
#: requirement that a runtime exists
ASSETS_ENV = "POLYGLOTT_ARROW_ASSETS"

#: instructions shared by the diagnostics below
BUILD_HINT = (
    "Build the runtime from a source checkout with "
    "`POLYGLOTT_WASM_PREFIX=<emscripten prefix> python "
    "scripts/stage-arrow-assets.py --build`, which links "
    "libarrow_polyglott.so with scripts/build-arrow-wasm.sh and stages it, or "
    "install a jupyterlite_polyglott release that includes it"
)


def pinned_version(spec: str) -> str | None:
    """The exact version an environment file pins, or ``None`` if it is not exact.

    ``=23.0.0``, ``==23.0.0``, ``=23.0.0=py313_0`` and a bare ``23.0.0`` pin
    exactly. Ranges, ``!=``, wildcards and major-only pins do not, so they cannot
    be compared with the bundled runtime and are rejected.
    """
    text = spec.strip()
    if text.startswith("=="):
        text = text[2:]
    elif text.startswith("="):
        text = text[1:]
    version = text.split("=", 1)[0].strip()
    return version if re.fullmatch(r"\d+(?:\.\d+)+", version) else None


def pinned_build(spec: str) -> str | None:
    """The exact conda build an environment line pins, or ``None``."""
    text = spec.strip()
    if text.startswith("=="):
        text = text[2:]
    elif text.startswith("="):
        text = text[1:]
    fields = text.split("=")
    if len(fields) == 2 and re.fullmatch(r"[A-Za-z0-9_]+", fields[1]):
        return fields[1]
    return None


def assets_root() -> Path:
    """The staged runtime directory, optionally relocated by ``ASSETS_ENV``."""
    override = os.environ.get(ASSETS_ENV, "").strip()
    return Path(override).expanduser() if override else Path(__file__).parent / "_wasm"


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


def load_manifest(root: Path) -> dict:
    """Read and validate ``manifest.json`` of a staged runtime."""
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        raise RuntimeError(
            f"polyglott: {manifest_path} is missing but the site uses Arrow, so "
            f"the %import and %export directives could not work. {BUILD_HINT}."
        )
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("format") != 1:
        raise RuntimeError(
            f"polyglott: {manifest_path} has format {manifest.get('format')!r}; "
            f"this jupyterlite_polyglott understands format 1. Reinstall the "
            f"package so that the runtime and the addon come from the same release."
        )
    module = root / manifest["module"]["path"]
    if not module.is_file():
        raise RuntimeError(f"polyglott: {module} is missing; reinstall jupyterlite_polyglott.")
    return manifest


def _conda_package(meta_dir: Path, name: str) -> dict | None:
    """Version metadata of an installed conda package, if any."""
    for path in sorted(meta_dir.glob(f"{name}-*.json")):
        # ``arrow-cpp-23.0.0-*.json`` but not ``arrow-cpp-acero-23.0.0-*.json``
        if not path.name[len(name) + 1 :][:1].isdigit():
            continue
        meta = json.loads(path.read_text(encoding="utf-8"))
        return {"version": meta.get("version", ""), "build": meta.get("build", "")}
    return None


class PolyglottArrowAddon(BaseAddon):
    """register the packaged Arrow runtime as XeusAddon mounts"""

    __all__ = ["pre_build"]

    def pre_build(self, manager):
        # a plain JupyterLite site has no wasm kernels to mount into
        xeus = manager._addons.get(XEUS_ADDON)
        if xeus is None:
            self.log.debug(f"[polyglott] no {XEUS_ADDON} addon loaded, not mounting Arrow")
            return []

        # detect Arrow use first: a plain site needs no runtime at all
        uses_arrow = self._check_environment_files(xeus, None) or any(
            self._check_prefix(Path(prefix), None) for prefix in xeus.prefix
        )
        if not uses_arrow:
            self.log.debug("[polyglott] the site installs no Arrow packages")
            return []

        # fails with instructions when the runtime was never staged
        root = assets_root()
        manifest = load_manifest(root)
        self._check_environment_files(xeus, manifest)
        for prefix in xeus.prefix:
            self._check_prefix(Path(prefix), manifest)
        self._mount(xeus, root, manifest)
        return []

    def _mount(self, xeus, root: Path, manifest: dict) -> None:
        module = (root / manifest["module"]["path"]).resolve()
        module_bytes = module.read_bytes()
        digest = hashlib.sha256(module_bytes).hexdigest()
        if digest != manifest["module"]["sha256"]:
            raise RuntimeError(
                f"polyglott: {module} does not match its manifest checksum. The "
                f"installed Arrow runtime is damaged; reinstall jupyterlite_polyglott."
            )
        if module_bytes[:4] != b"\0asm":
            raise RuntimeError(
                f"polyglott: {module} is not a WebAssembly module. The installed "
                f"Arrow runtime is damaged; reinstall jupyterlite_polyglott."
            )
        headers = (root / manifest["headers"]["path"]).resolve()
        if not headers.is_dir():
            raise RuntimeError(
                f"polyglott: Arrow headers in {headers} are missing; reinstall "
                f"jupyterlite_polyglott."
            )
        header_digest, header_count = tree_digest(headers)
        if (
            header_digest != manifest["headers"]["sha256"]
            or header_count != manifest["headers"]["files"]
        ):
            raise RuntimeError(
                f"polyglott: Arrow headers in {headers} do not match their manifest "
                f"checksum. The installed Arrow runtime is damaged; reinstall "
                f"jupyterlite_polyglott."
            )

        mounts = list(xeus.mounts)
        targets = {mount.rsplit(":", 1)[-1] for mount in mounts}
        added = []
        for target, host in ((MODULE_MOUNT, module), (INCLUDE_MOUNT, headers)):
            wanted = f"{host}:{target}"
            if wanted in mounts:
                continue
            if target in targets:
                self.log.warning(
                    f"[polyglott] another mount also targets {target}; appending the "
                    f"bundled Arrow {manifest['arrow']['version']} runtime for {target}"
                )
            mounts.append(wanted)
            added.append(wanted)
        xeus.mounts = mounts
        if added:
            self.log.info(
                f"[polyglott] mounting bundled Arrow {manifest['arrow']['version']} "
                f"runtime (emscripten {manifest['emscripten']['version']})"
            )

    def _check_prefix(self, prefix: Path, manifest: dict | None) -> bool:
        """Validate a wasm prefix that uses Arrow; return whether it uses Arrow."""
        meta_dir = prefix / "conda-meta"
        if not meta_dir.is_dir():
            return False
        arrow = _conda_package(meta_dir, "arrow-cpp")
        pyarrow = _conda_package(meta_dir, "pyarrow")
        r_arrow = _conda_package(meta_dir, "r-arrow")
        if arrow is None and pyarrow is None and r_arrow is None:
            return False
        if manifest is None:
            return True

        expected = manifest["arrow"]["version"]
        if arrow is not None and arrow["version"] != expected:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs arrow-cpp "
                f"{arrow['version']}, but the bundled Arrow runtime is built against "
                f"{expected}. Install arrow-cpp={expected} in that prefix, or rebuild "
                f"the runtime for this version with `scripts/build-arrow-wasm.sh` and "
                f"`scripts/stage-arrow-assets.py`."
            )
        if _conda_package(meta_dir, "xeus-python") is not None and pyarrow is None:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs xeus-python and "
                f"arrow-cpp={expected}, but not pyarrow={expected}. Install "
                f"pyarrow={expected} so Python Arrow directives work."
            )
        if pyarrow is not None and pyarrow["version"] != expected:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs pyarrow "
                f"{pyarrow['version']}, but the bundled Arrow runtime is built against "
                f"{expected}. Install pyarrow={expected} in that prefix."
            )
        if _conda_package(meta_dir, "xeus-r") is not None and r_arrow is None:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs xeus-r and "
                f"arrow-cpp={expected}, but not r-arrow={expected}. Install "
                f"r-arrow={expected} so R Arrow directives work."
            )
        if r_arrow is not None and r_arrow["version"] != expected:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs r-arrow "
                f"{r_arrow['version']}, but the bundled Arrow runtime is built against "
                f"{expected}. Install r-arrow={expected} in that prefix."
            )

        # Validate the kernel runtime groups that are actually installed. An
        # Arrow-enabled prefix need not include all three kernels.
        runtime = manifest.get("runtime", {})
        runtime_builds = manifest.get("runtime_builds", {})
        for kernel, packages in RUNTIME_GROUPS.items():
            if _conda_package(meta_dir, kernel) is None:
                continue
            for package in packages:
                recorded = runtime.get(package)
                if recorded is None:
                    continue
                installed = _conda_package(meta_dir, package)
                if installed is None or installed["version"] != recorded:
                    found = (
                        f"is missing {package}"
                        if installed is None
                        else f"installs {package} {installed['version']}"
                    )
                    raise RuntimeError(
                        f"polyglott: the wasm prefix {prefix} {found}, but the bundled "
                        f"Arrow runtime was verified with {package}={recorded}. "
                        f"Recreate the prefix from .github/wasm-environment.yml or "
                        f"rebuild the runtime for the installed kernel stack."
                    )
                expected_build = runtime_builds.get(package)
                if expected_build and installed["build"] != expected_build:
                    raise RuntimeError(
                        f"polyglott: the wasm prefix {prefix} installs {package} "
                        f"{installed['version']} build {installed['build']}, but the "
                        f"bundled Arrow runtime was verified with build "
                        f"{expected_build}. Install {package}={installed['version']}={expected_build}."
                    )
        # xeus is the shared runtime for every Xeus kernel and must match
        # whenever the prefix uses Arrow; kernel-specific groups below are
        # validated only when that kernel is installed.
        recorded = runtime.get("xeus")
        installed = _conda_package(meta_dir, "xeus")
        if recorded is not None and (installed is None or installed["version"] != recorded):
            found = "is missing xeus" if installed is None else f"installs xeus {installed['version']}"
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} {found}, but the bundled "
                f"Arrow runtime was verified with xeus={recorded}. Recreate the prefix "
                f"from .github/wasm-environment.yml or rebuild the runtime."
            )

        emscripten = _conda_package(meta_dir, "emscripten-abi") or _conda_package(
            meta_dir, "emscripten"
        )
        if emscripten is None:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} installs Arrow but no "
                f"emscripten-abi package, so its WebAssembly ABI cannot be compared "
                f"with the bundled Arrow runtime (emscripten "
                f"{manifest['emscripten']['version']}). Create the prefix from "
                f".github/wasm-environment.yml."
            )
        if emscripten["version"] != manifest["emscripten"]["version"]:
            raise RuntimeError(
                f"polyglott: the wasm prefix {prefix} uses emscripten-abi "
                f"{emscripten['version']}, but the bundled Arrow runtime is built with "
                f"emscripten {manifest['emscripten']['version']}. Install "
                f"emscripten-abi {manifest['emscripten']['version']} (see "
                f".github/wasm-environment.yml) or rebuild the runtime."
            )
        return True

    def _check_environment_files(self, xeus, manifest: dict | None) -> bool:
        """Reject environment files that cannot install the bundled Arrow runtime.

        Returns whether any of them asks for Arrow. Environments solved from an
        environment file only expose their resolved packages while the Xeus addon
        builds them, so the requested pins are checked instead.
        """
        if xeus.prefix:
            # the Xeus addon ignores environment files when a prefix is given
            return False
        lite_dir = Path(self.manager.lite_dir)
        if xeus.environment_file:
            paths = [
                entry if Path(entry).is_absolute() else lite_dir / entry
                for entry in xeus.environment_file
            ]
        else:
            paths = [
                candidate
                for candidate in (lite_dir / "environment.yml", lite_dir / "environment.yaml")
                if candidate.is_file()
            ]

        requested = False
        for path in paths:
            if not path.is_file():
                continue
            dependencies = [
                (match["name"], match["spec"])
                for line in path.read_text(encoding="utf-8").splitlines()
                if (match := DEPENDENCY.match(line)) is not None
            ]
            names = {name for name, _ in dependencies}
            if names.isdisjoint(ARROW_DEPENDENCIES):
                continue
            requested = True
            if manifest is None:
                continue
            for name, spec in dependencies:
                if name in ARROW_DEPENDENCIES:
                    expected = manifest["arrow"]["version"]
                elif name in R_BUILD_PACKAGES and "r-arrow" in names:
                    # the rest of the R ABI has its own versions
                    expected = manifest.get("runtime", {}).get(name)
                else:
                    continue
                build = None
                if name in R_BUILD_PACKAGES:
                    build = manifest.get("runtime_builds", {}).get(name)
                if (expected is None or pinned_version(spec) == expected) and (
                    build is None or pinned_build(spec) == build
                ):
                    continue
                verified = f"{name} {expected}" + (f" build {build}" if build else "")
                pin = f"{name}={expected}" + (f"={build}" if build else "")
                raise RuntimeError(
                    f"polyglott: {path} requests {name} {spec or '(unpinned)'}, but the "
                    f"bundled Arrow runtime was verified with {verified}. Pin exactly "
                    f"{pin} in {path}, or rebuild the runtime with "
                    f"`scripts/build-arrow-wasm.sh` and `scripts/stage-arrow-assets.py`."
                )
        return requested
