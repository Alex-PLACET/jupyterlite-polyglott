#!/usr/bin/env bash
# Link an Arrow C++ side module against an emscripten webassembly prefix.
#
#   scripts/build-arrow-wasm.sh WASM_PREFIX OUTPUT_FILE
#
# The prefix must contain arrow-cpp headers and static libraries; see
# .github/wasm-environment.yml. The toolchain must be the emscripten release
# the prefix was built with (.github/build-environment.yml), because the
# module shares the kernel's WebAssembly ABI.
set -euo pipefail

prefix=${1:?usage: build-arrow-wasm.sh WASM_PREFIX OUTPUT_FILE}
output=${2:?usage: build-arrow-wasm.sh WASM_PREFIX OUTPUT_FILE}

expected_emscripten=${POLYGLOTT_EMSCRIPTEN_VERSION:-4.0.9}
expected_arrow=${POLYGLOTT_ARROW_VERSION:-23.0.0}

die() {
  echo "build-arrow-wasm: error: $*" >&2
  exit 1
}

[[ -d $prefix ]] || die "wasm prefix '$prefix' is not a directory"
[[ -f $prefix/include/arrow/util/config.h ]] ||
  die "Arrow headers are missing from '$prefix'; install arrow-cpp=$expected_arrow (see .github/wasm-environment.yml)"
[[ -f $prefix/lib/pkgconfig/arrow.pc ]] ||
  die "arrow.pc is missing from '$prefix/lib/pkgconfig'; reinstall arrow-cpp=$expected_arrow"

command -v em++ >/dev/null ||
  die "em++ is not on PATH; activate the emscripten=$expected_emscripten build environment (see .github/build-environment.yml)"
command -v pkg-config >/dev/null ||
  die "pkg-config is not on PATH; install pkg-config (see .github/build-environment.yml)"

emscripten_version=$(em++ --version | head -n 1 | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
[[ $emscripten_version == "$expected_emscripten" ]] ||
  die "em++ reports '$emscripten_version', but the Arrow prefix requires $expected_emscripten; activate the matching environment"

export PKG_CONFIG_PATH="$prefix/lib/pkgconfig"
arrow_version=$(pkg-config --modversion arrow) ||
  die "pkg-config cannot find arrow.pc in '$prefix/lib/pkgconfig'"
[[ $arrow_version == "$expected_arrow" ]] ||
  die "the prefix ships Arrow $arrow_version, but this module targets $expected_arrow"

# Arrow's pkg-config file includes -pthread, but xeus-cpp uses unshared memory.
read -r -a arrow_libs <<< "$(pkg-config --static --libs arrow)"
libs=()
for arg in "${arrow_libs[@]}"; do
  if [[ $arg != -pthread ]]; then
    libs+=("$arg")
  fi
done

mkdir -p "$(dirname "$output")"
em++ -sSIDE_MODULE=1 \
  -Wl,--whole-archive "$prefix/lib/libarrow.a" -Wl,--no-whole-archive \
  -Wl,--start-group "${libs[@]}" -Wl,--end-group \
  -o "$output"
