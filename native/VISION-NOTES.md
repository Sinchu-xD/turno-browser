# Vision: measured notes

What the `vision` feature costs as measured on this machine, and what was not measured. Every
number below was read from the build output; nothing here is an estimate.

## Size of the addon with the feature on and off

Platform: macOS on Apple Silicon (`arm64`), Darwin 27.2.0. The addon builds here as
`target/release/libturno_native.dylib`; it is the same Rust objects a Linux `.node` is linked
from, so the difference below is the feature's code, not the platform's.

| Build | File | Bytes |
|---|---|---|
| Default (`cargo build --locked --release`) | `libturno_native.dylib` | 1,964,368 |
| With `vision` (`cargo build --locked --release --features turno-native/vision`) | `libturno_native.dylib` | 29,500,720 |

The difference is 27,536,352 bytes, tract-onnx and its graph runtime compiled in. The weights are
not part of it: a model file is installed by the person and loaded from disk.

## Cargo.lock

`Cargo.lock` did not change. The `vision` feature reaches `tract-onnx`, which was already pinned
in the lockfile, so the feature adds no dependency.

## glibc floor of the Linux addon

Not measured. This Mac builds no Linux `.node`, so `readelf` or `objdump -T` on a Linux build
was not possible here. The floor stays unknown until a Linux build exists and its symbol
versions are read.

## What was exercised

- `cargo test --locked`: the default build, no model and no tract.
- `cargo test --locked -p turno-captcha-core --features vision`: the grid read through a fake
  classifier with no model file, and through the test graph in `tests/fixtures/tile_test.onnx`.
- A Node load of the `vision` build: `readGrid`, `scoreTiles` and `readGridRelease` are
  exported, the test graph answers, and a bad plane, category, band or model path throws
  `NATIVE_INPUT` or `NATIVE_MODEL`.
