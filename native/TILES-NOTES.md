# Tiles: measured notes

What the `vision` feature costs as measured before the branch moved to `/tmp/wt-vision-bridge`,
and what was not measured. Every size below was read from a build on this machine; the
dependency list comes from the lockfile. Nothing here is an estimate.

## Size of the addon with the feature on and off

Machine: an Apple Silicon Mac, `arm64`. The addon built there as
`target/release/libturno_native.dylib`. A `.node` is the same crate built with the same flags
and the platform's extension, so this number stands in for a comparison made on one machine; a
Linux `.node` is a different link (a different libc, a different linker, a different set of
system libraries), and its size has to be measured on Linux.

| Build | File | Bytes |
|---|---|---|
| Default | `libturno_native.dylib` | 1,964,368 |
| With `vision` | `libturno_native.dylib` | 29,500,720 |

The difference is 27,536,352 bytes: tract-onnx and its graph runtime compiled in. The weights
are not part of it; a model file is installed by the person and loaded from disk.

## Cargo.lock

`Cargo.lock` did not change. The `vision` feature reaches `tract-onnx = 0.23.12`, which the
lockfile already pinned, so the feature adds no dependency. The tract crates the lockfile holds:
`tract-core`, `tract-data`, `tract-extra`, `tract-hir`, `tract-linalg`, `tract-nnef`,
`tract-onnx`, `tract-onnx-opl`, `tract-transformers`.

## glibc floor of the Linux addon

Not measured here: the numbers come from CI on Linux, which fills this section. To read them
from the built addon (`turno-native.linux-x64-gnu.node`):

    readelf -sW --dyn-syms turno-native.linux-x64-gnu.node | grep -oE 'GLIBC_[0-9.]+' | sort -uV | tail -1
    readelf -V turno-native.linux-x64-gnu.node | grep -A1 'Name: GLIBC_' | grep -oE 'GLIBC_[0-9.]+' | sort -uV | tail -1

The highest `GLIBC_x.y` either prints is the floor: the oldest glibc the addon loads on. `objdump
-T` shows the same versions on the left of each symbol.

## What was exercised before the first push

- `cargo test --locked`: the default build, which does not compile the feature.
- `cargo test --locked -p turno-captcha-core --features vision`: the grid read with fake
  classifiers and with the test graph in `tests/fixtures/tile_test.onnx`.
- A Node load of the `vision` build at that point: the exports were there and the test graph
  answered. The exports were renamed since and have not been loaded from a build.

These tests ran on that Mac before the rule of no local builds; the checks after it are CI's.
