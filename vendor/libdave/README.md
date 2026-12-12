# libdave

Unmodified Emscripten module, declarations and WebAssembly from Discord's
[libdave](https://github.com/discord/libdave/tree/b5463c443df74db75a713c775b09a847621e6d62)
under the [MIT license](LICENSE). The JS package is private. These files let
Vite serve the library locally without a separate C++ build or CDN.

To update, extract `package/wasm/libdave.{js,d.ts,wasm}` from the tarball
in the [libdave-wasm artifact](https://github.com/discord/libdave/actions/runs/42902597429).
The SHA-256 of the artifact ZIP for this revision is
`a1dd2b71236356f37b57d86bf2707dff2bbaa154b070c852a3e82fed53bc1512`.
Alternatively build with `make wasm` in the upstream `cpp` directory.

Notices for the bundled libraries are in [libdave-notices.txt](../../static/libdave-notices.txt).
