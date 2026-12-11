# Photoshop Lite

A lightweight Windows desktop image compositor. You load several images as layers on one canvas, arrange them, and export the result with a transparent background.

**Stack:** Tauri 2 (thin Rust shell), TypeScript, Vite, and a hand-written WebGL2 renderer. There is no UI framework.

## Status

| Area | State |
|---|---|
| Canvas, zoom/pan, transparency checkerboard | Done |
| Layers: import as layer, select, drag, show/hide, opacity, reorder, delete | Done |
| PNG import and export with exact alpha | Done, verified byte-exact by an e2e test |
| Undo/redo | Next |
| Transform: resize, rotate, skew, distort | Planned. The renderer already supports projective quads |
| Crop: canvas and per layer | Planned. The model already has `sourceCrop` |
| Paint bucket fill | Planned |
| JPG export (default background #FFFFFF) and SVG export | Planned |

## Run it on Windows

Prerequisites (one time):
1. [Node.js 20+](https://nodejs.org)
2. [Rust](https://rustup.rs) using the MSVC toolchain
3. Microsoft C++ Build Tools, with the "Desktop development with C++" workload
4. WebView2. This ships with Windows 10 and 11.

```powershell
npm install
npm run tauri dev      # run the desktop app with hot reload
npm run tauri build    # build an installer into src-tauri/target/release/bundle/nsis
```

`npm run dev` runs the same UI in a normal browser. When it runs there, file import uses a file picker and export downloads the file.

## Tests

```bash
npm test                              # unit tests: geometry, layer ops, PNG encoder, alpha conversion
npm run build && npm run test:e2e     # real Chrome: import → drag → hide → reorder → export, byte-compared
```

The e2e test needs Chrome. Set `CHROME_PATH` if it isn't at `/usr/bin/google-chrome`. You can regenerate the fixtures with `python tests/e2e/make-fixtures.py tests/e2e/fixtures`, which requires Pillow.

## Architecture

```
src/
  document/   plain-data model + pure operations (no pixels, no DOM)
    geometry.ts         quads, unit-square→quad homography, hit testing
    document-model.ts   ImageDocument / ImageLayer types
    layer-operations.ts pure (doc) => doc edits
    document-store.ts   single applyChange() seam (undo hooks in here)
  render/     WebGL2: shaders, renderer (owns every GPU texture), view transform
  io/         image decoding, PNG encoder
  platform/   Tauri vs browser file access and confirm dialog
  ui/         viewport (pointer, zoom, overlay), layer panel, status bar
  app.ts      wires everything; user-level commands
src-tauri/    Rust shell: registers the dialog and fs plugins, nothing else
```

The design rests on these invariants:
- **Every layer is placed using a 4-corner quad.** Move, resize, rotate and skew are constrained edits of the quad, and distort edits each corner freely. One homography handles rendering, hit testing and export.
- **The model holds no pixels.** Layers reference a `pixelSourceId`, and the renderer owns the textures. A document snapshot is tiny, which keeps undo cheap.
- **Transforms and crops are non-destructive.** The source pixels are never rewritten, so repeated edits don't degrade the image.
- **Alpha stays exact.** Textures are straight-alpha RGBA8. The shader does bilinear filtering on premultiplied samples, which avoids dark fringes. Export renders into float tiles at 1:1 and un-premultiplies the result. The PNG is encoded by `io/png-encoder.ts` and not by `canvas.toBlob()`, because a 2D canvas premultiplies its pixels and that rounds the colour of semi-transparent pixels.
- **Memory is bounded for 4 GB machines.**
  - After a bitmap is uploaded to the GPU, the decoded CPU copy is freed.
  - Imports run one at a time.
  - Export renders in 1024² tiles.
  - The status bar shows the memory used by images and warns above 1 GiB.
  - Images larger than the GPU texture limit are downscaled on import, with a warning.

### Security
- The CSP is strict: only `'self'` scripts and styles, with no `unsafe-inline` and no remote origins.
- The fs plugin has **no static path scope**. It can only read or write a path the user just picked in a native open or save dialog, because the dialog plugin adds that path to the scope at runtime. You can see this in `src-tauri/capabilities/default.json`.
- Layer names come from file names and are only ever set via `textContent`.

## Known limitations

- **WebGL context loss.** If the GPU driver resets, layer textures are lost and you have to re-import. Recovering automatically would mean keeping CPU copies, which would double memory use.
- **Downscaling images.** Images are sampled bilinearly with no mipmaps, so zooming far out of a large image can shimmer. Export at 1:1 is not affected.
- **Hit testing.** Clicking selects a layer by its outline, not by its visible pixels.
