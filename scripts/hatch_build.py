"""Hatch build hook: make sure packaged wheels and sdists carry the Arrow runtime.

The runtime is staged into ``jupyterlite_polyglott/_wasm`` by
``scripts/stage-arrow-assets.py``; ``pyproject.toml`` lists that directory as a
build artifact so git-ignored assets still reach both archives. When the assets
are missing, the hook builds them if ``POLYGLOTT_WASM_PREFIX`` points at an
Emscripten wasm prefix (as the CI staging action exports), so release builds
stay self-contained without relying on untracked files surviving a checkout.
Otherwise it fails, because such a package could not run the Arrow directives.

Editable installs read the staged directory in place instead; there is no way
to build an archive that silently omits the runtime.
"""

import os
import subprocess
import sys
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface

ASSETS = "jupyterlite_polyglott/_wasm/manifest.json"
STAGE_SCRIPT = "scripts/stage-arrow-assets.py"
PREFIX_ENV = "POLYGLOTT_WASM_PREFIX"


class ArrowAssetsBuildHook(BuildHookInterface):
    def initialize(self, version, build_data):
        if version == "editable":
            return
        root = Path(self.root)
        if (root / ASSETS).is_file():
            return

        prefix = os.environ.get(PREFIX_ENV)
        if prefix:
            subprocess.run(  # noqa: S603
                [sys.executable, str(root / STAGE_SCRIPT), "--prefix", prefix, "--build"],
                check=True,
                cwd=root,
            )
            if (root / ASSETS).is_file():
                return

        message = (
            f"{ASSETS} is missing, so this package would ship without the Arrow "
            f"WebAssembly runtime. Stage it with "
            f"`python scripts/stage-arrow-assets.py --prefix <wasm prefix> --build` "
            f"(see README.md) or set {PREFIX_ENV} to a wasm prefix so packaging "
            f"stages it."
        )
        raise RuntimeError(message)
