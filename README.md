# Photoshop Lite

A lightweight Windows desktop image compositor. You load several images as layers on one canvas, arrange them, and export the result with a transparent background.

**Stack:** Tauri 2 (thin Rust shell), TypeScript, Vite, and a hand-written WebGL2 renderer. There is no UI framework.

## Status

| Area | State |
|---|---|
| Canvas, zoom/pan, transparency checkerboard | Done |
| Layers: import as layer, select, drag, show/hide, opacity, reorder, delete | Done |
| PNG import and export with exact alpha | Done, verified byte-exact by an e2e test |
| Undo/redo (50 steps, 768 MB history budget; a drag or slider move is one step) | Done |
| Transform: resize, rotate, skew, distort | Done (see "Using the Transform tool") |
| Crop: canvas and per layer | Done (see "Using the Crop tool") |
| Paint bucket fill (tolerance, contiguous, fill layer or new layer) | Done (see "Using the Paint Bucket") |
| Selection: Matching Colour, Shaped Select, Brush Select, Quick Select, Select All, Deselect, Invert | Done (see "Selecting") |
| Tools respect the selection: Paint Bucket, Delete, Copy/Cut to Layer, crop to selection, Move and Transform | Done (see "Working with a selection") |
| Paint Brush (soft edges), Draw (hard, pixel exact) and Eraser | Done (see "Painting") |
| Assets panel: browse a folder of PNG/SVG assets, click or drag to add | Done (see "Assets panel") |
| SVG import (rasterized at a chosen size) | Done |
| Export dialog: PNG, JPG (background colour, default #FFFFFF, and quality) and SVG (one image layer per layer) | Done (see "Exporting") |
| Layer menu: lock, new blank layer, colour layers, nested groups | Done (see "Layer menu") |
| Colour popover: 10 recent colours and up to 10 named palettes, shared by every colour swatch | Done (see "Choosing colours") |

## Install on any Windows PC (no developer tools needed)

GitHub builds the app on every push to `main` and every pull request (workflow: `.github/workflows/windows-build.yml`).

1. Open the repository's **Actions** tab, pick the latest green **Windows build** run, and scroll to **Artifacts**.
2. Download one of:
   - **PhotoshopLite-setup**: unzip, run `Photoshop Lite_<version>_x64-setup.exe`. Installs for the current user only, so no admin rights are needed. Adds a Start menu entry and an uninstaller. WebView2 (which the app runs on) is bundled inside the installer and installed only if the PC lacks it, so no internet connection is needed. The installer is about 130 MB for that reason.
   - **PhotoshopLite-portable**: unzip and run `photoshop-lite.exe` from anywhere, such as a USB stick. Nothing is installed. Needs WebView2, which Windows 11 and up-to-date Windows 10 already have.
3. The app isn't code-signed, so Windows SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.

You can also start a build by hand: Actions tab, **Windows build**, **Run workflow**.

## Run it on Windows (development)

### One-time setup (Windows 10/11)

Install these first. `npm run tauri dev` needs all of them.

1. **Node.js 20 or newer**: install the LTS from <https://nodejs.org>.
2. **Microsoft C++ Build Tools**: install them from <https://visualstudio.microsoft.com/visual-cpp-build-tools/>. In the installer, tick **"Desktop development with C++"**. Rust needs the MSVC linker from this package.
3. **Rust**: download and run `rustup-init.exe` from <https://rustup.rs> and accept the defaults (toolchain `stable-x86_64-pc-windows-msvc`).
4. **Close and reopen your terminal** (and VS Code, if you use it) so that `cargo` is on your PATH.
5. Run these to check everything is installed. Each one should print a version:
   ```powershell
   node -v
   cargo -V
   rustc -V
   ```
6. WebView2 ships with Windows 10 and 11, so you don't need to install it.

### Run

```powershell
cd G:\dev\PhotoEditorLite
npm install
npm run tauri dev      # first run compiles Rust dependencies: expect several minutes
npm run tauri build    # installer goes to src-tauri\target\release\bundle\nsis
```

### Troubleshooting

| Error | Cause and fix |
|---|---|
| `failed to run 'cargo metadata' ... program not found` | Rust isn't installed, or the terminal was opened before you installed it. Do steps 3 and 4 above. |
| `linker 'link.exe' not found` | The C++ Build Tools are missing. Do step 2, then reopen the terminal. |
| `Port 1420 is already in use` | Another dev server is still running. Close it, or end the leftover `node` process. |

`npm run dev` runs the same UI in a normal browser. When it runs there, file import uses a file picker and export downloads the file.

## Exporting

Click **Export…** or press **Ctrl+E**, pick a format, then choose where to save. The dialog remembers your last choice.

- **PNG**: the flattened composite at canvas size, with exact transparency.
- **JPG**: JPG has no transparency, so see-through areas are filled with the **Background** colour (white by default). **Quality** runs from 1 to 100 and defaults to 90.
- **SVG**: each visible layer becomes its own layer (an embedded PNG), so it opens as separate layers in Inkscape or Illustrator. Layer names, opacity and crops are kept.
  - Moved, resized, rotated or skewed layers keep their original pixels plus an SVG transform, so they stay sharp and editable.
  - **Perspective-distorted** layers can't be described by an SVG transform, so they're flattened to pixels at canvas resolution. Only the part on the canvas is kept.
  - Groups become nested layers with their opacity. Colour layers become a canvas-sized rectangle.
  - Hidden layers are left out.
  - The layers are still pixel images inside the SVG. Vector assets are rasterized when they're imported, so they don't come back out as vectors.

## Layer menu

Open it with the **⋯** button at the top of the Layers panel, or right-click a layer.

- **New blank layer**: a transparent layer the size of the canvas, placed above the selected layer. Use the Paint Bucket on it.
- **New colour layer**: a layer of one colour that always covers the whole canvas, even after the canvas is resized. It starts with the Paint Bucket colour. **Change colour…** edits it at any time. Colour layers can't be moved, transformed, cropped or filled. They cover the whole canvas, so a click on the canvas selects them; to reach a layer below, select it in the Layers panel or hide the colour layer. Click a colour layer's swatch in the panel to change its colour.
- **Lock / Unlock** (or the padlock on each row): a locked layer can't be moved, transformed, cropped, filled or deleted. Locking a group locks everything in it. A group can't be deleted while anything inside it is locked.
- **Group layers** (**Ctrl+G**): **Ctrl+click** layers in the panel to pick several, then group them. Groups can hold other groups.
  - A group acts as one layer. A click on the canvas selects the whole group, and dragging or transforming moves all its layers together. To work on one layer inside a group, select it in the Layers panel first.
  - Group visibility and opacity apply to the whole group. With opacity below 100%, the group is flattened first and then faded, so overlapping layers inside it don't show through each other (Photoshop does the same).
  - The ▾ arrow collapses a group in the panel. ▲ and ▼ move a layer into and out of groups.
- **Ungroup** (**Ctrl+Shift+G**): puts the group's layers back in its place.
- **Merge layers** (also the **Merge** button under the Layers list): with several layers Ctrl+clicked, merges them into one image layer. With one layer selected it becomes **Merge down**, merging it into the layer directly below.
  - The result keeps everything the layers draw, including parts past the canvas edge, and takes the name and stack position of the topmost merged layer.
  - Colour layers and groups are flattened as they look (a colour layer stops being live). Hidden layers are dropped. Lock doesn't block a merge, and the result is unlocked.
  - Merging is permanent pixel work: rotated, skewed or distorted layers are resampled into the result. It is one undo step.

## Choosing colours

Every colour swatch (Paint Bucket colour, a colour layer's swatch or **Change colour…**, and the JPG background) opens the same colour popover:

- **Recent**: the last 10 colours you picked, newest on the left. Picking a colour that is already there moves it to the front. Until you pick one, it shows white and black. All swatches share this one list.
- **Hex**: type a colour such as `#FFA500` (or `FFA500`, or `#FA0`) and press Enter.
- **More colours…** opens the Windows colour picker for an exact colour. A colour you pick there counts as recent too.
- **Palette**: choose a palette from the list and click a swatch to use it. The **⋯** menu has New palette, Duplicate, Rename, Reset to default and Delete. You can have up to 10 palettes. The Default palette can be edited and reset, but not deleted.
  - **+** adds the current colour (up to 20 colours per palette). Right-click a swatch to **Replace with current colour** or **Remove** it (a palette keeps at least one). Drag swatches to reorder them.
- Recent colours and palettes are saved, so they are still there next time.

## Tool bar

The tools sit in the vertical bar on the left. Hover over an icon to see its name and shortcut: Move (**M**, or **V**), Transform (**Ctrl+T**), Crop (**C**), Paint Bucket (**G**), Matching Colour Selection (**W**), Shaped Select (**S**), Brush Select (**Q**), Quick Select (**Shift+Q**), Paint Brush (**B**), Draw (**N**), Eraser (**E**), Text (**T**). The selected tool's options appear in the bar under the top toolbar.

**Zoom and pan:** **Ctrl+wheel** or a trackpad pinch zooms around the cursor. The plain wheel / two-finger swipe either pans (**Shift+wheel** pans sideways) or zooms: the **Wheel: Pan / Zoom** button at the right of the status bar shows which, and clicking it or pressing its hotkey (default **Z**, set in Settings) switches. Settings also has a zoom sensitivity slider for pinch and wheel zoom. The **Pan (H)** tool pans with a plain drag, and the scroll bars along the canvas edges pan too. **Ctrl+Plus** and **Ctrl+Minus** (main keys or numpad) zoom in and out around the centre of the window, **Ctrl+0** fits the document, **Ctrl+1** shows it at 100%. Hold **Space** and drag, or drag with the middle button, to pan.

## Using the Crop tool

Press **C**, or click the crop icon in the tool bar on the left.

- **Layer.** Drag the active layer's handles to trim that layer. While the Crop tool is active, the parts of the layer that the crop hides are shown faded, with a dashed outline around the full image, so you can see what you are cutting away. Cropping follows the layer's rotation, skew and perspective, and snaps to whole source pixels. Click another layer to crop that one instead.
- **Canvas.** Click **Canvas Size…** in the options bar. The dialog offers two choices:
  - **Crop to visible content** trims the canvas to the outermost non-transparent pixels of all visible layers. The dialog shows the size you will get. Layers that hang past the canvas edge count too, so the canvas can grow to include them.
  - **Pixel size** sets an exact width and height. With **Linked** on, changing one value changes the other to keep the current canvas proportions. The **Anchor** grid picks which part of the canvas stays put (centre by default). A size larger than the canvas adds transparent space.

  **Apply** (or Enter) applies; **Cancel** (or Esc) leaves the canvas unchanged.

Both kinds of crop are **non-destructive**. A canvas crop only moves the canvas edges, so pixels outside the canvas still exist. A layer crop can be dragged back out to bring back pixels, all the way to the full original image. Every crop is a single undo step.

## Using the Paint Bucket

Press **G**, or click the paint bucket icon in the tool bar on the left. Select a layer first, then click inside it.

- The fill only **compares colours on the selected layer** and only **changes the selected layer**. Other layers never affect where it spreads, and clicking never changes the selection.
- **Colour** is the fill colour (opaque).
- **Tolerance** (0–255, default 32) is how far each channel (red, green, blue, alpha) may differ from the clicked pixel and still be filled. 0 fills only the exact colour. All fully transparent pixels count as the same colour.
- **Contiguous** on fills only the connected area you clicked. Off fills every matching pixel in the layer.
- **Edge blend** (0–255, default 0) is a colour margin just past the tolerance. Pixels inside the margin are only **partly** filled: the part of the pixel that looks like the clicked colour is swapped for the fill colour, and the rest (the outline) stays. For line art on a transparent background, the fill goes *behind* the soft edge, which removes the see-through halo. Colour distance counts transparency, so a faint edge pixel is "close" to a transparent one. **For anti-aliased line art, use 255**. Smaller values only blend the faintest edge pixels. With Contiguous on, the blend spreads out from the fill across an edge towards the outline's core and stops there, so it cannot leak through.
- **Feather** (0–250 px, default 0) softens the fill's edge. The fill fades out over roughly that many pixels on each side of the edge, measured in the layer's own pixels. Where the fill reaches the layer's edge, it stays solid. With "fills on a new layer" on, the soft edge becomes the new layer's transparency.
- The fill stays inside the layer's crop and follows its transform, so it works on rotated or distorted layers.
- **Settings… → "Paint Bucket fills on a new layer"** decides what a fill changes. Off (the default) paints the layer's own pixels. On puts the fill on a new layer named "*layer* fill" right above, lined up pixel for pixel, and leaves the original untouched. The setting is remembered.

Every fill is one undo step.

## Selecting

The selection is the area the Paint Bucket, Delete, Copy/Cut to Layer, crop, Move and Transform work on. It is shown with marching ants; weakly selected (feathered) pixels get a faint blue tint. The status bar shows its size. Every selection change is one undo step. The selection never changes what is exported.

**Matching Colour Selection (W):** click a pixel to select the pixels of the **active layer** that match its colour.

- **New / Add / Subtract / Intersect** choose how a click combines with the current selection. Holding **Shift** adds, **Alt** subtracts, **Shift+Alt** intersects.
- **Tolerance**, **Contiguous**, **Edge blend** and **Feather** work like the Paint Bucket's. Feather is measured in canvas pixels.
- **Transparent pixels** off: fully transparent pixels are never selected, and half-transparent ones are half selected.
- **Close gaps** (default 1 px, 0 = off): when adding (Add mode or Shift), a gap up to this wide between the selection and the added area is filled, so the two become one area. This closes the thin margin of anti-aliased border pixels between two wand clicks. Gaps inside one click are never filled. All three selection tools use it.

**Shaped Select (S):** pick a shape in the options bar.

- **Rectangle / Ellipse:** drag. Shift keeps it square or round, Alt draws from the centre.
- **Lasso:** drag freehand; releasing closes the shape.
- **Polygon:** click each corner. Double-click, press Enter, or click the first corner to close. Backspace removes the last corner, Esc cancels.
- A click without a drag deselects (in New mode).

**Brush Select (Q):** paint the selection. **Size** (also **[** and **]**) and **Hardness** (100 = hard edge, lower = softer).

**Quick Select (Shift+Q):** a smart selection brush. Each dab takes the colour under its centre on the active layer and grows out through connected pixels of similar colour (Tolerance, Edge blend), so dragging across shading keeps picking up the shades you pass over. **Reach** (1 to 10, default 3) limits how far one dab may grow, as a multiple of the brush radius: 1 = only under the brush. The selection grows live while you drag, and each stroke is one undo step. After the first stroke the tool keeps adding without Shift until you pick another tool; **Alt** subtracts, **Shift+Alt** intersects. Contiguous is always on for this tool. **Close gaps** also fills the thin seams between dabs, and **Feather** and **Transparent pixels** work as for the other selection tools. **Size** also changes with **[** and **]**.

**Only a colour** (Shaped Select: off by default; Brush Select: on by default) keeps only the pixels inside the shape or stroke that match a colour on the active layer, using the Tolerance, Contiguous and Edge blend settings. The colour is the one under the start of the drag, or the swatch when **Swatch colour** is chosen; **Ctrl+click** the canvas to pick the swatch colour. With Contiguous on, only matching pixels connected to the start are kept (for rectangles and ellipses, connected to the matching pixel nearest the centre). Without "Only a colour", **Transparent pixels** off still leaves the active layer's transparent pixels out.

The options bar wraps onto a second or third row when the window is too narrow for all the options (the canvas area shrinks to make room). Past three rows it scrolls.

**Ctrl+A** selects the whole canvas, **Ctrl+D** deselects, **Ctrl+Shift+I** inverts (the All, Deselect and Invert buttons do the same). With **Transparent pixels** off, Invert also leaves the active layer's transparent pixels unselected. Cropping or resizing the canvas keeps the selection over the same pixels.

### Working with a selection

Every command below works on the **active layer** and is one undo step. A soft (feathered) selection acts partly: a pixel selected at 25% is filled, cleared or copied at 25%.

- **Paint Bucket:** fills only inside the selection. The flood stops at the selection's edge, and Feather never reaches past it. Clicking outside the selection does nothing.
- **Delete:** clears the selected pixels (they become transparent). The selection stays. With nothing selected, Delete still deletes the layer.
- **Copy to Layer (Ctrl+J)** / **Cut to Layer (Ctrl+Shift+J):** the selected pixels become a new layer just above, exactly where they were, including on rotated or distorted layers. The new layer is only as big as what it holds. Cut also clears them from the original. The selection is removed and the new layer becomes active. A copy works on a locked layer; a cut does not.
- **Move (M):** dragging cuts the selected pixels to a new layer first, then moves that layer.
- **Transform (Ctrl+T):** choosing Transform cuts the selected pixels to a new layer, so the handles go around just those pixels. Deselect first (Ctrl+D) to transform the whole layer.
- **Crop tool:** **Canvas to Selection** crops the canvas to the selection's bounding box. **Layer to Selection** crops the active layer to the smallest box holding its selected, non-transparent pixels. It is non-destructive like every layer crop, so dragging the handles back out restores the rest.

## Painting

**Paint Brush (B)**, **Draw (N)** and **Eraser (E)** paint the **active layer** only. Each stroke is one undo step, and undo keeps only the pixels the stroke changed. Painting stays inside the selection, if there is one, and stops at the layer's edge (its crop). Brushes are round on the canvas, even on a rotated or distorted layer.

- **Colour:** Paint Brush and Draw use the Paint Bucket colour (one shared swatch).
- **Size** (1 to 500 px; **[** and **]** change it) and **Opacity** (the most one stroke can add or remove).
- **Hardness** (Paint Brush and Eraser): 100 = hard edge, lower = softer edge.
- **Flow** (Paint Brush and Eraser): how much each dab adds. Low flow builds up where you go over the same spot, up to the Opacity.
- **Spacing** (Paint Brush and Eraser): distance between dabs as a percentage of the size (default 15%).
- **Draw** is always hard and pixel exact, with no anti-aliasing. A 1 px Draw colours exactly the pixels you go over, which suits pixel art.
- **Shift+click** draws a straight line from where the last stroke ended. **Esc** during a stroke cancels it.

## Adding text

Press **T** (or click the **T** icon) for the Text tool.

- **Click** the canvas and type: the line grows from where you clicked. **Enter** starts a new line.
- **Drag** a box and type: lines wrap at the box's width, and the box grows downwards as you type.
- **Click a text layer** to edit it. Click or drag inside the text to place the caret or select; arrow keys, Ctrl+A, copy, paste and Ctrl+Z all work while typing.
- **Esc**, **Ctrl+Enter**, clicking outside the text, or choosing another tool finishes. Each edit is one undo step. Text that ends up empty removes its layer.
- **Options bar:** font (common Windows fonts first, then every font installed on the PC), size in canvas pixels, **B**old, *I*talic, Left / Centre / Right alignment, and the shared **Colour** swatch. Changes apply to the text being edited, or to the selected text layer when nothing is being edited.

A text layer (marked **T** in the Layers panel) stays editable: Move, Transform (rotate, skew, distort), opacity, groups, merge and every export work on it like on an image, and editing the text keeps its transform. Its name follows its first line. Exports draw it as pixels (in SVG, as an embedded image), so it looks the same everywhere.

The Paint Brush, Draw, Eraser, Paint Bucket (unless it fills on a new layer), Delete on a selection and Cut to Layer change pixels, so on a text layer they first ask to **convert it to pixels**. After that the text can no longer be edited (undo brings it back). **Convert text to pixels** in the layer menu does the same. A layer crop on a text layer is removed the next time the text is edited.

## Assets panel

1. Click **Choose folder…** in the Assets panel and pick a folder such as `assets`. The app remembers that folder for next time.
2. Thumbnails appear, grouped by subfolder. They load as you scroll and are decoded small, so a large library uses only a few MB of memory.
3. **Click** a thumbnail to add it at the centre of the canvas, or **drag** it onto the canvas to drop it exactly where you want it.
4. The panel shows PNG, JPG, WebP and SVG files and skips everything else.

The app imports SVG, but not `.ai` or `.eps`. Convert those files once, for example with `inkscape file.ai --export-type=svg --export-plain-svg`. An SVG is rendered to pixels at the **SVG size** you set (the length of its longest side). SVGs are drawn in the engine's sandboxed image mode, so a script inside an SVG never runs and the SVG can't fetch anything external.

## Using the Transform tool

Press **Ctrl+T**, or click the transform icon in the tool bar on the left, to put handles on the active layer. Every drag is a single undo step, and transforms are non-destructive: **Reset** restores the original size and orientation without any loss.

| Mode | Drag a corner | Drag an edge | Drag outside the box | Drag inside |
|---|---|---|---|---|
| **Free** | Resize (Shift keeps proportions, Alt resizes from the centre). Ctrl distorts | Resize one axis. Ctrl skews | Rotate (Shift snaps to 15°) | Move |
| **Rotate** | Rotate | Rotate | Rotate | Move |
| **Skew** | Resize | Slide the edge (skew) | Rotate | Move |
| **Distort** | Move the corner freely (perspective) | Move the edge freely | Rotate | Move |

A distort that would fold the image over itself is refused, so the layer stays where it was until the shape is valid again. Press **M** (or **V**) to go back to the Move tool.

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
    document-model.ts   ImageDocument and the layer tree: image, colour and group layers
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
- **Layers form a tree.** `ImageDocument.layers` holds image layers, colour layers and groups, bottom to top, and groups hold more of the same. Group opacity below 1 renders the group into an off-screen target first (one pooled target per nesting depth), then composites it once.
- **The model holds no pixels.** Layers reference a `pixelSourceId`, and the renderer owns the textures. A document snapshot is tiny, which keeps undo cheap.
- **Transforms and crops are non-destructive.** The source pixels are never rewritten, so repeated edits don't degrade the image.
- **Alpha stays exact.** Textures are straight-alpha RGBA8. The shader does bilinear filtering on premultiplied samples, which avoids dark fringes. Export renders into float tiles at 1:1 and un-premultiplies the result. The PNG is encoded by `io/png-encoder.ts` and not by `canvas.toBlob()`, because a 2D canvas premultiplies its pixels and that rounds the colour of semi-transparent pixels.
- **Memory is bounded for 4 GB machines.**
  - After a bitmap is uploaded to the GPU, the decoded CPU copy is freed.
  - Imports run one at a time.
  - Export renders in 1024² tiles.
  - Pixel edits (the Paint Bucket today) change the layer's texture in place. Undo keeps only the rectangle that changed, run-length compressed (`document/pixel-patch.ts`), so a small fill on a large layer costs kilobytes, not a copy of the layer. Undo and redo swap that patch with the texture.
  - Undo history may hold at most 768 MB on its own (textures only history still uses, undo patches, and old selection masks). Past that, the oldest steps are dropped.
  - The status bar shows the memory used by images and undo patches, and warns above 1 GiB.
  - Images larger than the GPU texture limit are downscaled on import, with a warning.

### Security
- The CSP is strict: only `'self'` scripts and styles, with no `unsafe-inline` and no remote origins.
- The fs plugin has **no static path scope**. It can only read or write a path the user just picked in a native open or save dialog, because the dialog plugin adds that path to the scope at runtime. You can see this in `src-tauri/capabilities/default.json`.
- Layer names come from file names and are only ever set via `textContent`.

## Known limitations

- **WebGL context loss.** If the GPU driver resets, layer textures are lost and you have to re-import. Recovering automatically would mean keeping CPU copies, which would double memory use.
- **Downscaling images.** Images are sampled bilinearly with no mipmaps, so zooming far out of a large image can shimmer. Export at 1:1 is not affected.
- **Hit testing.** Clicking selects a layer by its outline, not by its visible pixels.
