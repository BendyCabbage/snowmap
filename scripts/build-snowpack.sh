#!/bin/bash
# Build SNOWPACK 3.7.0 and MeteoIO 2.11.0 (the versions in SLF's macOS release, which the local
# pipeline uses) from SLF's git tags and install them under PREFIX. Used by CI on Linux; also
# works on macOS.
#
# Usage: scripts/build-snowpack.sh PREFIX
# Then:  SNOWPACK_BIN=PREFIX/bin/snowpack, with PREFIX/lib on LD_LIBRARY_PATH (Linux).
set -euo pipefail

METEOIO_TAG=MeteoIO-2.11.0
SNOWPACK_TAG=Snowpack-3.7.0
PREFIX="$(mkdir -p "${1:?usage: $0 PREFIX}" && cd "$1" && pwd)"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"
SRC="$(mktemp -d)"
trap 'rm -rf "$SRC"' EXIT

case "$(uname)" in
  Darwin) LIBEXT=dylib ;;
  *) LIBEXT=so ;;
esac

git clone --quiet --depth 1 --branch "$METEOIO_TAG" https://git.wsl.ch/snow-models/meteoio.git "$SRC/meteoio"
cmake -S "$SRC/meteoio" -B "$SRC/meteoio/build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" -DBUILD_TESTING=OFF -Wno-dev
cmake --build "$SRC/meteoio/build" -j "$JOBS"
cmake --install "$SRC/meteoio/build"

git clone --quiet --depth 1 --branch "$SNOWPACK_TAG" https://git.wsl.ch/snow-models/snowpack.git "$SRC/snowpack"
cmake -S "$SRC/snowpack" -B "$SRC/snowpack/build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" -DBUILD_TESTING=OFF -Wno-dev \
  -DMETEOIO_LIBRARY="$PREFIX/lib/libmeteoio.$LIBEXT" -DMETEOIO_INCLUDE_DIR="$PREFIX/include"
cmake --build "$SRC/snowpack/build" -j "$JOBS"
cmake --install "$SRC/snowpack/build"

export LD_LIBRARY_PATH="$PREFIX/lib:${LD_LIBRARY_PATH:-}" DYLD_LIBRARY_PATH="$PREFIX/lib:${DYLD_LIBRARY_PATH:-}"
"$PREFIX/bin/snowpack" --version
