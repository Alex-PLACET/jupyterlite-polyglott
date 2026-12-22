# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

"""Checks for the Arrow runtime bundling and its XeusAddon mounts."""

import json
import sys
from pathlib import Path

import pytest

from jupyterlite_core.manager import LiteManager
from jupyterlite_polyglott import add_on

MANIFEST = {
    "format": 1,
    "arrow": {"version": "23.0.0"},
    "pyarrow": {"version": "23.0.0"},
    "r-arrow": {"version": "23.0.0"},
    "emscripten": {"version": "4.0.9"},
}


@pytest.fixture
def assets(tmp_path, monkeypatch):
    """A minimal staged runtime: the module content is irrelevant to mounting."""
    root = tmp_path / "_wasm"
    (root / "lib").mkdir(parents=True)
    (root / "include" / "arrow").mkdir(parents=True)
    (root / "lib" / "libarrow_polyglott.so").write_bytes(b"\0asm")
    (root / "include" / "arrow" / "api.h").write_text("// arrow")
    import hashlib

    header_digest, header_count = add_on.tree_digest(root / "include" / "arrow")
    manifest = {
        **MANIFEST,
        "module": {
            "path": "lib/libarrow_polyglott.so",
            "sha256": hashlib.sha256(b"\0asm").hexdigest(),
            "size": 4,
        },
        "headers": {
            "path": "include/arrow",
            "sha256": header_digest,
            "files": header_count,
        },
    }
    (root / "manifest.json").write_text(json.dumps(manifest))
    monkeypatch.setenv(add_on.ASSETS_ENV, str(root))
    return root


def prefix_with(tmp_path, *packages):
    """A fake wasm prefix whose conda-meta holds ``(name, version)`` pairs."""
    prefix = tmp_path / "prefix"
    (prefix / "conda-meta").mkdir(parents=True, exist_ok=True)
    for name, version in packages:
        (prefix / "conda-meta" / f"{name}-{version}-build_0.json").write_text(
            json.dumps({"version": version, "build": "build_0"})
        )
    return prefix


def run(manager):
    add_on.PolyglottArrowAddon(manager=manager).pre_build(manager)


def xeus_manager(tmp_path, prefixes=(), environment_files=(), mounts=()):
    manager = LiteManager(lite_dir=tmp_path)
    xeus = type(
        "Xeus",
        (),
        {
            "prefix": [str(path) for path in prefixes],
            "environment_file": [str(path) for path in environment_files],
            "mounts": list(mounts),
        },
    )()
    manager._addons = {add_on.XEUS_ADDON: xeus}
    return manager, xeus


def test_mounts_bundled_runtime(tmp_path, assets):
    manager, xeus = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    run(manager)
    assert [mount.rsplit(":", 1)[-1] for mount in xeus.mounts] == ["/lib", "/include/arrow"]
    assert str(assets / "lib" / "libarrow_polyglott.so") in xeus.mounts[0]


def test_prefix_without_arrow_is_untouched(tmp_path, assets):
    manager, xeus = xeus_manager(tmp_path, prefixes=[prefix_with(tmp_path, ("xeus-python", "0.19.0"))])
    run(manager)
    assert xeus.mounts == []


def test_environment_file_without_arrow_is_untouched(tmp_path, assets):
    environment = tmp_path / "environment.yml"
    environment.write_text("dependencies:\n  - xeus-python\n")
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert xeus.mounts == []


def test_environment_file_requesting_other_r_arrow_fails(tmp_path, assets):
    (tmp_path / "environment.yml").write_text("dependencies:\n  - r-arrow =22.0.0\n")
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match=r"r-arrow =22\.0\.0"):
        run(manager)


def test_environment_file_pinning_bundled_r_arrow_mounts(tmp_path, assets):
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - r-arrow =23.0.0=h072c4ef_1\n  - xeus-r\n"
    )
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert len(xeus.mounts) == 2


def test_prefix_with_xeus_r_but_missing_r_arrow_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[
            prefix_with(
                tmp_path,
                ("arrow-cpp", "23.0.0"),
                ("xeus-r", "0.11.0"),
                ("emscripten-abi", "4.0.9"),
            )
        ],
    )
    with pytest.raises(RuntimeError, match="not r-arrow=23.0.0"):
        run(manager)


