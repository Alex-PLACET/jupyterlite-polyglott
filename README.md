# jupyterlite-polyglott

[![Github Actions Status](https://github.com/DerThorsten/jupyterlite-polyglott/workflows/Build/badge.svg)](https://github.com/DerThorsten/jupyterlite-polyglott/actions/workflows/build.yml)

A multi language polyglott meta kernel for JupyterLite

## Requirements

- JupyterLite >= 0.6.0

## Install

```bash
pip install jupyterlite-polyglott jupyterlite-xeus
```

Point JupyterLite at an Emscripten WebAssembly prefix that provides the
kernels, then build the site:

```bash
jupyter lite build --XeusAddon.prefix "$WASM_PREFIX_DIR"
```

The prefix is an ordinary `micromamba`/`conda` environment for
`--platform=emscripten-wasm32`; `.github/wasm-environment.yml` is an example
that provides `xeus-python`, `xeus-cpp`, `xeus-r` and the Arrow packages. Every
kernel `%%kernel <name>` uses must be installed in that prefix. Plain
JupyterLite sites without wasm kernels keep working with a bare
`jupyter lite build`.

## Sharing Arrow variables

The Python, C++ and R (`xr`) kernels can exchange Apache Arrow arrays, record
batches and tables using `%export` and `%import` directives immediately after
`%%kernel`. Imported values may be renamed, so kernels can disagree on what a
variable is called:

```python
%%kernel xeus-python
%export data
import pyarrow as pa
data = pa.table({"value": [1, None, 3]})
```

```cpp
%%kernel xeus-cpp
%import data from xeus-python as input_data
%export result
auto result = input_data->Slice(0, 2);
```

```python
%%kernel xeus-python
%import result from xeus-cpp
result.to_pydict()
```

```r
%%kernel xr
%import data from xeus-python as r_data
%export r_result
r_result <- r_data$Slice(0, 2)
```

`%import <name> from <kernel> as <alias>` binds the imported value to `<alias>`;
without `as <alias>` the name stays `<name>`. To see which variables are
currently available to import, run `%exports from <kernel>` in a cell by itself.
Missing exports report the available names from the requested kernel.

Snapshots left by crashed or closed sessions are removed when another session
next performs an Arrow transfer; snapshots belonging to open sessions are kept.
Arrow transfers for the same child kernel run one at a time.

The installed kernels may instead be named `xpython`, `xcpp17` (or
`xcpp20`/`xcpp23`) and `xeus-r`; those names work in both directives. R values
are `arrow::Array`, `arrow::RecordBatch` and `arrow::Table` objects from the
R `arrow` package, and R transfers use the same uncompressed Arrow IPC files as
Python and C++. Exports are snapshots, not live references. The kernels need a synchronized working directory; Arrow
IPC files are stored there and may persist after the notebook closes. Transfers
may copy data.

### Building a site with Arrow support

Released `jupyterlite-polyglott` packages already contain the Arrow C++ side
module and the Arrow C++ headers that the `%%kernel xeus-cpp` kernel compiles
against. You only need a wasm prefix whose Arrow packages match the bundled
runtime; the package adds the mounts to the Xeus environment itself:

```bash
jupyter lite build --XeusAddon.prefix "$WASM_PREFIX_DIR"
```

The bundled runtime is Arrow 23 built with Emscripten 4.0.9. A site build fails
with an explanatory message when the prefix installs another Arrow version or
another Emscripten ABI, or when an `environment.yml` does not pin the bundled
version. Build the prefix from `.github/wasm-environment.yml` to get matching
`pyarrow`, `r-arrow`, `arrow-cpp` and `emscripten-abi` packages. `r-arrow`
23.0.0 build `h072c4ef_1` is required for `xeus-r` (it targets R 4.5.2).

Sites that install no Arrow package (no `pyarrow`/`arrow-cpp`/`r-arrow` in the
prefix and none requested by `environment.yml`) are built unchanged and cannot
use the Arrow directives. Every site that does install Arrow gets the bundled
runtime, so an installation whose package is missing it always fails the build.

#### Building the runtime from source

To rebuild the runtime for another Arrow release, or to work on the Arrow
bindings, create the Emscripten build environment from
`.github/build-environment.yml` and a wasm prefix from
`.github/wasm-environment.yml`, then stage the module and headers into the
package before packaging:

```bash
python scripts/stage-arrow-assets.py --prefix "$WASM_PREFIX_DIR" --build
python -m build            # wheel and sdist include the staged runtime
python scripts/stage-arrow-assets.py --verify dist/jupyterlite_polyglott-*
```

`--build` links `libarrow_polyglott.so` with `scripts/build-arrow-wasm.sh`, which
requires the matching `em++` and `pkg-config` and refuses a prefix whose
`arrow-cpp`/`emscripten-abi` versions differ from the ones this package targets
(`POLYGLOTT_ARROW_VERSION`, `POLYGLOTT_EMSCRIPTEN_VERSION`). Packaging without a
staged runtime always fails; there is no way to build an archive that omits it.
`--verify` checks the manifests and checksums inside built archives. When
`POLYGLOTT_WASM_PREFIX` points at a wasm prefix, packaging stages the runtime
on its own instead of failing.

## Uninstall

To remove the extension, execute:

```bash
pip uninstall jupyterlite-polyglott
```

## Contributing

### Development install

Note: You will need NodeJS to build the extension package.

The `jlpm` command is JupyterLab's pinned version of
[yarn](https://yarnpkg.com/) that is installed with JupyterLab. You may use
`yarn` or `npm` in lieu of `jlpm` below.

```bash
# Clone the repo to your local environment
# Change directory to the jupyterlite-polyglott directory
# Install package in development mode
python -m pip install -e .

# Link your development version of the extension with JupyterLab
jupyter labextension develop . --overwrite

# Rebuild extension Typescript source after making changes
jlpm run build
```

You can watch the source directory and run JupyterLab at the same time in different terminals to watch for changes in the extension's source and automatically rebuild the extension.

```bash
# Watch the source directory in one terminal, automatically rebuilding when needed
jlpm run watch
# Run JupyterLab in another terminal
jupyter lab
```

With the watch command running, every saved change will immediately be built locally and available in your running JupyterLab. Refresh JupyterLab to load the change in your browser (you may need to wait several seconds for the extension to be rebuilt).

### Development uninstall

```bash
pip uninstall jupyterlite-polyglott
```

In development mode, you will also need to remove the symlink created by `jupyter labextension develop`
command. To find its location, you can run `jupyter labextension list` to figure out where the `labextensions`
folder is located. Then you can remove the symlink named `@DerThorsten/jupyterlite-polyglott` within that folder.

### Packaging the extension

See [RELEASE](RELEASE.md)
