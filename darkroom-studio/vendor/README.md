# Local RAW decoder

`libraw-wasm-1.6.0-darkroom.20261128.tgz` is the npm package used by the application.
It rebuilds the unmodified 1.6.0 JavaScript/C++ wrapper against the LibRaw 202611
snapshot, which adds sensor decoding for Nikon HE and HE* compression. The npm
1.6.0 release bundles LibRaw 0.22.1 and cannot decode those files reliably.

## Pinned inputs

- [LibRaw `09b14e753d741bfb1069ec486eaceb927b29f61b`](https://github.com/LibRaw/LibRaw/tree/09b14e753d741bfb1069ec486eaceb927b29f61b)
- [LibRaw-Wasm 1.6.0](https://github.com/ybouane/LibRaw-Wasm/tree/v1.6.0)
- [Little CMS 2.19.1](https://github.com/mm2/Little-CMS/tree/lcms2.19.1)
- [Emscripten 5.0.7](https://github.com/emscripten-core/emsdk/tree/5.0.7)

The package includes `BUILD_INFO.json` with input hashes, flags, memory limits,
and the WASM hash. Complete dependency licenses are in `licenses/`; LibRaw is
used under CDDL-1.0. Corresponding source is available at the pinned links above.

Package SHA-256: `9284217fb290baf02ebbb83038fda3089776b3e369e637c77be6c2a54584f9fd`.

WASM SHA-256: `ac4fcedc5c21f703d004dbb0c01bc6712b69b4c3d1345ebdf1fe74d88605333d`.

## Build and runtime

The decoder uses SIMD and shared WASM memory in a local Web Worker; the deployment
must retain COOP/COEP headers. Jobs are serialized by the application. Memory
starts at 256 MiB and grows up to 2 GiB; HE decoding needs substantial intermediate
buffers. Sources over the existing 50-megapixel limit are rejected before decode.

The [rebuild script](../scripts/rebuild-libraw-wasm.py) downloads hash-checked inputs
and compiles in a fresh temporary directory. It requires Python 3.12+, curl,
Node.js/npm, network access, and Emscripten 5.0.7 activated on PATH. Emscripten
can be installed in a separate directory with emsdk; no system changes are needed.

```bash
source /path/to/emsdk/emsdk_env.sh
python3 scripts/rebuild-libraw-wasm.py --output vendor
```

The app consumes the committed npm archive, so ordinary `npm ci` and production
builds do not compile C++ or download a toolchain. A future decoder update must
update the package version, lockfile, source pins, checksums, licenses, and run
both unit tests and the real-photo checks in [RAW_QUALITY.md](../docs/RAW_QUALITY.md).