def test_prefix_with_other_r_arrow_version_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[
            prefix_with(
                tmp_path,
                ("arrow-cpp", "23.0.0"),
                ("r-arrow", "22.0.0"),
                ("emscripten-abi", "4.0.9"),
            )
        ],
    )
    with pytest.raises(RuntimeError, match="r-arrow 22.0.0"):
        run(manager)


def test_environment_file_requesting_other_arrow_fails(tmp_path, assets):
    (tmp_path / "environment.yml").write_text("dependencies:\n  - pyarrow =22.0.0\n")
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match=r"pyarrow =22\.0\.0"):
        run(manager)


def test_environment_file_pinning_bundled_arrow_mounts(tmp_path, assets):
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - xeus-python\n  - pyarrow =23.0.0\n  - arrow-cpp =23.0.0\n"
    )
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert len(xeus.mounts) == 2


@pytest.mark.parametrize(
    "spec",
    ["!=23.0.0", "!=23", ">=23", ">=23,<24", "=23", "*", "23.*", ""],
)
def test_environment_file_inexact_arrow_pin_fails(tmp_path, assets, spec):
    pin = f" {spec}" if spec else ""
    (tmp_path / "environment.yml").write_text(f"dependencies:\n  - pyarrow{pin}\n")
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="Pin exactly pyarrow=23.0.0"):
        run(manager)


def test_environment_file_other_patch_version_fails(tmp_path, assets):
    (tmp_path / "environment.yml").write_text("dependencies:\n  - arrow-cpp =23.0.1\n")
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="arrow-cpp =23.0.1"):
        run(manager)


def test_prefix_with_other_emscripten_patch_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.8"))]
    )
    with pytest.raises(RuntimeError, match="emscripten-abi 4.0.8"):
        run(manager)


def test_unrelated_mount_of_lib_keeps_bundled_module(tmp_path, assets):
    manager, xeus = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))],
        mounts=["/somewhere/else.so:/lib"],
    )
    run(manager)
    assert "/somewhere/else.so:/lib" in xeus.mounts
    assert str(assets / "lib" / "libarrow_polyglott.so") + ":/lib" in xeus.mounts
    assert len(xeus.mounts) == 3


def test_identical_mounts_are_not_duplicated(tmp_path, assets):
    module = assets / "lib" / "libarrow_polyglott.so"
    manager, xeus = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))],
        mounts=[f"{module}:/lib"],
    )
    run(manager)
    assert xeus.mounts.count(f"{module}:/lib") == 1
    assert len(xeus.mounts) == 2


def test_prefix_with_other_arrow_version_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "22.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="arrow-cpp 22.0.0"):
        run(manager)


def test_prefix_with_other_emscripten_abi_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "5.0.1"))]
    )
    with pytest.raises(RuntimeError, match="emscripten-abi 5.0.1"):
        run(manager)


def test_arrow_site_without_bundled_runtime_fails(tmp_path, monkeypatch):
    monkeypatch.setenv(add_on.ASSETS_ENV, str(tmp_path / "absent"))
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="stage-arrow-assets.py"):
        run(manager)


def test_non_arrow_site_without_bundled_runtime_is_untouched(tmp_path, monkeypatch):
    monkeypatch.setenv(add_on.ASSETS_ENV, str(tmp_path / "absent"))
    manager, xeus = xeus_manager(tmp_path, prefixes=[prefix_with(tmp_path, ("xeus-python", "0.19.0"))])
    run(manager)
    assert xeus.mounts == []


def test_site_without_xeus_is_untouched(tmp_path, assets):
    manager = LiteManager(lite_dir=tmp_path)
    manager._addons = {}
    run(manager)


def test_checksum_mismatch_fails(tmp_path, assets):
    (assets / "lib" / "libarrow_polyglott.so").write_bytes(b"tampered")
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="checksum"):
        run(manager)


def test_headers_checksum_mismatch_fails(tmp_path, assets):
    (assets / "include" / "arrow" / "api.h").write_text("// tampered")
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="headers.*checksum"):
        run(manager)


def test_headers_count_mismatch_fails(tmp_path, assets):
    (assets / "include" / "arrow" / "extra.h").write_text("// extra")
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="headers.*checksum"):
        run(manager)


def test_non_wasm_module_fails_even_with_matching_checksum(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["module"]["sha256"] = add_on.hashlib.sha256(b"nope").hexdigest()
    manifest_path.write_text(json.dumps(manifest))
    (assets / "lib" / "libarrow_polyglott.so").write_bytes(b"nope")
    manager, _ = xeus_manager(
        tmp_path, prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))]
    )
    with pytest.raises(RuntimeError, match="not a WebAssembly"):
        run(manager)


def test_prefix_with_xeus_python_but_missing_pyarrow_fails(tmp_path, assets):
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[
            prefix_with(
                tmp_path,
                ("arrow-cpp", "23.0.0"),
                ("xeus-python", "0.19.0"),
                ("emscripten-abi", "4.0.9"),
            )
        ],
    )
    with pytest.raises(RuntimeError, match="not pyarrow=23.0.0"):
        run(manager)


def test_prefix_with_different_verified_runtime_stack_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6"}
    manifest_path.write_text(json.dumps(manifest))
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[
            prefix_with(
                tmp_path,
                ("arrow-cpp", "23.0.0"),
                ("pyarrow", "23.0.0"),
                ("xeus", "7.0.0"),
                ("emscripten-abi", "4.0.9"),
            )
        ],
    )
    with pytest.raises(RuntimeError, match="xeus 7.0.0.*verified with xeus=6.0.6"):
        run(manager)


def test_prefix_with_missing_verified_runtime_package_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6"}
    manifest_path.write_text(json.dumps(manifest))
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("emscripten-abi", "4.0.9"))],
    )
    with pytest.raises(RuntimeError, match="missing xeus.*verified with xeus=6.0.6"):
        run(manager)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))


def test_python_cpp_prefix_without_r_kernel_mounts(tmp_path, assets):
    """A prefix with only Python/C++ Arrow kernels need not install R."""
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6", "python": "3.13.1", "xeus-python": "0.19.0",
                           "pyarrow": "23.0.0", "cppinterop": "1.9.0",
                           "xeus-cpp": "0.10.0"}
    manifest["runtime_builds"] = {"r-base": "h6cbd16e_3"}
    manifest_path.write_text(json.dumps(manifest))
    manager, xeus = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("pyarrow", "23.0.0"),
                              ("python", "3.13.1"), ("xeus-python", "0.19.0"),
                              ("cppinterop", "1.9.0"), ("xeus-cpp", "0.10.0"),
                              ("xeus", "6.0.6"), ("emscripten-abi", "4.0.9"))],
    )
    run(manager)
    assert len(xeus.mounts) == 2


def test_prefix_with_other_r_base_build_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6", "r-base": "4.5.2", "r-arrow": "23.0.0",
                           "xeus-r": "0.11.0"}
    manifest["runtime_builds"] = {"r-base": "h6cbd16e_3"}
    manifest_path.write_text(json.dumps(manifest))
    prefix = prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("r-arrow", "23.0.0"),
                         ("r-base", "4.5.2"), ("xeus-r", "0.11.0"), ("xeus", "6.0.6"),
                         ("emscripten-abi", "4.0.9"))
    path = next((prefix / "conda-meta").glob("r-base-*.json"))
    meta = json.loads(path.read_text())
    meta["build"] = "hother_0"
    path.write_text(json.dumps(meta))
    manager, _ = xeus_manager(tmp_path, prefixes=[prefix])
    with pytest.raises(RuntimeError, match="r-base.*build.*hother_0"):
        run(manager)


def test_environment_file_unpinned_r_build_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1"}
    manifest_path.write_text(json.dumps(manifest))
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - xeus-r\n  - r-arrow =23.0.0\n"
    )
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="build h072c4ef_1"):
        run(manager)


def test_prefix_with_python_only_arrow_does_not_require_r_packages(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6", "python": "3.13.1", "xeus-python": "0.19.0",
                           "pyarrow": "23.0.0"}
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1", "r-base": "h6cbd16e_3",
                                  "xeus-r": "r452_h35157d8_0"}
    manifest_path.write_text(json.dumps(manifest))
    manager, xeus = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("pyarrow", "23.0.0"),
                              ("python", "3.13.1"), ("xeus-python", "0.19.0"),
                              ("xeus", "6.0.6"), ("emscripten-abi", "4.0.9"))],
    )
    run(manager)
    assert len(xeus.mounts) == 2


def test_prefix_with_cpp_only_arrow_does_not_require_python_or_r(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6", "cppinterop": "1.9.0", "xeus-cpp": "0.10.0",
                           "arrow-cpp": "23.0.0"}
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1", "r-base": "h6cbd16e_3",
                                  "xeus-r": "r452_h35157d8_0"}
    manifest_path.write_text(json.dumps(manifest))
    manager, xeus = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("cppinterop", "1.9.0"),
                              ("xeus-cpp", "0.10.0"), ("xeus", "6.0.6"),
                              ("emscripten-abi", "4.0.9"))],
    )
    run(manager)
    assert len(xeus.mounts) == 2


def test_prefix_with_r_kernel_requires_matching_exact_build(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"xeus": "6.0.6", "r-base": "4.5.2", "r-arrow": "23.0.0",
                           "xeus-r": "0.11.0"}
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1", "r-base": "h6cbd16e_3",
                                  "xeus-r": "r452_h35157d8_0"}
    manifest_path.write_text(json.dumps(manifest))
    manager, _ = xeus_manager(
        tmp_path,
        prefixes=[prefix_with(tmp_path, ("arrow-cpp", "23.0.0"), ("r-arrow", "23.0.0"),
                              ("r-base", "4.5.2"), ("xeus-r", "0.11.0"),
                              ("xeus", "6.0.6"), ("emscripten-abi", "4.0.9"))],
    )
    with pytest.raises(RuntimeError, match="build h6cbd16e_3"):
        run(manager)


def test_environment_file_r_arrow_unpinned_build_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1"}
    manifest_path.write_text(json.dumps(manifest))
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - xeus-r\n  - r-arrow =23.0.0\n"
    )
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="build h072c4ef_1"):
        run(manager)


def stage_r_runtime(assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"] = {"r-base": "4.5.2", "r-arrow": "23.0.0", "xeus-r": "0.11.0"}
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1", "r-base": "h6cbd16e_3",
                                  "xeus-r": "r452_h35157d8_0"}
    manifest_path.write_text(json.dumps(manifest))


def test_environment_file_exact_r_stack_pins_mount(tmp_path, assets):
    """R packages are compared with their own versions, not Arrow's."""
    stage_r_runtime(assets)
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - r-arrow =23.0.0=h072c4ef_1\n"
        "  - r-base =4.5.2=h6cbd16e_3\n  - xeus-r =0.11.0=r452_h35157d8_0\n"
    )
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert len(xeus.mounts) == 2


def test_environment_file_other_r_base_version_fails(tmp_path, assets):
    stage_r_runtime(assets)
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - r-arrow =23.0.0=h072c4ef_1\n  - r-base =4.5.3=h6cbd16e_3\n"
    )
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="Pin exactly r-base=4.5.2=h6cbd16e_3"):
        run(manager)


@pytest.mark.parametrize(
    "dependencies",
    ["  - xeus-r\n", "  - xeus-r\n  - r-base\n"],
)
def test_environment_file_r_site_without_arrow_is_untouched(tmp_path, assets, dependencies):
    stage_r_runtime(assets)
    (tmp_path / "environment.yml").write_text(f"dependencies:\n{dependencies}")
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert xeus.mounts == []


def test_environment_file_python_arrow_leaves_r_unpinned(tmp_path, assets):
    """Without r-arrow the R kernel is outside the Arrow ABI."""
    stage_r_runtime(assets)
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - pyarrow =23.0.0\n  - xeus-r\n  - r-base\n"
    )
    manager, xeus = xeus_manager(tmp_path)
    run(manager)
    assert len(xeus.mounts) == 2


def test_environment_file_r_arrow_wrong_build_fails(tmp_path, assets):
    manifest_path = assets / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime_builds"] = {"r-arrow": "h072c4ef_1"}
    manifest_path.write_text(json.dumps(manifest))
    (tmp_path / "environment.yml").write_text(
        "dependencies:\n  - xeus-r\n  - r-arrow =23.0.0=wrongbuild\n"
    )
    manager, _ = xeus_manager(tmp_path)
    with pytest.raises(RuntimeError, match="build h072c4ef_1"):
        run(manager)
