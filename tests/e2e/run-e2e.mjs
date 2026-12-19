/**
 * End-to-end test in real headless Chrome (WebGL2 via SwiftShader).
 * Drives the actual UI: import through the file chooser, drag a layer with the
 * mouse, toggle visibility, export through the download path, then decodes the
 * exported PNG and compares it byte-for-byte with the expected composite.
 *
 * Usage: npm run build && npm run test:e2e
 * Env: CHROME_PATH (default /usr/bin/google-chrome)
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { preview } from "vite";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = path.join(testDirectory, "fixtures");
const outputDirectory = path.join(testDirectory, "output");
const previewPort = 4173;

/** Decodes an RGBA8 non-interlaced PNG (all five filter types). */
function decodeRgbaPng(fileBytes) {
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  let readOffset = 8;
  let width = 0;
  let height = 0;
  const dataParts = [];
  while (readOffset < fileBytes.length) {
    const chunkLength = view.getUint32(readOffset);
    const chunkType = fileBytes.subarray(readOffset + 4, readOffset + 8).toString("latin1");
    if (chunkType === "IHDR") {
      width = view.getUint32(readOffset + 8);
      height = view.getUint32(readOffset + 12);
    } else if (chunkType === "IDAT") {
      dataParts.push(fileBytes.subarray(readOffset + 8, readOffset + 8 + chunkLength));
    }
    readOffset += 12 + chunkLength;
  }
  const filtered = inflateSync(Buffer.concat(dataParts));
  const rowLength = width * 4;
  const pixels = new Uint8Array(width * height * 4);
  for (let rowIndex = 0; rowIndex < height; rowIndex += 1) {
    const filterType = filtered[rowIndex * (rowLength + 1)];
    for (let byteIndex = 0; byteIndex < rowLength; byteIndex += 1) {
      const raw = filtered[rowIndex * (rowLength + 1) + 1 + byteIndex];
      const left = byteIndex >= 4 ? pixels[rowIndex * rowLength + byteIndex - 4] : 0;
      const above = rowIndex > 0 ? pixels[(rowIndex - 1) * rowLength + byteIndex] : 0;
      const aboveLeft = rowIndex > 0 && byteIndex >= 4 ? pixels[(rowIndex - 1) * rowLength + byteIndex - 4] : 0;
      const estimate = left + above - aboveLeft;
      const [distanceLeft, distanceAbove, distanceAboveLeft] = [left, above, aboveLeft].map((value) => Math.abs(estimate - value));
      const paeth = distanceLeft <= distanceAbove && distanceLeft <= distanceAboveLeft ? left : distanceAbove <= distanceAboveLeft ? above : aboveLeft;
      const predictors = [0, left, above, (left + above) >> 1, paeth];
      pixels[rowIndex * rowLength + byteIndex] = (raw + predictors[filterType]) & 0xff;
    }
  }
  return { width, height, pixels };
}

/** Compares two RGBA buffers and returns a short report of the first mismatches. */
function describeDifferences(actualPixels, expectedPixels, width) {
  const mismatches = [];
  for (let index = 0; index < expectedPixels.length; index += 4) {
    const actual = [...actualPixels.subarray(index, index + 4)];
    const expected = [...expectedPixels.subarray(index, index + 4)];
    if (actual.some((value, channel) => value !== expected[channel])) {
      const pixelIndex = index / 4;
      mismatches.push(`(${pixelIndex % width},${Math.floor(pixelIndex / width)}) got ${actual} want ${expected}`);
    }
  }
  return mismatches;
}

/** Pastes an opaque RGBA image into a copy of the base at (offsetX, offsetY). */
function compositeOpaque(baseRgba, baseWidth, overlayRgba, overlayWidth, overlayHeight, offsetX, offsetY) {
  const result = new Uint8Array(baseRgba);
  for (let rowIndex = 0; rowIndex < overlayHeight; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < overlayWidth; columnIndex += 1) {
      const targetX = offsetX + columnIndex;
      const targetY = offsetY + rowIndex;
      const sourceIndex = (rowIndex * overlayWidth + columnIndex) * 4;
      result.set(overlayRgba.subarray(sourceIndex, sourceIndex + 4), (targetY * baseWidth + targetX) * 4);
    }
  }
  return result;
}

/**
 * Exports through the Export dialog and returns the saved file's bytes.
 * @param setupDialog - Optional extra steps inside the dialog (e.g. JPG options).
 */
async function exportFile(page, fileName, format, setupDialog = async () => {}) {
  await page.click('[data-action="export"]');
  await page.check(`#export-dialog input[name="export-format"][value="${format}"]`);
  await setupDialog();
  const [download] = await Promise.all([page.waitForEvent("download"), page.click('#export-dialog [data-role="export"]')]);
  const savedPath = path.join(outputDirectory, fileName);
  await download.saveAs(savedPath);
  return readFile(savedPath);
}

/** Exports a PNG and returns it decoded. */
async function exportAndDecode(page, fileName) {
  return decodeRgbaPng(await exportFile(page, fileName, "png"));
}

/** Decodes a JPG with PIL (independent of the browser) into RGB bytes. */
function decodeJpegWithPil(jpegPath) {
  const script = "import sys\nfrom PIL import Image\nimage = Image.open(sys.argv[1]).convert('RGB')\nsys.stdout.write(f'{image.width} {image.height}\\n')\nsys.stdout.flush()\nsys.stdout.buffer.write(image.tobytes())";
  const output = execFileSync("python3", ["-I", "-c", script, jpegPath], { maxBuffer: 64 * 1024 * 1024 });
  const headerEnd = output.indexOf(10);
  const [width, height] = output.subarray(0, headerEnd).toString().split(" ").map(Number);
  return { width, height, rgb: output.subarray(headerEnd + 1) };
}

/**
 * Draws an SVG file in the page (the browser's own SVG renderer) and returns
 * its premultiplied pixels, so it can be compared with the PNG export.
 */
async function renderSvgInPage(page, svgText, width, height) {
  return page.evaluate(
    async ({ svgText, width, height }) => {
      const objectUrl = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }));
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0, width, height);
      URL.revokeObjectURL(objectUrl);
      const straight = context.getImageData(0, 0, width, height).data;
      // Premultiply so low-alpha rounding in the canvas does not dominate the comparison.
      return Array.from(straight, (value, index) => (index % 4 === 3 ? value : Math.round((value * straight[index - (index % 4) + 3]) / 255)));
    },
    { svgText, width, height },
  );
}

/** Largest premultiplied channel difference between an SVG render and a straight-alpha PNG. */
function largestPremultipliedDifference(svgPremultiplied, pngStraight) {
  let largest = 0;
  for (let index = 0; index < pngStraight.length; index += 1) {
    const alpha = pngStraight[index - (index % 4) + 3];
    const expected = index % 4 === 3 ? alpha : Math.round((pngStraight[index] * alpha) / 255);
    largest = Math.max(largest, Math.abs(svgPremultiplied[index] - expected));
  }
  return largest;
}

/** Imports one fixture through the real Import button and file chooser. */
async function importFixture(page, fixtureName, expectedLayerCount) {
  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.click('[data-action="import-images"]')]);
  await fileChooser.setFiles(path.join(fixtureDirectory, fixtureName));
  await page.waitForFunction((count) => document.querySelectorAll(".layer-item").length === count, expectedLayerCount);
}

const results = [];
/** Records a named check. */
function check(checkName, passed, detail = "") {
  results.push({ checkName, passed });
  console.log(`${passed ? "PASS" : "FAIL"}  ${checkName}${detail ? `\n      ${detail}` : ""}`);
}

async function main() {
  await mkdir(outputDirectory, { recursive: true });
  // In-process preview server: started and closed by this script, no stray processes.
  const previewServer = await preview({ root: path.resolve(testDirectory, "../.."), preview: { port: previewPort, strictPort: true } });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH ?? "/usr/bin/google-chrome",
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, acceptDownloads: true });
    const consoleErrors = [];
    page.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    await page.goto(`http://localhost:${previewPort}/`);

    const baseExpected = new Uint8Array(await readFile(path.join(fixtureDirectory, "base.rgba")));
    const overlayExpected = new Uint8Array(await readFile(path.join(fixtureDirectory, "overlay.rgba")));

    // 1. Single layer round trip: import PNG, export PNG, alpha and colour exact.
    await importFixture(page, "base.png", 1);
    const statusText = await page.textContent("#status-bar");
    check("first image sets canvas size", statusText.includes("64 × 48"), statusText);
    const singleExport = await exportAndDecode(page, "single-layer.png");
    const singleDifferences = describeDifferences(singleExport.pixels, baseExpected, 64);
    check("PNG round trip is byte-exact (all 256 alpha levels)", singleExport.width === 64 && singleDifferences.length === 0, singleDifferences.slice(0, 5).join("; "));

    // 2. Second layer is centred, then dragged with the mouse by (+10, -7).
    await importFixture(page, "overlay.png", 2);
    const viewportBounds = await page.locator("#viewport").boundingBox();
    const documentOriginX = viewportBounds.x + Math.round((viewportBounds.width - 64) / 2);
    const documentOriginY = viewportBounds.y + Math.round((viewportBounds.height - 48) / 2);
    const overlayCentreX = documentOriginX + 22 + 10;
    const overlayCentreY = documentOriginY + 14 + 10;
    await page.mouse.move(overlayCentreX, overlayCentreY);
    await page.mouse.down();
    await page.mouse.move(overlayCentreX + 5, overlayCentreY - 3, { steps: 3 });
    await page.mouse.move(overlayCentreX + 10, overlayCentreY - 7, { steps: 3 });
    await page.mouse.up();
    const movedExport = await exportAndDecode(page, "two-layers-moved.png");
    const expectedComposite = compositeOpaque(baseExpected, 64, overlayExpected, 20, 20, 22 + 10, 14 - 7);
    const movedDifferences = describeDifferences(movedExport.pixels, expectedComposite, 64);
    check("dragged layer composites at the new position exactly", movedDifferences.length === 0, movedDifferences.slice(0, 5).join("; "));

    // 2b. Undo restores the pre-drag position in one step; redo re-applies it.
    await page.keyboard.press("Control+z");
    const undoneExport = await exportAndDecode(page, "drag-undone.png");
    const centredComposite = compositeOpaque(baseExpected, 64, overlayExpected, 20, 20, 22, 14);
    check("Ctrl+Z undoes the whole drag in one step", describeDifferences(undoneExport.pixels, centredComposite, 64).length === 0);
    await page.click('[data-action="redo"]');
    const redoneExport = await exportAndDecode(page, "drag-redone.png");
    check("Redo re-applies the drag", describeDifferences(redoneExport.pixels, expectedComposite, 64).length === 0);

    // 2c. Transform tool: Shift+drag in the rotate zone snaps to exactly 90°.
    //     Overlay occupies x 32..52, y 7..27 (centre 42,17). Clockwise 90°
    //     sends source pixel (i, j) to document pixel (51 - j, 7 + i).
    await page.keyboard.press("Control+t");
    await page.keyboard.down("Shift");
    await page.mouse.move(documentOriginX + 62, documentOriginY + 17);
    await page.mouse.down();
    await page.mouse.move(documentOriginX + 55, documentOriginY + 30, { steps: 4 });
    await page.mouse.move(documentOriginX + 42, documentOriginY + 37, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    const rotatedExport = await exportAndDecode(page, "rotated-90.png");
    const rotatedExpected = new Uint8Array(baseExpected);
    for (let sourceRow = 0; sourceRow < 20; sourceRow += 1) {
      for (let sourceColumn = 0; sourceColumn < 20; sourceColumn += 1) {
        const sourceIndex = (sourceRow * 20 + sourceColumn) * 4;
        const targetIndex = ((7 + sourceColumn) * 64 + (51 - sourceRow)) * 4;
        rotatedExpected.set(overlayExpected.subarray(sourceIndex, sourceIndex + 4), targetIndex);
      }
    }
    const rotatedDifferences = describeDifferences(rotatedExport.pixels, rotatedExpected, 64);
    check("Shift-rotate snaps to 90° and resamples exactly", rotatedDifferences.length === 0, rotatedDifferences.slice(0, 5).join("; "));

    // 2d. Distort: Ctrl+drag the top-right corner; checked visually via screenshot,
    //     and by confirming the layer outline actually changed shape.
    await page.click('[data-transform-mode="distort"]');
    await page.click('[data-action="zoom-actual"]');
    // The overlay is rebuilt on the next animation frame; let it settle before measuring.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const outlineBefore = await page.getAttribute(".layer-outline", "points");
    const handleBox = await page.locator(".transform-handle").nth(2).boundingBox();
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(handleBox.x + 12, handleBox.y - 6, { steps: 4 });
    await page.mouse.up();
    const outlineAfter = await page.getAttribute(".layer-outline", "points");
    check("Distort mode moves a corner", outlineBefore !== outlineAfter, `${outlineBefore} -> ${outlineAfter}`);
    await page.screenshot({ path: path.join(outputDirectory, "distorted.png"), clip: { x: viewportBounds.x + viewportBounds.width / 2 - 60, y: viewportBounds.y + viewportBounds.height / 2 - 50, width: 120, height: 100 } });

    // Undo distort and rotation so later checks see the moved-but-untransformed overlay.
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+z");
    const restoredExport = await exportAndDecode(page, "transform-undone.png");
    check("undo restores the untransformed layer exactly", describeDifferences(restoredExport.pixels, expectedComposite, 64).length === 0);
    await page.keyboard.press("v");

    // 3. Hiding the top layer removes it from the export.
    await page.click('.layer-item:first-child .visibility-toggle');
    const hiddenExport = await exportAndDecode(page, "top-hidden.png");
    check("hidden layer is excluded from export", describeDifferences(hiddenExport.pixels, baseExpected, 64).length === 0);
    await page.click('.layer-item:first-child .visibility-toggle');

    // 3b. Layer crop: drag the overlay's right edge (doc x 52) to x 42 -> keeps source columns 0..9.
    await page.keyboard.press("c");
    await page.mouse.move(documentOriginX + 52, documentOriginY + 17);
    await page.mouse.down();
    await page.mouse.move(documentOriginX + 47, documentOriginY + 17, { steps: 3 });
    await page.mouse.move(documentOriginX + 42, documentOriginY + 17, { steps: 3 });
    await page.mouse.up();
    const layerCropExport = await exportAndDecode(page, "layer-cropped.png");
    const halfOverlay = new Uint8Array(20 * 10 * 4);
    for (let rowIndex = 0; rowIndex < 20; rowIndex += 1) {
      halfOverlay.set(overlayExpected.subarray(rowIndex * 80, rowIndex * 80 + 40), rowIndex * 40);
    }
    const layerCropExpected = compositeOpaque(baseExpected, 64, halfOverlay, 10, 20, 32, 7);
    const layerCropDifferences = describeDifferences(layerCropExport.pixels, layerCropExpected, 64);
    check("layer crop trims the layer to whole source pixels", layerCropDifferences.length === 0, layerCropDifferences.slice(0, 4).join("; "));

    // 3c. Crop preview: while the Crop tool is active, the cropped-away part
    //     (doc x 42..52) is drawn as a faint ghost; with Move it disappears.
    const ghostProbe = { x: documentOriginX + 47, y: documentOriginY + 17, width: 1, height: 1 };
    const ghostOutlineCount = await page.locator(".crop-extent-outline").count();
    const pixelWithGhost = await page.screenshot({ clip: ghostProbe });
    await page.screenshot({ path: path.join(outputDirectory, "layer-crop-ghost.png"), clip: { x: documentOriginX - 10, y: documentOriginY - 10, width: 84, height: 68 } });
    await page.keyboard.press("v");
    const pixelWithoutGhost = await page.screenshot({ clip: ghostProbe });
    check("crop preview ghosts the cropped-away pixels", ghostOutlineCount === 1 && !pixelWithGhost.equals(pixelWithoutGhost), `outline count ${ghostOutlineCount}`);
    await page.keyboard.press("c");
    await page.keyboard.press("Control+z");

    // 3d. Canvas Size dialog, pixel size: linked width 32 -> height 24, centre anchor
    //     keeps the middle of the 64x48 canvas (origin 16,12).
    await page.click('[data-action="open-canvas-size"]');
    await page.check('[data-role="mode-pixels"]');
    await page.fill('[data-role="width"]', "32");
    const linkedHeight = await page.inputValue('[data-role="height"]');
    check("linked size keeps the canvas aspect ratio", linkedHeight === "24", `height ${linkedHeight}`);
    await page.click('[data-role="apply"]');
    const pixelSizeStatus = await page.textContent("#status-bar");
    const pixelSizeExport = await exportAndDecode(page, "canvas-pixel-size.png");
    const pixelSizeExpected = new Uint8Array(32 * 24 * 4);
    for (let rowIndex = 0; rowIndex < 24; rowIndex += 1) {
      const sourceStart = ((rowIndex + 12) * 64 + 16) * 4;
      pixelSizeExpected.set(expectedComposite.subarray(sourceStart, sourceStart + 32 * 4), rowIndex * 32 * 4);
    }
    const pixelSizeDifferences = pixelSizeExport.width === 32 ? describeDifferences(pixelSizeExport.pixels, pixelSizeExpected, 32) : ["wrong size"];
    check("pixel size crops around the anchor and keeps pixels in place", pixelSizeStatus.includes("32 × 24") && pixelSizeDifferences.length === 0, `${pixelSizeExport.width}x${pixelSizeExport.height} ${pixelSizeDifferences.slice(0, 3).join("; ")}`);
    await page.keyboard.press("Control+z");
    const restoredStatus = await page.textContent("#status-bar");
    check("undo restores the canvas size", restoredStatus.includes("64 × 48"), restoredStatus);

    // 3e. Crop to visible content: with the base hidden only the opaque 20x20
    //     overlay at (32,7) is visible, so the canvas becomes exactly that.
    await page.click('.layer-item:last-child .visibility-toggle');
    await page.click('[data-action="open-canvas-size"]');
    const visibleResultText = await page.textContent('[data-role="visible-result"]');
    await page.click('[data-role="apply"]');
    const visibleCropExport = await exportAndDecode(page, "canvas-visible-content.png");
    const visibleCropDifferences = visibleCropExport.width === 20 ? describeDifferences(visibleCropExport.pixels, overlayExpected, 20) : ["wrong size"];
    check("crop to visible content trims to the outermost visible pixels", visibleCropExport.height === 20 && visibleCropDifferences.length === 0, `${visibleResultText} -> ${visibleCropExport.width}x${visibleCropExport.height} ${visibleCropDifferences.slice(0, 3).join("; ")}`);
    await page.keyboard.press("Control+z");
    await page.click('.layer-item:last-child .visibility-toggle');

    // 3f. Esc cancels the dialog without changing anything.
    await page.click('[data-action="open-canvas-size"]');
    await page.keyboard.press("Escape");
    const afterCancelStatus = await page.textContent("#status-bar");
    const dialogClosed = await page.evaluate(() => !document.getElementById("canvas-size-dialog").open);
    check("Esc closes the canvas dialog without changes", dialogClosed && afterCancelStatus.includes("64 × 48"), afterCancelStatus);
    await page.keyboard.press("v");
    await page.click('[data-action="zoom-to-fit"]');

    // 4. Reordering: move the overlay below the base. Base pixels with alpha 255
    //    now cover it; spot-check one fully opaque base pixel inside the overlay area.
    await page.click('[data-action="layer-down"]');
    const names = await page.$$eval(".layer-item .layer-name", (elements) => elements.map((element) => element.textContent));
    check("layer panel lists top layer first after reorder", names.join(",") === "base,overlay", names.join(","));

    // 5. Assets panel: choose a folder, thumbnails render, click adds a layer,
    //    SVG is rasterized at the chosen size, drag-and-drop places at the drop point.
    await page.fill("#asset-vector-size", "40");
    await page.dispatchEvent("#asset-vector-size", "change");
    const [folderChooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#asset-choose-folder")]);
    await folderChooser.setFiles(path.join(fixtureDirectory, "asset-library"));
    await page.waitForFunction(() => document.querySelectorAll(".asset-thumbnail").length === 2);
    const groupTitles = await page.$$eval(".asset-group summary", (elements) => elements.map((element) => element.textContent));
    check("assets panel groups images by subfolder and skips non-images", groupTitles.join("|") === "Pots (1)|Vector (1)", groupTitles.join("|"));
    await page.waitForTimeout(500);
    const thumbnailHasPixels = await page.$eval('.asset-thumbnail canvas', (canvas) => {
      const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      return pixels.some((value, index) => index % 4 === 3 && value > 0);
    });
    check("asset thumbnail is drawn", thumbnailHasPixels);

    await page.click('.asset-thumbnail[title^="shape.svg"]');
    await page.waitForFunction(() => document.querySelectorAll(".layer-item").length === 3);
    const svgExport = await exportAndDecode(page, "with-svg.png");
    const pixelAt = (image, pixelX, pixelY) => [...image.pixels.subarray((pixelY * image.width + pixelX) * 4, (pixelY * image.width + pixelX) * 4 + 4)].join(",");
    const svgPlacedCorrectly =
      pixelAt(svgExport, 12, 14) === "255,0,0,255" && pixelAt(svgExport, 51, 33) === "255,0,0,255" && pixelAt(svgExport, 11, 14) !== "255,0,0,255" && pixelAt(svgExport, 52, 33) !== "255,0,0,255";
    check("SVG asset rasterized at 40px longest side, centred", svgPlacedCorrectly, `${pixelAt(svgExport, 12, 14)} ${pixelAt(svgExport, 11, 14)} ${pixelAt(svgExport, 51, 33)} ${pixelAt(svgExport, 52, 33)}`);
    check("scripts inside SVG assets never run", (await page.evaluate(() => window.__svgScriptRan)) !== true);

    await page.locator('.asset-thumbnail[title^="overlay.png"]').dragTo(page.locator("#viewport"), {
      targetPosition: { x: Math.round((viewportBounds.width - 64) / 2) + 10, y: Math.round((viewportBounds.height - 48) / 2) + 10 },
    });
    await page.waitForFunction(() => document.querySelectorAll(".layer-item").length === 4);
    const droppedExport = await exportAndDecode(page, "with-dropped-asset.png");
    // Dropped at document (10,10): the 20x20 overlay spans 0..19 in both axes.
    check("dragged asset lands centred on the drop point", pixelAt(droppedExport, 0, 0) === [...overlayExpected.subarray(0, 4)].join(",") && pixelAt(droppedExport, 19, 19) === [...overlayExpected.subarray((19 * 20 + 19) * 4, (19 * 20 + 19) * 4 + 4)].join(","), `${pixelAt(droppedExport, 0, 0)} ${pixelAt(droppedExport, 19, 19)}`);

    await page.click('[data-action="zoom-to-fit"]');
    await page.screenshot({ path: path.join(outputDirectory, "ui.png") });

    // 5b. JPG: flattened onto the default white background, quality 100.
    const compositeForFormats = await exportAndDecode(page, "before-formats.png");
    await exportFile(page, "composite.jpg", "jpg", async () => {
      await page.fill('#export-dialog [data-role="jpeg-quality"]', "100");
    });
    const jpegImage = decodeJpegWithPil(path.join(outputDirectory, "composite.jpg"));
    let jpegErrorTotal = 0;
    for (let pixelIndex = 0; pixelIndex < 64 * 48; pixelIndex += 1) {
      const alpha = compositeForFormats.pixels[pixelIndex * 4 + 3] / 255;
      for (let channel = 0; channel < 3; channel += 1) {
        const expected = compositeForFormats.pixels[pixelIndex * 4 + channel] * alpha + 255 * (1 - alpha);
        jpegErrorTotal += Math.abs(jpegImage.rgb[pixelIndex * 3 + channel] - expected);
      }
    }
    const jpegMeanError = jpegErrorTotal / (64 * 48 * 3);
    check("JPG export is the composite flattened onto white", jpegImage.width === 64 && jpegImage.height === 48 && jpegMeanError < 6, `${jpegImage.width}x${jpegImage.height}, mean error ${jpegMeanError.toFixed(2)}`);

    // 5c. SVG: one image per visible layer; the browser's rendering matches the PNG export.
    const svgText = (await exportFile(page, "composite.svg", "svg")).toString("utf8");
    const svgImageCount = (svgText.match(/<image /g) ?? []).length;
    const visibleLayerCount = await page.locator(".layer-item").count();
    const svgRender = await renderSvgInPage(page, svgText, 64, 48);
    const svgDifference = largestPremultipliedDifference(svgRender, compositeForFormats.pixels);
    check("SVG export has one image layer per visible layer", svgImageCount === visibleLayerCount && svgText.includes('inkscape:groupmode="layer"'), `${svgImageCount} images, ${visibleLayerCount} layers`);
    check("SVG export renders like the PNG export", svgDifference <= 3, `largest premultiplied difference ${svgDifference}`);

    // 6. Paint bucket, in a fresh page with the 16x12 fill fixture:
    //    white, black wall at column 7, near-white (250) pixel at (2,2).
    const fillPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    fillPage.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    fillPage.on("pageerror", (error) => consoleErrors.push(error.message));
    await fillPage.goto(`http://localhost:${previewPort}/`);
    await fillPage.evaluate(() => window.localStorage.clear());
    await importFixture(fillPage, "fill.png", 1);
    await fillPage.click('[data-action="zoom-actual"]');
    const fillExpected = new Uint8Array(await readFile(path.join(fixtureDirectory, "fill.rgba")));
    // The canvas keeps its offset inside the viewport, but the viewport moves down when the
    // options bar wraps onto more rows, so the canvas origin is measured before every use.
    const initialFillViewport = await fillPage.locator("#viewport").boundingBox();
    const fillOffsetX = Math.round((initialFillViewport.width - 16) / 2);
    const fillOffsetY = Math.round((initialFillViewport.height - 12) / 2);
    const readFillOrigin = async () => {
      const currentViewport = await fillPage.locator("#viewport").boundingBox();
      return { originX: currentViewport.x + fillOffsetX, originY: currentViewport.y + fillOffsetY };
    };
    const clickFillPixel = async (pixelX, pixelY) => {
      const { originX, originY } = await readFillOrigin();
      await fillPage.mouse.click(originX + pixelX + 0.5, originY + pixelY + 0.5);
    };
    /** Expected fixture with red painted wherever paintPixel(x, y) is true. */
    const expectFillWithRed = (paintPixel) => {
      const expected = new Uint8Array(fillExpected);
      for (let pixelIndex = 0; pixelIndex < 16 * 12; pixelIndex += 1) {
        if (paintPixel(pixelIndex % 16, Math.floor(pixelIndex / 16))) {
          expected.set([255, 0, 0, 255], pixelIndex * 4);
        }
      }
      return expected;
    };
    await fillPage.keyboard.press("m");
    const moveSelectedByM = await fillPage.locator('#tool-bar [data-tool="move"].selected').count();
    const toolTooltips = await fillPage.$$eval("#tool-bar [data-tool]", (buttons) => buttons.map((button) => button.title));
    check("M selects Move; tool bar tooltips read Name (Key)", moveSelectedByM === 1 && toolTooltips.join("|") === "Move (M)|Pan (H)|Transform (Ctrl+T)|Crop (C)|Paint Bucket (G)|Matching Colour Selection (W)|Shaped Select (S)|Brush Select (Q)|Quick Select (Shift+Q)|Paint Brush (B)|Draw (N)|Eraser (E)|Text (T)", toolTooltips.join("|"));

    // Pan tool: H selects it, a left drag moves the view (the canvas shifts on screen)
    // without touching the layer, and the cursor shows an open then closed hand.
    await fillPage.keyboard.press("h");
    const panSelectedByH = await fillPage.locator('#tool-bar [data-tool="pan"].selected').count();
    const panStart = await readFillOrigin();
    const panClip = { x: panStart.originX - 20, y: panStart.originY - 20, width: 56, height: 52 };
    const beforePanShot = await fillPage.screenshot({ clip: panClip });
    await fillPage.mouse.move(panStart.originX + 4, panStart.originY + 4);
    const panHoverCursor = await fillPage.$eval("#viewport", (element) => element.style.cursor);
    await fillPage.mouse.down();
    await fillPage.mouse.move(panStart.originX + 34, panStart.originY + 24, { steps: 4 });
    const panDragCursor = await fillPage.$eval("#viewport", (element) => element.style.cursor);
    await fillPage.mouse.up();
    const afterPanShot = await fillPage.screenshot({ clip: panClip });
    const pannedExport = await exportAndDecode(fillPage, "after-pan.png");
    check(
      "H selects Pan; dragging pans the view without moving the layer",
      panSelectedByH === 1 && !beforePanShot.equals(afterPanShot) && describeDifferences(pannedExport.pixels, fillExpected, 64).length === 0 && panHoverCursor === "grab" && panDragCursor === "grabbing",
      `${panSelectedByH} ${panHoverCursor} ${panDragCursor}`,
    );

    // Wheel / two-finger swipe pans (zoom stays 100%); Ctrl+wheel / pinch zooms.
    const wheelStart = await readFillOrigin();
    const beforeWheelShot = await fillPage.screenshot({ clip: panClip });
    await fillPage.mouse.move(wheelStart.originX + 4, wheelStart.originY + 4);
    await fillPage.mouse.wheel(30, 20);
    await fillPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const afterWheelShot = await fillPage.screenshot({ clip: panClip });
    const wheelPanStatus = await fillPage.textContent("#status-bar");
    await fillPage.keyboard.down("Control");
    await fillPage.mouse.wheel(0, -100);
    await fillPage.keyboard.up("Control");
    const ctrlWheelStatus = await fillPage.textContent("#status-bar");
    check(
      "wheel pans without zooming; Ctrl+wheel zooms one step",
      !beforeWheelShot.equals(afterWheelShot) && wheelPanStatus.includes("· 100% ·") && ctrlWheelStatus.includes("· 115% ·"),
      `${wheelPanStatus} | ${ctrlWheelStatus}`,
    );

    // Wheel mode: the status bar shows it, the Z hotkey and a click switch it, and in Zoom mode
    // the plain wheel zooms. Then the Settings hotkey field refuses a used key and takes a free one.
    await fillPage.click('[data-action="zoom-actual"]');
    const readWheelIndicator = () => fillPage.textContent(".status-bar .wheel-mode-indicator");
    const indicatorAtStart = await readWheelIndicator();
    await fillPage.keyboard.press("z");
    const indicatorAfterHotkey = await readWheelIndicator();
    const zoomModeStart = await readFillOrigin();
    await fillPage.mouse.move(zoomModeStart.originX + 4, zoomModeStart.originY + 4);
    await fillPage.mouse.wheel(0, -100);
    const zoomModeStatus = await fillPage.textContent("#status-bar");
    // A sideways swipe zooms in Zoom mode (deltaX -100 = fingers right = one step in).
    await fillPage.mouse.wheel(-100, 0);
    const sidewaysZoomStatus = await fillPage.textContent("#status-bar");
    await fillPage.click(".status-bar .wheel-mode-indicator");
    const indicatorAfterClick = await readWheelIndicator();
    check(
      "wheel mode shows in the status bar; Z and a click switch it; Zoom mode wheel zooms",
      indicatorAtStart === "Wheel: Pan" && indicatorAfterHotkey === "Wheel: Zoom" && zoomModeStatus.includes("· 115% ·") && sidewaysZoomStatus.includes("· 132.") && indicatorAfterClick === "Wheel: Pan",
      `${indicatorAtStart} -> ${indicatorAfterHotkey} -> ${indicatorAfterClick}; ${zoomModeStatus}`,
    );
    await fillPage.click('[data-action="open-settings"]');
    const hotkeyField = fillPage.locator('[data-setting="wheelModeToggleKey"]');
    await hotkeyField.click();
    await fillPage.keyboard.press("h");
    const refusedMessage = await fillPage.textContent('[data-setting="wheelModeToggleKeyMessage"]');
    await fillPage.keyboard.press("Alt+KeyK");
    const acceptedHotkey = await hotkeyField.textContent();
    const settingsStillOpen = await fillPage.$eval("#settings-dialog", (dialog) => dialog.open);
    await fillPage.locator('[data-setting="zoomSensitivity"]').fill("2");
    await fillPage.click('#settings-dialog button[type="submit"]');
    await fillPage.keyboard.press("z");
    const indicatorAfterOldKey = await readWheelIndicator();
    await fillPage.keyboard.press("Alt+KeyK");
    const indicatorAfterNewKey = await readWheelIndicator();
    await fillPage.keyboard.press("Alt+KeyK");
    await fillPage.click('[data-action="zoom-actual"]');
    const sensitivityStart = await readFillOrigin();
    await fillPage.mouse.move(sensitivityStart.originX + 4, sensitivityStart.originY + 4);
    await fillPage.keyboard.down("Control");
    await fillPage.mouse.wheel(0, -100);
    await fillPage.keyboard.up("Control");
    const sensitiveZoomStatus = await fillPage.textContent("#status-bar");
    check(
      "hotkey field refuses a used key, accepts Alt+K; sensitivity 2 doubles the zoom step",
      refusedMessage.includes("already") && acceptedHotkey === "Alt+K" && settingsStillOpen && indicatorAfterOldKey === "Wheel: Pan" && indicatorAfterNewKey === "Wheel: Zoom" && sensitiveZoomStatus.includes("· 132."),
      `${refusedMessage} | ${acceptedHotkey} | ${indicatorAfterOldKey} ${indicatorAfterNewKey} | ${sensitiveZoomStatus}`,
    );

    // Scroll bars: dragging the horizontal thumb pans sideways only; a track press pages.
    // Zoomed in (~33x) so the tiny fixture gives the thumb room to travel.
    await fillPage.click('[data-action="zoom-actual"]');
    for (let zoomStep = 0; zoomStep < 25; zoomStep += 1) {
      await fillPage.keyboard.press("Control+Equal");
    }
    const horizontalThumb = fillPage.locator("#scroll-bar-horizontal .canvas-scroll-thumb");
    const thumbBox = await horizontalThumb.boundingBox();
    const originBeforeThumbDrag = await readFillOrigin();
    const beforeThumbShot = await fillPage.screenshot({ clip: panClip });
    await fillPage.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await fillPage.mouse.down();
    await fillPage.mouse.move(thumbBox.x + thumbBox.width / 2 + 40, thumbBox.y + thumbBox.height / 2, { steps: 4 });
    await fillPage.mouse.up();
    const thumbBoxAfter = await horizontalThumb.boundingBox();
    const afterThumbShot = await fillPage.screenshot({ clip: panClip });
    const exportAfterScroll = await exportAndDecode(fillPage, "after-scroll-bar.png");
    const verticalThumb = fillPage.locator("#scroll-bar-vertical .canvas-scroll-thumb");
    const verticalBefore = await verticalThumb.boundingBox();
    const verticalTrack = await fillPage.locator("#scroll-bar-vertical").boundingBox();
    await fillPage.mouse.click(verticalTrack.x + verticalTrack.width / 2, verticalTrack.y + verticalTrack.height - 4);
    const verticalAfter = await verticalThumb.boundingBox();
    // Pan mode: a sideways two-finger swipe moves the horizontal thumb only.
    const horizontalBeforeSwipe = await horizontalThumb.boundingBox();
    await fillPage.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y - 100);
    await fillPage.mouse.wheel(60, 0);
    const horizontalAfterSwipe = await horizontalThumb.boundingBox();
    const verticalAfterSwipe = await verticalThumb.boundingBox();
    check(
      "scroll bar thumb drag pans without editing; track press pages; sideways swipe moves the horizontal bar",
      Math.abs(thumbBoxAfter.x - thumbBox.x - 40) <= 1 && !beforeThumbShot.equals(afterThumbShot) && describeDifferences(exportAfterScroll.pixels, fillExpected, 64).length === 0 && verticalAfter.y > verticalBefore.y && horizontalAfterSwipe.x > horizontalBeforeSwipe.x && verticalAfterSwipe.y === verticalAfter.y,
      `swipe ${horizontalBeforeSwipe.x} -> ${horizontalAfterSwipe.x}; thumb ${thumbBox.x} -> ${thumbBoxAfter.x}; vertical ${verticalBefore.y} -> ${verticalAfter.y}; origin ${originBeforeThumbDrag.originX}`,
    );
    await fillPage.evaluate(() => window.localStorage.removeItem("photoeditorlite.settings"));
    await fillPage.click('[data-action="zoom-actual"]');
    await fillPage.click('[data-action="zoom-actual"]');
    await fillPage.keyboard.press("m");
    await fillPage.click('#tool-bar [data-tool="fill"]');
    await fillPage.fill("#fill-color", "#ff0000");

    // 6a. Contiguous, tolerance 32: the left area including the near-white pixel; the wall stops it.
    await clickFillPixel(1, 1);
    const contiguousExport = await exportAndDecode(fillPage, "fill-contiguous.png");
    const contiguousDifferences = describeDifferences(contiguousExport.pixels, expectFillWithRed((pixelX) => pixelX < 7), 16);
    const layerCountAfterFill = await fillPage.locator(".layer-item").count();
    check("paint bucket fills the connected area of the layer itself", contiguousDifferences.length === 0 && layerCountAfterFill === 1, `${layerCountAfterFill} layers; ${contiguousDifferences.slice(0, 3).join("; ")}`);
    await fillPage.keyboard.press("Control+z");
    const undoneFillExport = await exportAndDecode(fillPage, "fill-undone.png");
    check("undo restores the layer pixels exactly", describeDifferences(undoneFillExport.pixels, fillExpected, 16).length === 0);
    await fillPage.keyboard.press("Control+y");
    const redoneFillExport = await exportAndDecode(fillPage, "fill-redone.png");
    await fillPage.keyboard.press("Control+z");
    const undoneAgainExport = await exportAndDecode(fillPage, "fill-undone-again.png");
    check(
      "redo re-applies the fill exactly and undo removes it again (changed-area patches)",
      describeDifferences(redoneFillExport.pixels, expectFillWithRed((pixelX) => pixelX < 7), 16).length === 0 &&
        describeDifferences(undoneAgainExport.pixels, fillExpected, 16).length === 0,
    );

    // 6a2. Feather 4: the fill fades across the wall instead of stopping dead at it.
    await fillPage.fill("#fill-feather", "4");
    await clickFillPixel(1, 1);
    const featherExport = await exportAndDecode(fillPage, "fill-feathered.png");
    const featherPixel = (pixelX, pixelY) => [...featherExport.pixels.subarray((pixelY * 16 + pixelX) * 4, (pixelY * 16 + pixelX) * 4 + 4)].join(",");
    check(
      "feathered fill is solid inside, soft across the edge, untouched far away",
      featherPixel(0, 5) === "255,0,0,255" && featherPixel(8, 5) !== "255,0,0,255" && featherPixel(8, 5) !== "255,255,255,255" && featherPixel(15, 5) === "255,255,255,255",
      `${featherPixel(0, 5)} | ${featherPixel(8, 5)} | ${featherPixel(15, 5)}`,
    );
    await fillPage.keyboard.press("Control+z");
    await fillPage.fill("#fill-feather", "0");

    // 6b. Not contiguous, tolerance 0: every pure-white pixel on both sides, but not the 250 grey.
    await fillPage.fill("#fill-tolerance", "0");
    await fillPage.uncheck("#fill-contiguous");
    await clickFillPixel(1, 1);
    const globalExport = await exportAndDecode(fillPage, "fill-global.png");
    const globalDifferences = describeDifferences(globalExport.pixels, expectFillWithRed((pixelX, pixelY) => pixelX !== 7 && !(pixelX === 2 && pixelY === 2)), 16);
    check("non-contiguous fill with tolerance 0 matches exact colours everywhere", globalDifferences.length === 0, globalDifferences.slice(0, 3).join("; "));
    await fillPage.keyboard.press("Control+z");

    // 6b2. Edge blend 10 at tolerance 0: the near-white (250) pixel inside the
    //      area gets a partial fill; the black wall is far outside the band.
    await fillPage.check("#fill-contiguous");
    await fillPage.fill("#fill-edge-blend", "10");
    await clickFillPixel(1, 1);
    const edgeBlendExport = await exportAndDecode(fillPage, "fill-edge-blend.png");
    const edgeBlendPixel = (pixelX, pixelY) => [...edgeBlendExport.pixels.subarray((pixelY * 16 + pixelX) * 4, (pixelY * 16 + pixelX) * 4 + 4)].join(",");
    const blendedPixel = edgeBlendPixel(2, 2).split(",").map(Number);
    check(
      "edge blend partly fills colours just past the tolerance",
      edgeBlendPixel(1, 1) === "255,0,0,255" && blendedPixel[0] >= 250 && blendedPixel[1] > 0 && blendedPixel[1] < 250 && blendedPixel[1] === blendedPixel[2] && edgeBlendPixel(7, 5) === "0,0,0,255" && edgeBlendPixel(12, 5) === "255,255,255,255",
      `${edgeBlendPixel(1, 1)} | ${edgeBlendPixel(2, 2)} | ${edgeBlendPixel(7, 5)} | ${edgeBlendPixel(12, 5)}`,
    );
    await fillPage.keyboard.press("Control+z");
    await fillPage.fill("#fill-edge-blend", "0");

    // 6b3. Matching Colour Selection (W): click, Shift+click adds, Ctrl+Shift+I inverts, undo steps back, Ctrl+D clears.
    const readSelectionStatus = async () => ((await fillPage.textContent("#status-bar")).match(/Selection (\d+ × \d+) px/) ?? [null, "none"])[1];
    // Close gaps off here: the 1 px wall between the two areas must stay unselected.
    await fillPage.click('#tool-bar [data-tool="color-select"]');
    await fillPage.fill("#select-close-gaps", "0");
    await fillPage.click('#tool-bar [data-tool="color-select"]');
    await clickFillPixel(1, 1);
    const leftSelection = await readSelectionStatus();
    await fillPage.keyboard.down("Shift");
    await clickFillPixel(12, 5);
    await fillPage.keyboard.up("Shift");
    const bothSidesSelection = await readSelectionStatus();
    await fillPage.keyboard.press("Control+Shift+I");
    const invertedSelection = await readSelectionStatus();
    const exportWithSelection = await exportAndDecode(fillPage, "fill-with-selection.png");
    await fillPage.keyboard.press("Control+z");
    await fillPage.keyboard.press("Control+z");
    const afterUndoSelection = await readSelectionStatus();
    await fillPage.keyboard.press("Control+d");
    const clearedSelection = await readSelectionStatus();
    await fillPage.keyboard.press("Control+a");
    const allSelection = await readSelectionStatus();
    await fillPage.keyboard.press("Control+d");
    check(
      "matching colour selection selects, adds, inverts, undoes and clears; export ignores it",
      leftSelection === "7 × 12" &&
        bothSidesSelection === "16 × 12" &&
        invertedSelection === "1 × 12" &&
        afterUndoSelection === "7 × 12" &&
        clearedSelection === "none" &&
        allSelection === "16 × 12" &&
        describeDifferences(exportWithSelection.pixels, fillExpected, 16).length === 0,
      [leftSelection, bothSidesSelection, invertedSelection, afterUndoSelection, clearedSelection, allSelection].join(" | "),
    );
    // Close gaps 1 (the default): Shift+click on the other side of the 1 px wall joins the two
    // areas, so the wall is selected too and inverting leaves nothing.
    await fillPage.fill("#select-close-gaps", "1");
    await fillPage.click('#tool-bar [data-tool="color-select"]');
    await clickFillPixel(1, 1);
    await fillPage.keyboard.down("Shift");
    await clickFillPixel(12, 5);
    await fillPage.keyboard.up("Shift");
    await fillPage.keyboard.press("Control+Shift+I");
    const invertedAfterBridge = await readSelectionStatus();
    await fillPage.keyboard.press("Control+z");
    await fillPage.keyboard.press("Control+d");
    check("Close gaps joins two wand areas across a 1 px line when adding", invertedAfterBridge === "none", invertedAfterBridge);
    // 6b4. Shaped Select (S): rectangle drag, polygon clicks + Enter, and "Only a colour" (contiguous
    //      seeds at the shape's centre, which is on the right of the wall).
    const dragFillPixels = async (fromX, fromY, toX, toY) => {
      const { originX: fillOriginX, originY: fillOriginY } = await readFillOrigin();
      await fillPage.mouse.move(fillOriginX + fromX + 0.5, fillOriginY + fromY + 0.5);
      await fillPage.mouse.down();
      await fillPage.mouse.move(fillOriginX + toX + 0.5, fillOriginY + toY + 0.5, { steps: 8 });
      await fillPage.mouse.up();
    };
    await fillPage.click('#tool-bar [data-tool="shape-select"]');
    await dragFillPixels(2, 2, 6, 5);
    const rectangleSelection = await readSelectionStatus();
    await fillPage.click('[data-select-shape="polygon"]');
    for (const [cornerX, cornerY] of [[1, 1], [9, 1], [9, 9]]) {
      await clickFillPixel(cornerX, cornerY);
    }
    await fillPage.keyboard.press("Enter");
    const polygonSelection = await readSelectionStatus();
    await fillPage.click('[data-select-shape="rectangle"]');
    await fillPage.check("#shape-color-limit");
    await fillPage.fill("#select-tolerance", "0");
    await dragFillPixels(0, 0, 15, 11);
    const colourLimitedSelection = await readSelectionStatus();
    const statusAfterLimit = await fillPage.textContent("#status-bar");
    await fillPage.uncheck("#shape-color-limit");
    check(
      "shaped select: rectangle, polygon, and only-a-colour inside the shape",
      rectangleSelection === "4 × 3" && polygonSelection === "9 × 9" && colourLimitedSelection === "8 × 11",
      [rectangleSelection, polygonSelection, colourLimitedSelection, statusAfterLimit].join(" | "),
    );

    // 6b5. Brush Select (Q), size 3 across the wall: limited to the start colour it stops at the wall; unlimited it crosses.
    await fillPage.click('#tool-bar [data-tool="brush-select"]');
    await fillPage.fill("#brush-select-size", "3");
    await dragFillPixels(1, 6, 12, 6);
    const limitedBrushSelection = await readSelectionStatus();
    await fillPage.uncheck("#brush-color-limit");
    await dragFillPixels(1, 6, 12, 6);
    const unlimitedBrushSelection = await readSelectionStatus();
    await fillPage.check("#brush-color-limit");
    await fillPage.fill("#select-tolerance", "32");
    await fillPage.keyboard.press("Control+d");
    check(
      "brush select paints a selection, stopping at a colour change when limited",
      limitedBrushSelection === "7 × 3" && unlimitedBrushSelection === "14 × 3",
      `${limitedBrushSelection} | ${unlimitedBrushSelection}`,
    );
    // 6b5b. Quick Select (Shift+Q): a click grows to the colour edge (the wall stops it); the next
    //       stroke adds without Shift, Close gaps joins across the wall, each stroke is one undo
    //       step, and Reach 1 keeps a dab inside the brush.
    {
      await fillPage.click('#tool-bar [data-tool="brush-select"]');
      await fillPage.keyboard.press("Shift+Q");
      const isQuickSelectActive = await fillPage.$eval('#tool-bar [data-tool="quick-select"]', (button) => button.classList.contains("selected"));
      await fillPage.fill("#quick-select-size", "3");
      await fillPage.fill("#quick-select-reach", "10");
      await clickFillPixel(1, 6);
      const quickClickSelection = await readSelectionStatus();
      await dragFillPixels(10, 3, 14, 8);
      const quickAddedSelection = await readSelectionStatus();
      await fillPage.keyboard.press("Control+Shift+I");
      const quickInvertedSelection = await readSelectionStatus();
      await fillPage.keyboard.press("Control+z");
      await fillPage.keyboard.press("Control+z");
      const quickUndoneSelection = await readSelectionStatus();
      await fillPage.keyboard.press("Control+d");
      // Choosing another tool ends auto-add; Reach 1 = only under the 3 px brush.
      await fillPage.click('#tool-bar [data-tool="brush-select"]');
      await fillPage.click('#tool-bar [data-tool="quick-select"]');
      await fillPage.fill("#quick-select-reach", "1");
      await clickFillPixel(3, 6);
      const quickReachSelection = await readSelectionStatus();
      await fillPage.fill("#quick-select-reach", "3");
      await fillPage.keyboard.press("Control+d");
      check(
        "quick select grows to colour edges, auto-adds, closes gaps, undoes per stroke and respects reach",
        isQuickSelectActive &&
          quickClickSelection === "7 × 12" &&
          quickAddedSelection === "16 × 12" &&
          quickInvertedSelection === "none" &&
          quickUndoneSelection === "7 × 12" &&
          quickReachSelection === "3 × 3",
        [isQuickSelectActive, quickClickSelection, quickAddedSelection, quickInvertedSelection, quickUndoneSelection, quickReachSelection].join(" | "),
      );
    }
    // 6b6. Own block scope: these names repeat ones used by other sections.
    {
      // 6b6. Tools respect the selection. The rectangle is dragged along pixel edges, so it
      //      covers exactly columns 2..5 and rows 2..4 (4 x 3, including the 250-grey pixel at (2,2)).
      const isInSelectedRect = (pixelX, pixelY) => pixelX >= 2 && pixelX <= 5 && pixelY >= 2 && pixelY <= 4;
      const selectTestRectangle = async () => {
        await fillPage.click('#tool-bar [data-tool="shape-select"]');
        const { originX, originY } = await readFillOrigin();
        await fillPage.mouse.move(originX + 2, originY + 2);
        await fillPage.mouse.down();
        await fillPage.mouse.move(originX + 6, originY + 5, { steps: 8 });
        await fillPage.mouse.up();
      };
      const readPixel = (exported, pixelX, pixelY) => [...exported.pixels.subarray((pixelY * 16 + pixelX) * 4, (pixelY * 16 + pixelX) * 4 + 4)].join(",");
      const readLayerNames = () => fillPage.$$eval(".layer-item .layer-name", (elements) => elements.map((element) => element.textContent).join(","));
      /** Fixture with every pixel inside the test rectangle made fully transparent. */
      const expectRectangleCleared = () => {
        const expected = new Uint8Array(fillExpected);
        for (let pixelIndex = 0; pixelIndex < 16 * 12; pixelIndex += 1) {
          if (isInSelectedRect(pixelIndex % 16, Math.floor(pixelIndex / 16))) {
            // Exports write fully transparent pixels as 0,0,0,0.
            expected.fill(0, pixelIndex * 4, pixelIndex * 4 + 4);
          }
        }
        return expected;
      };
      await selectTestRectangle();
      const testRectangleSize = await readSelectionStatus();

      // Paint Bucket (tolerance 0, contiguous): only inside the selection; the 250 grey does not match.
      await fillPage.click('#tool-bar [data-tool="fill"]');
      await clickFillPixel(4, 3);
      const clippedFillExport = await exportAndDecode(fillPage, "fill-clipped.png");
      const clippedFillDifferences = describeDifferences(
        clippedFillExport.pixels,
        expectFillWithRed((pixelX, pixelY) => isInSelectedRect(pixelX, pixelY) && !(pixelX === 2 && pixelY === 2)),
        16,
      );
      await clickFillPixel(12, 8);
      const outsideClickMessage = await fillPage.textContent("#status-bar");
      const outsideClickExport = await exportAndDecode(fillPage, "fill-outside-selection.png");
      await fillPage.keyboard.press("Control+z");
      check(
        "paint bucket fills only inside the selection; a click outside it does nothing",
        testRectangleSize === "4 × 3" &&
          clippedFillDifferences.length === 0 &&
          describeDifferences(outsideClickExport.pixels, clippedFillExport.pixels, 16).length === 0 &&
          outsideClickMessage.includes("inside the selected area"),
        `${testRectangleSize}; ${clippedFillDifferences.slice(0, 3).join("; ")}`,
      );

      // Delete clears the selected pixels (the layer stays, so does the selection); undo restores them.
      await fillPage.keyboard.press("Delete");
      const clearedExport = await exportAndDecode(fillPage, "selection-cleared.png");
      const layersAfterClear = await fillPage.locator(".layer-item").count();
      const selectionAfterClear = await readSelectionStatus();
      await fillPage.keyboard.press("Control+z");
      const unclearedExport = await exportAndDecode(fillPage, "selection-uncleared.png");
      check(
        "Delete with a selection clears the selected pixels and keeps the layer",
        describeDifferences(clearedExport.pixels, expectRectangleCleared(), 16).length === 0 &&
          layersAfterClear === 1 &&
          selectionAfterClear === "4 × 3" &&
          describeDifferences(unclearedExport.pixels, fillExpected, 16).length === 0,
        `${layersAfterClear} layers, selection ${selectionAfterClear}`,
      );

      // Ctrl+J copies to a new layer exactly over the original; Ctrl+Shift+J cuts.
      await fillPage.keyboard.press("Control+j");
      const namesAfterCopy = await readLayerNames();
      const selectionAfterCopy = await readSelectionStatus();
      const copiedExport = await exportAndDecode(fillPage, "layer-via-copy.png");
      await fillPage.click(".layer-item:nth-child(2) .visibility-toggle");
      const copyOnlyExport = await exportAndDecode(fillPage, "layer-via-copy-only.png");
      await fillPage.click(".layer-item:nth-child(2) .visibility-toggle");
      // Hiding and showing are undo steps too: three undos take back the copy.
      for (let undoIndex = 0; undoIndex < 3; undoIndex += 1) {
        await fillPage.keyboard.press("Control+z");
      }
      await fillPage.keyboard.press("Control+Shift+j");
      const namesAfterCut = await readLayerNames();
      await fillPage.click(".layer-item:first-child .visibility-toggle");
      const cutHoleExport = await exportAndDecode(fillPage, "layer-via-cut-hole.png");
      await fillPage.click(".layer-item:first-child .visibility-toggle");
      for (let undoIndex = 0; undoIndex < 3; undoIndex += 1) {
        await fillPage.keyboard.press("Control+z");
      }
      const afterCutUndoNames = await readLayerNames();
      const afterCutUndoSelection = await readSelectionStatus();
      check(
        "Layer via Copy and Layer via Cut make a new layer over the selected pixels, in one undo step each",
        namesAfterCopy === "fill copy,fill" &&
          selectionAfterCopy === "none" &&
          describeDifferences(copiedExport.pixels, fillExpected, 16).length === 0 &&
          readPixel(copyOnlyExport, 3, 3) === "255,255,255,255" &&
          readPixel(copyOnlyExport, 2, 2) === "250,250,250,255" &&
          readPixel(copyOnlyExport, 1, 3).endsWith(",0") &&
          readPixel(copyOnlyExport, 6, 3).endsWith(",0") &&
          namesAfterCut === "fill cut,fill" &&
          describeDifferences(cutHoleExport.pixels, expectRectangleCleared(), 16).length === 0 &&
          afterCutUndoNames === "fill" &&
          afterCutUndoSelection === "4 × 3",
        [namesAfterCopy, selectionAfterCopy, namesAfterCut, afterCutUndoNames, afterCutUndoSelection, readPixel(copyOnlyExport, 2, 2)].join(" | "),
      );

      // Move with a selection: the selected pixels are cut to a layer and dragged 5 px right (over the wall).
      await fillPage.click('#tool-bar [data-tool="move"]');
      await dragFillPixels(4, 3, 9, 3);
      const movedExport = await exportAndDecode(fillPage, "selection-moved.png");
      const namesAfterMove = await readLayerNames();
      await fillPage.keyboard.press("Control+z");
      await fillPage.keyboard.press("Control+z");
      const afterMoveUndoExport = await exportAndDecode(fillPage, "selection-move-undone.png");
      check(
        "Move with a selection lifts the selected pixels to their own layer and moves them",
        namesAfterMove === "fill cut,fill" &&
          readPixel(movedExport, 3, 3).endsWith(",0") &&
          readPixel(movedExport, 7, 3) === "255,255,255,255" &&
          readPixel(movedExport, 7, 6) === "0,0,0,255" &&
          describeDifferences(afterMoveUndoExport.pixels, fillExpected, 16).length === 0 &&
          (await readLayerNames()) === "fill",
        `${namesAfterMove}; ${readPixel(movedExport, 3, 3)} | ${readPixel(movedExport, 7, 3)}`,
      );

      // Transform with a selection: choosing the tool lifts the selected pixels at once.
      await fillPage.click('#tool-bar [data-tool="transform"]');
      const namesAfterTransformTool = await readLayerNames();
      const selectionAfterTransformTool = await readSelectionStatus();
      await fillPage.keyboard.press("Control+z");
      check(
        "choosing Transform with a selection cuts it to its own layer",
        namesAfterTransformTool === "fill cut,fill" && selectionAfterTransformTool === "none" && (await readLayerNames()) === "fill",
        `${namesAfterTransformTool} | ${selectionAfterTransformTool}`,
      );

      // Crop tool: canvas to the selection's box, and layer to the selection (non-destructive).
      await fillPage.click('#tool-bar [data-tool="crop"]');
      await fillPage.click('[data-action="crop-canvas-to-selection"]');
      const canvasCroppedExport = await exportAndDecode(fillPage, "crop-canvas-to-selection.png");
      const selectionAfterCanvasCrop = await readSelectionStatus();
      await fillPage.keyboard.press("Control+z");
      // Cropping the canvas zooms to fit; go back to 100% so pixel clicks land where expected.
      await fillPage.click('[data-action="zoom-actual"]');
      await fillPage.click('[data-action="crop-layer-to-selection"]');
      const layerCroppedExport = await exportAndDecode(fillPage, "crop-layer-to-selection.png");
      await fillPage.keyboard.press("Control+z");
      const afterCropUndoExport = await exportAndDecode(fillPage, "crop-to-selection-undone.png");
      // Only the test rectangle is left visible: transparent everywhere else.
      const expectOnlyRectangle = new Uint8Array(fillExpected);
      for (let pixelIndex = 0; pixelIndex < 16 * 12; pixelIndex += 1) {
        if (!isInSelectedRect(pixelIndex % 16, Math.floor(pixelIndex / 16))) {
          expectOnlyRectangle.fill(0, pixelIndex * 4, pixelIndex * 4 + 4);
        }
      }
      const layerCropDifferences = describeDifferences(layerCroppedExport.pixels, expectOnlyRectangle, 16);
      check(
        "crop canvas and crop layer to the selection",
        canvasCroppedExport.width === 4 && canvasCroppedExport.height === 3 && selectionAfterCanvasCrop === "4 × 3" && layerCropDifferences.length === 0,
        `${canvasCroppedExport.width}x${canvasCroppedExport.height} | ${selectionAfterCanvasCrop} | ${layerCropDifferences.slice(0, 3).join("; ")}`,
      );
      check(
        "crop to selection undoes in one step",
        describeDifferences(afterCropUndoExport.pixels, fillExpected, 16).length === 0,
      );
      await fillPage.keyboard.press("Control+d");
    }
    // 6b7. Paint Brush (B), Draw (N) and Eraser (E), in red (the Paint Bucket colour).
    {
      const readPixel = (exported, pixelX, pixelY) => [...exported.pixels.subarray((pixelY * 16 + pixelX) * 4, (pixelY * 16 + pixelX) * 4 + 4)].join(",");
      /** Pixels that differ from the fixture, as "x,y". */
      const listChangedPixels = (exported) => describeDifferences(exported.pixels, fillExpected, 16).map((line) => line.match(/^\((\d+,\d+)\)/)?.[1]);
      await fillPage.click('#tool-bar [data-tool="draw"]');
      await fillPage.fill("#paint-size", "1");
      await fillPage.click('#tool-bar [data-tool="draw"]');
      await dragFillPixels(9, 1, 13, 1);
      const drawnLine = await exportAndDecode(fillPage, "draw-line.png");
      await fillPage.keyboard.down("Shift");
      await clickFillPixel(13, 4);
      await fillPage.keyboard.up("Shift");
      const shiftLine = await exportAndDecode(fillPage, "draw-shift-line.png");
      await fillPage.keyboard.press("Control+z");
      const afterOneUndo = await exportAndDecode(fillPage, "draw-undo-shift-line.png");
      await fillPage.keyboard.press("Control+z");
      const afterTwoUndos = await exportAndDecode(fillPage, "draw-undo-line.png");
      check(
        "Draw at 1 px colours exactly the pixels along the path; Shift+click draws a straight line; each stroke is one undo step",
        listChangedPixels(drawnLine).join(" ") === "9,1 10,1 11,1 12,1 13,1" &&
          readPixel(drawnLine, 11, 1) === "255,0,0,255" &&
          listChangedPixels(shiftLine).join(" ") === "9,1 10,1 11,1 12,1 13,1 13,2 13,3 13,4" &&
          listChangedPixels(afterOneUndo).length === 5 &&
          listChangedPixels(afterTwoUndos).length === 0,
        `${listChangedPixels(drawnLine).join(" ")} | ${listChangedPixels(shiftLine).join(" ")}`,
      );

      // Eraser, hard, 3 px, one click: the 3 x 3 block around the pixel becomes transparent.
      await fillPage.click('#tool-bar [data-tool="eraser"]');
      await fillPage.fill("#paint-size", "3");
      await fillPage.fill("#paint-hardness", "100");
      await fillPage.click('#tool-bar [data-tool="eraser"]');
      await clickFillPixel(11, 8);
      const erased = await exportAndDecode(fillPage, "eraser.png");
      await fillPage.keyboard.press("Control+z");
      check(
        "Eraser clears the pixels under it",
        readPixel(erased, 11, 8) === "0,0,0,0" && readPixel(erased, 11, 6) === "255,255,255,255" && readPixel(erased, 14, 8) === "255,255,255,255",
        `${readPixel(erased, 11, 8)} | ${readPixel(erased, 10, 8)} | ${readPixel(erased, 11, 6)}`,
      );

      // Paint Brush with a selection (columns 2..5, rows 2..4): a wide stroke along row 3 paints only inside it.
      await fillPage.click('#tool-bar [data-tool="shape-select"]');
      const { originX, originY } = await readFillOrigin();
      await fillPage.mouse.move(originX + 2, originY + 2);
      await fillPage.mouse.down();
      await fillPage.mouse.move(originX + 6, originY + 5, { steps: 8 });
      await fillPage.mouse.up();
      await fillPage.click('#tool-bar [data-tool="paint-brush"]');
      await fillPage.fill("#paint-size", "8");
      await fillPage.click('#tool-bar [data-tool="paint-brush"]');
      await dragFillPixels(0, 3, 15, 3);
      const painted = await exportAndDecode(fillPage, "paint-in-selection.png");
      const paintedPixels = listChangedPixels(painted);
      await fillPage.keyboard.press("Control+z");
      await fillPage.keyboard.press("Control+d");
      const afterPaintUndo = await exportAndDecode(fillPage, "paint-undone.png");
      check(
        "Paint Brush paints only inside the selection, as one undo step",
        paintedPixels.length > 0 &&
          paintedPixels.every((pixel) => {
            const [pixelX, pixelY] = pixel.split(",").map(Number);
            return pixelX >= 2 && pixelX <= 5 && pixelY >= 2 && pixelY <= 4;
          }) &&
          readPixel(painted, 4, 3).startsWith("255,") &&
          readPixel(painted, 4, 3) !== "255,255,255,255" &&
          listChangedPixels(afterPaintUndo).length === 0,
        `${paintedPixels.join(" ")} | ${readPixel(painted, 4, 3)}`,
      );
    }
    await fillPage.click('#tool-bar [data-tool="fill"]');

    // 6c. Setting on: the fill goes on a new layer above; the original layer is untouched.
    await fillPage.check("#fill-contiguous");
    await fillPage.click('[data-action="open-settings"]');
    await fillPage.check('[data-setting="fillCreatesNewLayer"]');
    await fillPage.click('#settings-dialog button[type="submit"]');
    await clickFillPixel(12, 5);
    await fillPage.waitForFunction(() => document.querySelectorAll(".layer-item").length === 2);
    const layerNames = await fillPage.$$eval(".layer-item .layer-name", (elements) => elements.map((element) => element.textContent));
    const newLayerExport = await exportAndDecode(fillPage, "fill-new-layer.png");
    const newLayerDifferences = describeDifferences(newLayerExport.pixels, expectFillWithRed((pixelX) => pixelX > 7), 16);
    await fillPage.click(".layer-item:first-child .visibility-toggle");
    const originalOnlyExport = await exportAndDecode(fillPage, "fill-original-untouched.png");
    check(
      "fill-on-new-layer setting adds the fill above and leaves the layer untouched",
      layerNames.join(",") === "fill fill,fill" && newLayerDifferences.length === 0 && describeDifferences(originalOnlyExport.pixels, fillExpected, 16).length === 0,
      `${layerNames.join(",")}; ${newLayerDifferences.slice(0, 3).join("; ")}`,
    );
    const settingSurvivesReload = await fillPage.evaluate(() => JSON.parse(window.localStorage.getItem("photoeditorlite.settings")).fillCreatesNewLayer === true);
    check("fill setting is saved", settingSurvivesReload);
    // 6d. SVG export of a perspective-distorted layer: baked to pixels, still matches the PNG.
    await fillPage.click(".layer-item:first-child .visibility-toggle");
    await fillPage.click(".layer-item:last-child");
    await fillPage.keyboard.press("Control+t");
    await fillPage.click('[data-transform-mode="distort"]');
    const { originX: fillOriginX, originY: fillOriginY } = await readFillOrigin();
    await fillPage.mouse.move(fillOriginX + 16, fillOriginY + 12);
    await fillPage.mouse.down();
    await fillPage.mouse.move(fillOriginX + 13, fillOriginY + 10, { steps: 3 });
    await fillPage.mouse.up();
    const distortedPng = await exportAndDecode(fillPage, "distorted-for-svg.png");
    const distortedSvgText = (await exportFile(fillPage, "distorted.svg", "svg")).toString("utf8");
    const distortedSvgDifference = largestPremultipliedDifference(await renderSvgInPage(fillPage, distortedSvgText, 16, 12), distortedPng.pixels);
    check("SVG bakes a perspective-distorted layer to matching pixels", !distortedSvgText.includes("matrix(") && distortedSvgDifference <= 3, `largest premultiplied difference ${distortedSvgDifference}`);
    await fillPage.close();

    // 7. Layer menu: lock, groups, group opacity, colour layers.
    const layerPage = await browser.newPage({ viewport: { width: 1000, height: 700 }, acceptDownloads: true });
    layerPage.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    layerPage.on("pageerror", (error) => consoleErrors.push(error.message));
    await layerPage.goto(`http://localhost:${previewPort}/`);
    await importFixture(layerPage, "base.png", 1);
    await importFixture(layerPage, "overlay.png", 2);
    const layerViewport = await layerPage.locator("#viewport").boundingBox();
    const layerOriginX = layerViewport.x + Math.round((layerViewport.width - 64) / 2);
    const layerOriginY = layerViewport.y + Math.round((layerViewport.height - 48) / 2);
    /** Drags on the canvas from a document point by a whole-pixel offset. */
    const dragOnCanvas = async (documentX, documentY, deltaX, deltaY) => {
      await layerPage.mouse.move(layerOriginX + documentX, layerOriginY + documentY);
      await layerPage.mouse.down();
      await layerPage.mouse.move(layerOriginX + documentX + deltaX, layerOriginY + documentY + deltaY, { steps: 4 });
      await layerPage.mouse.up();
    };
    /** Runs a command from the layer panel's ⋯ menu. */
    const runLayerMenuCommand = async (command) => {
      await layerPage.click("#layer-menu-button");
      await layerPage.click(`#layer-menu [data-layer-command="${command}"]`);
    };
    const layerRowKinds = () => layerPage.$$eval(".layer-item", (rows) => rows.map((row) => row.dataset.layerKind).join(","));
    const unmovedComposite = compositeOpaque(baseExpected, 64, overlayExpected, 20, 20, 22, 14);

    // 7a. Locked overlay: dragging and Delete do nothing, and say why.
    await layerPage.click(".layer-item:first-child .lock-toggle");
    await dragOnCanvas(32, 24, 10, -7);
    await layerPage.keyboard.press("Delete");
    const lockStatus = await layerPage.textContent("#status-bar");
    const lockedRowCount = await layerPage.locator(".layer-item").count();
    const lockedExport = await exportAndDecode(layerPage, "locked-drag.png");
    check(
      "a locked layer cannot be dragged or deleted",
      describeDifferences(lockedExport.pixels, unmovedComposite, 64).length === 0 && lockedRowCount === 2 && /locked/i.test(lockStatus),
      `${lockedRowCount} rows; ${lockStatus}`,
    );
    await layerPage.click(".layer-item:first-child .lock-toggle");

    // 7b. Ctrl+click both layers, Ctrl+G: one group; a canvas drag moves both as one.
    await layerPage.click(".layer-item:last-child .layer-name", { modifiers: ["Control"] });
    await layerPage.keyboard.press("Control+g");
    await layerPage.waitForFunction(() => document.querySelectorAll(".layer-item").length === 3);
    const groupedKinds = await layerRowKinds();
    await dragOnCanvas(32, 24, 10, -7);
    const groupMoveExport = await exportAndDecode(layerPage, "group-moved.png");
    /** The unmoved composite shifted by (10, -7); uncovered pixels are transparent. */
    const shiftedComposite = new Uint8Array(64 * 48 * 4);
    for (let pixelY = 0; pixelY < 48; pixelY += 1) {
      for (let pixelX = 0; pixelX < 64; pixelX += 1) {
        const sourceX = pixelX - 10;
        const sourceY = pixelY + 7;
        if (sourceX >= 0 && sourceY < 48) {
          const sourceIndex = (sourceY * 64 + sourceX) * 4;
          shiftedComposite.set(unmovedComposite.subarray(sourceIndex, sourceIndex + 4), (pixelY * 64 + pixelX) * 4);
        }
      }
    }
    const groupMoveDifferences = describeDifferences(groupMoveExport.pixels, shiftedComposite, 64);
    check(
      "grouped layers are listed under their group and drag as one",
      groupedKinds === "group,image,image" && groupMoveDifferences.length === 0,
      `${groupedKinds}; ${groupMoveDifferences.slice(0, 3).join("; ")}`,
    );

    // 7c. Group opacity 50%: the group is flattened first, then faded (no base showing through the overlay).
    await layerPage.evaluate(() => {
      const slider = document.querySelector("#layer-opacity");
      slider.value = "50";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const fadedExport = await exportAndDecode(layerPage, "group-faded.png");
    let largestFadeError = 0;
    for (let index = 0; index < shiftedComposite.length; index += 4) {
      const expectedAlpha = shiftedComposite[index + 3] * 0.5;
      largestFadeError = Math.max(largestFadeError, Math.abs(fadedExport.pixels[index + 3] - expectedAlpha));
      if (expectedAlpha >= 32) {
        for (let channel = 0; channel < 3; channel += 1) {
          largestFadeError = Math.max(largestFadeError, Math.abs(fadedExport.pixels[index + channel] - shiftedComposite[index + channel]));
        }
      }
    }
    check("group opacity fades the flattened group as one", largestFadeError <= 2, `largest error ${largestFadeError}`);

    // 7d. SVG keeps the group as a nested Inkscape layer with its opacity, and renders like the PNG.
    const groupSvgText = (await exportFile(layerPage, "groups.svg", "svg")).toString("utf8");
    const groupSvgDifference = largestPremultipliedDifference(await renderSvgInPage(layerPage, groupSvgText, 64, 48), fadedExport.pixels);
    const nestedGroupPattern = /inkscape:label="Group 1" opacity="0.5">\s*<g [^>]*inkscape:label="base">[\s\S]*<g [^>]*inkscape:label="overlay">/;
    check(
      "SVG nests grouped layers and matches the PNG",
      nestedGroupPattern.test(groupSvgText) && groupSvgDifference <= 3,
      `nested ${nestedGroupPattern.test(groupSvgText)}, largest premultiplied difference ${groupSvgDifference}`,
    );
    await layerPage.keyboard.press("Control+z");

    // 7e. New colour layer (starts with the Paint Bucket colour) covers the canvas, and still does after a resize.
    await layerPage.evaluate(() => {
      document.querySelector("#fill-color").value = "#00ff00";
    });
    await runLayerMenuCommand("new-color");
    await layerPage.waitForFunction(() => document.querySelectorAll(".layer-item").length === 4);
    const colorKinds = await layerRowKinds();
    const colorExport = await exportAndDecode(layerPage, "colour-layer.png");
    const allPixelsAre = (exported, rgba) => exported.pixels.every((value, index) => value === rgba[index % 4]);
    await layerPage.keyboard.press("c");
    await layerPage.click('[data-action="open-canvas-size"]');
    await layerPage.check('[data-role="mode-pixels"]');
    await layerPage.fill('[data-role="width"]', "96");
    await layerPage.click('[data-role="apply"]');
    await layerPage.keyboard.press("m");
    const grownColorExport = await exportAndDecode(layerPage, "colour-layer-grown.png");
    check(
      "a colour layer covers the whole canvas, also after the canvas grows",
      colorKinds === "color,group,image,image" && allPixelsAre(colorExport, [0, 255, 0, 255]) && grownColorExport.width === 96 && allPixelsAre(grownColorExport, [0, 255, 0, 255]),
      `${colorKinds}; ${grownColorExport.width}x${grownColorExport.height}`,
    );

    // 7f. Change colour… edits the live colour layer; one picker session is one undo step.
    await runLayerMenuCommand("change-color");
    await layerPage.evaluate(() => {
      const colorInput = document.querySelector("#layer-color-input");
      for (const pickedColor of ["#000080", "#0000ff"]) {
        colorInput.value = pickedColor;
        colorInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      colorInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const recolouredExport = await exportAndDecode(layerPage, "colour-layer-blue.png");
    await layerPage.keyboard.press("Control+z");
    const restoredColorExport = await exportAndDecode(layerPage, "colour-layer-restored.png");
    check(
      "changing a colour layer's colour is live and undoes in one step",
      allPixelsAre(recolouredExport, [0, 0, 255, 255]) && allPixelsAre(restoredColorExport, [0, 255, 0, 255]),
    );

    // 7f2. Clicking the swatch in the panel also opens the picker.
    await layerPage.click(".layer-item .color-swatch");
    await layerPage.evaluate(() => {
      const colorInput = document.querySelector("#layer-color-input");
      colorInput.value = "#ff00ff";
      colorInput.dispatchEvent(new Event("input", { bubbles: true }));
      colorInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const swatchExport = await exportAndDecode(layerPage, "colour-layer-swatch.png");
    check("clicking a colour layer's swatch edits its colour", allPixelsAre(swatchExport, [255, 0, 255, 255]));
    await layerPage.keyboard.press("Control+z");

    // 7f3. A colour layer on top catches canvas clicks: clicking the canvas selects it, not the group below.
    await layerPage.click(".layer-item:nth-child(2) .layer-name");
    await layerPage.mouse.click(layerOriginX + 5, layerOriginY + 5);
    const clickedKind = await layerPage.$eval(".layer-item.active", (row) => row.dataset.layerKind);
    check("a canvas click on a colour layer selects it", clickedKind === "color", clickedKind);

    // 7g. A new blank layer is transparent and canvas-sized: the export does not change.
    await runLayerMenuCommand("new-blank");
    await layerPage.waitForFunction(() => document.querySelectorAll(".layer-item").length === 5);
    const blankLayerName = await layerPage.textContent(".layer-item.active .layer-name");
    const blankExport = await exportAndDecode(layerPage, "blank-layer.png");
    check("a new blank layer is transparent", blankLayerName === "Layer 1" && allPixelsAre(blankExport, [0, 255, 0, 255]), blankLayerName);
    await layerPage.close();

    // 8. Merge down keeps the pixels that hang past the canvas edge.
    const mergePage = await browser.newPage({ viewport: { width: 1000, height: 700 }, acceptDownloads: true });
    mergePage.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    mergePage.on("pageerror", (error) => consoleErrors.push(error.message));
    await mergePage.goto(`http://localhost:${previewPort}/`);
    await importFixture(mergePage, "base.png", 1);
    await importFixture(mergePage, "overlay.png", 2);
    const mergeViewport = await mergePage.locator("#viewport").boundingBox();
    const mergeOriginX = mergeViewport.x + Math.round((mergeViewport.width - 64) / 2);
    const mergeOriginY = mergeViewport.y + Math.round((mergeViewport.height - 48) / 2);
    const dragMergePage = async (documentX, documentY, deltaX) => {
      await mergePage.mouse.move(mergeOriginX + documentX, mergeOriginY + documentY);
      await mergePage.mouse.down();
      await mergePage.mouse.move(mergeOriginX + documentX + deltaX, mergeOriginY + documentY, { steps: 4 });
      await mergePage.mouse.up();
    };
    // Overlay moves to x 62..82, past the right edge (64).
    await dragMergePage(32, 24, 40);
    await mergePage.click('[data-action="layer-merge"]');
    await mergePage.waitForFunction(() => document.querySelectorAll(".layer-item").length === 1);
    const mergedName = await mergePage.textContent(".layer-item .layer-name");
    // Drag the merged layer 40 px left: the part that was off-canvas must come back intact.
    await dragMergePage(10, 10, -40);
    const mergedExport = await exportAndDecode(mergePage, "merged-down.png");
    const wideWidth = 104;
    const wideBase = new Uint8Array(wideWidth * 48 * 4);
    for (let rowIndex = 0; rowIndex < 48; rowIndex += 1) {
      wideBase.set(baseExpected.subarray(rowIndex * 64 * 4, (rowIndex + 1) * 64 * 4), rowIndex * wideWidth * 4);
    }
    const wideComposite = compositeOpaque(wideBase, wideWidth, overlayExpected, 20, 20, 62, 14);
    const mergedExpected = new Uint8Array(64 * 48 * 4);
    for (let rowIndex = 0; rowIndex < 48; rowIndex += 1) {
      const sourceStart = (rowIndex * wideWidth + 40) * 4;
      mergedExpected.set(wideComposite.subarray(sourceStart, sourceStart + 64 * 4), rowIndex * 64 * 4);
    }
    const mergedDifferences = describeDifferences(mergedExport.pixels, mergedExpected, 64);
    check(
      "merge down makes one layer and keeps pixels past the canvas edge",
      mergedName === "overlay" && mergedDifferences.length === 0,
      `${mergedName}; ${mergedDifferences.slice(0, 3).join("; ")}`,
    );
    await mergePage.keyboard.press("Control+z");
    await mergePage.keyboard.press("Control+z");
    const unmergedRowCount = await mergePage.locator(".layer-item").count();
    check("undo brings the merged layers back", unmergedRowCount === 2, `${unmergedRowCount} rows`);
    await mergePage.close();

    // 9. Shared colour popover: recent colours and palettes.
    const colourPage = await browser.newPage({ viewport: { width: 1000, height: 700 }, acceptDownloads: true });
    colourPage.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    colourPage.on("pageerror", (error) => consoleErrors.push(error.message));
    await colourPage.goto(`http://localhost:${previewPort}/`);
    await importFixture(colourPage, "base.png", 1);
    await colourPage.click('[data-tool="fill"]');
    const popoverIsOpen = () => colourPage.$eval("#color-popover", (popover) => !popover.hidden);
    const recentColours = () => colourPage.$$eval('#color-popover [data-role="recent"] [data-color]', (swatches) => swatches.map((swatch) => swatch.dataset.color));
    const paletteColours = () => colourPage.$$eval('#color-popover [data-role="palette-swatches"] [data-color]', (swatches) => swatches.map((swatch) => swatch.dataset.color));
    const pickPaletteSwatch = (hex) => colourPage.click(`#color-popover [data-role="palette-swatches"] [data-color="${hex}"]`);
    const runPaletteCommand = async (command) => {
      await colourPage.click('#color-popover [data-role="palette-menu-button"]');
      await colourPage.click(`#color-popover [data-palette-command="${command}"]`);
    };

    // 9a. The Paint Bucket swatch opens the popover; empty Recent shows white and black; default palette in order.
    await colourPage.click("#fill-color");
    const firstRecent = await recentColours();
    const defaultPalette = await paletteColours();
    check(
      "colour swatch opens the popover with white + black recent placeholders and the default palette",
      (await popoverIsOpen()) &&
        firstRecent.join(",") === "#FFFFFF,#000000" &&
        defaultPalette.join(",") === "#FF0000,#00FF00,#0000FF,#FFFF00,#00FFFF,#FF00FF,#FFA500,#800080,#FFFFFF,#000000",
      `${firstRecent.join(",")} | ${defaultPalette.join(",")}`,
    );

    // 9b. Picking a palette swatch sets the colour, closes the popover and records it as recent.
    await pickPaletteSwatch("#FFA500");
    const fillAfterPick = await colourPage.inputValue("#fill-color");
    const closedAfterPick = !(await popoverIsOpen());
    await colourPage.click("#fill-color");
    await colourPage.fill('#color-popover [data-role="hex"]', "00ff00");
    await colourPage.press('#color-popover [data-role="hex"]', "Enter");
    await colourPage.click("#fill-color");
    await pickPaletteSwatch("#FFA500");
    await colourPage.click("#fill-color");
    const recentAfterRepeat = await recentColours();
    check(
      "picks go to the front of Recent and a repeated colour moves instead of duplicating",
      fillAfterPick === "#ffa500" && closedAfterPick && recentAfterRepeat.join(",") === "#FFA500,#00FF00",
      `${fillAfterPick} closed=${closedAfterPick} recent=${recentAfterRepeat.join(",")}`,
    );
    await colourPage.keyboard.press("Escape");
    const layerCountAfterEscape = await colourPage.locator(".layer-item").count();
    check("Escape closes the popover without other effects", !(await popoverIsOpen()) && layerCountAfterEscape === 1);

    // 9c. The JPG background swatch shares the same Recent list and works inside the modal dialog.
    await colourPage.click('[data-action="export"]');
    await colourPage.check('#export-dialog input[name="export-format"][value="jpg"]');
    await colourPage.click('#export-dialog [data-role="jpeg-background"]');
    const popoverInDialog = await colourPage.$eval("#color-popover", (popover) => popover.closest("dialog")?.id ?? "");
    const recentInDialog = await recentColours();
    await pickPaletteSwatch("#0000FF");
    const backgroundAfterPick = await colourPage.inputValue('#export-dialog [data-role="jpeg-background"]');
    await colourPage.click('#export-dialog [data-role="jpeg-background"]');
    await colourPage.keyboard.press("Escape");
    const dialogStillOpen = await colourPage.$eval("#export-dialog", (dialog) => dialog.open);
    check(
      "JPG background uses the same popover and Recent list; Escape closes only the popover",
      popoverInDialog === "export-dialog" && recentInDialog.join(",") === "#FFA500,#00FF00" && backgroundAfterPick === "#0000ff" && dialogStillOpen,
      `${popoverInDialog} ${recentInDialog.join(",")} ${backgroundAfterPick} dialogOpen=${dialogStillOpen}`,
    );
    await colourPage.click('#export-dialog [data-role="cancel"]');

    // 9d. Palettes: new (starts with the current colour, then rename), add, remove, reorder.
    await colourPage.click("#fill-color");
    await runPaletteCommand("new");
    await colourPage.fill('#color-popover [data-role="palette-name"]', "Mine");
    await colourPage.press('#color-popover [data-role="palette-name"]', "Enter");
    const newPaletteName = await colourPage.$eval('#color-popover [data-role="palette-select"]', (select) => select.selectedOptions[0]?.textContent);
    const newPaletteColours = await paletteColours();
    await colourPage.fill('#color-popover [data-role="hex"]', "#123456");
    await colourPage.press('#color-popover [data-role="hex"]', "Enter");
    await colourPage.click("#fill-color");
    await colourPage.click('#color-popover [data-role="add-color"]');
    const afterAdd = await paletteColours();
    await colourPage.dragAndDrop('#color-popover [data-swatch-index="1"]', '#color-popover [data-swatch-index="0"]');
    const afterReorder = await paletteColours();
    await colourPage.click('#color-popover [data-swatch-index="0"]', { button: "right" });
    await colourPage.click('#color-popover [data-swatch-command="remove"]');
    const afterRemove = await paletteColours();
    await colourPage.click('#color-popover [data-swatch-index="0"]', { button: "right" });
    const removeDisabledAtOne = await colourPage.$eval('#color-popover [data-swatch-command="remove"]', (button) => button.disabled);
    await colourPage.keyboard.press("Escape");
    check(
      "new palette starts with the current colour; add, reorder and remove work; the last colour cannot be removed",
      newPaletteName === "Mine" &&
        newPaletteColours.join(",") === "#FFA500" &&
        afterAdd.join(",") === "#FFA500,#123456" &&
        afterReorder.join(",") === "#123456,#FFA500" &&
        afterRemove.join(",") === "#FFA500" &&
        removeDisabledAtOne,
      `${newPaletteName}: ${newPaletteColours} -> ${afterAdd} -> ${afterReorder} -> ${afterRemove}; removeDisabled=${removeDisabledAtOne}`,
    );

    // 9e. At most 10 palettes; the default palette cannot be deleted.
    for (let paletteCount = 2; paletteCount < 10; paletteCount += 1) {
      await runPaletteCommand("duplicate");
      await colourPage.press('#color-popover [data-role="palette-name"]', "Enter");
    }
    const paletteCount = await colourPage.$$eval('#color-popover [data-role="palette-select"] option', (options) => options.length);
    await colourPage.click('#color-popover [data-role="palette-menu-button"]');
    const newDisabledAtLimit = await colourPage.$eval('#color-popover [data-palette-command="new"]', (button) => button.disabled);
    await colourPage.keyboard.press("Escape");
    await colourPage.selectOption('#color-popover [data-role="palette-select"]', "default");
    await colourPage.click('#color-popover [data-role="palette-menu-button"]');
    const defaultDeleteDisabled = await colourPage.$eval('#color-popover [data-palette-command="delete"]', (button) => button.disabled);
    await colourPage.keyboard.press("Escape");
    await colourPage.keyboard.press("Escape");
    check("palettes stop at 10 and the default palette cannot be deleted", paletteCount === 10 && newDisabledAtLimit && defaultDeleteDisabled, `${paletteCount} palettes`);

    // 9f. A colour layer's swatch opens the same popover; a pick recolours the layer in one undo step and counts as recent.
    await colourPage.click("#layer-menu-button");
    await colourPage.click('#layer-menu [data-layer-command="new-color"]');
    await colourPage.click(".layer-item .color-swatch");
    const layerPopoverOpen = await popoverIsOpen();
    await pickPaletteSwatch("#FF00FF");
    const magentaLayerExport = await exportAndDecode(colourPage, "colour-popover-layer.png");
    const magentaEverywhere = magentaLayerExport.pixels.every((value, index) => value === [255, 0, 255, 255][index % 4]);
    await colourPage.keyboard.press("Control+z");
    const undoneLayerExport = await exportAndDecode(colourPage, "colour-popover-layer-undone.png");
    // New colour layers start with the Paint Bucket colour, #123456 since 9d.
    const undoneToStartColour = undoneLayerExport.pixels.every((value, index) => value === [0x12, 0x34, 0x56, 255][index % 4]);
    await colourPage.click("#fill-color");
    const recentAfterLayer = await recentColours();
    await colourPage.keyboard.press("Escape");
    check(
      "colour layer swatch opens the popover; a pick recolours it, undoes in one step and is recorded as recent",
      layerPopoverOpen && magentaEverywhere && undoneToStartColour && recentAfterLayer[0] === "#FF00FF",
      `open=${layerPopoverOpen} magenta=${magentaEverywhere} undone=${undoneToStartColour} recent=${recentAfterLayer.join(",")}`,
    );

    // 9g. Recent colours and palettes survive a restart.
    await colourPage.reload();
    await colourPage.click('[data-tool="fill"]');
    await colourPage.click("#fill-color");
    const recentAfterReload = await recentColours();
    const paletteCountAfterReload = await colourPage.$$eval('#color-popover [data-role="palette-select"] option', (options) => options.length);
    check(
      "recent colours and palettes are saved",
      recentAfterReload.join(",") === recentAfterLayer.join(",") && paletteCountAfterReload === 10,
      `${recentAfterReload.join(",")} ${paletteCountAfterReload}`,
    );
    await colourPage.close();

    // 10. Text tool (T): click types a line, drag makes a wrapping box, one undo step per edit,
    //     clicking text edits it, and painting on it asks to convert it to pixels first.
    const textPage = await browser.newPage({ viewport: { width: 1000, height: 700 }, acceptDownloads: true });
    textPage.on("console", (message) => message.type() === "error" && consoleErrors.push(message.text()));
    textPage.on("pageerror", (error) => consoleErrors.push(error.message));
    const confirmMessages = [];
    textPage.on("dialog", (dialog) => {
      confirmMessages.push(dialog.message());
      void dialog.accept();
    });
    await textPage.goto(`http://localhost:${previewPort}/`);
    await importFixture(textPage, "base.png", 1);
    await textPage.click('[data-tool="move"]');
    // The canvas keeps its place in the viewport when the options bar changes height.
    const moveToolViewport = await textPage.locator("#viewport").boundingBox();
    const textOriginX = moveToolViewport.x + Math.round((moveToolViewport.width - 64) / 2);
    const moveToolOriginY = moveToolViewport.y + Math.round((moveToolViewport.height - 48) / 2);
    await textPage.keyboard.press("t");
    const textToolSelected = await textPage.$eval('[data-tool="text"]', (button) => button.classList.contains("selected"));
    const fontOptionCount = await textPage.$$eval("#text-font option", (options) => options.length);
    const fontValue = await textPage.$eval("#text-font", (select) => select.value);
    check("T selects the Text tool; the font list is filled", textToolSelected && fontOptionCount >= 1 && fontValue === "Arial", `${fontOptionCount} fonts, ${fontValue}`);
    await textPage.fill("#text-size", "12");
    await textPage.dispatchEvent("#text-size", "change");
    await textPage.fill("#fill-color", "#ff0000");
    const textOriginY = moveToolOriginY + (await textPage.locator("#viewport").boundingBox()).y - moveToolViewport.y;
    const baseOnlyExport = await exportAndDecode(textPage, "text-base.png");
    /** @returns The bounding box of pixels that differ from the base image, or null. */
    const findChangedBounds = (pixels) => {
      let bounds = null;
      for (let pixelIndex = 0; pixelIndex < 64 * 48; pixelIndex += 1) {
        const differs = [0, 1, 2, 3].some((channel) => pixels[pixelIndex * 4 + channel] !== baseOnlyExport.pixels[pixelIndex * 4 + channel]);
        if (differs) {
          const x = pixelIndex % 64;
          const y = Math.floor(pixelIndex / 64);
          bounds = bounds
            ? { left: Math.min(bounds.left, x), top: Math.min(bounds.top, y), right: Math.max(bounds.right, x), bottom: Math.max(bounds.bottom, y) }
            : { left: x, top: y, right: x, bottom: y };
        }
      }
      return bounds;
    };
    await textPage.mouse.click(textOriginX + 4, textOriginY + 4);
    await textPage.keyboard.type("Hi");
    await textPage.keyboard.press("Escape");
    const textLayerNames = await textPage.$$eval(".layer-item .layer-name", (names) => names.map((name) => name.textContent));
    const textIconShown = await textPage.$eval(".layer-item:first-child .layer-kind-icon", (icon) => icon.classList.contains("text-icon"));
    const pointTextBounds = findChangedBounds((await exportAndDecode(textPage, "text-point.png")).pixels);
    check(
      "a click and typing makes a text layer named after its text, drawn from the click",
      textLayerNames.length === 2 && textLayerNames[0] === "Hi" && textIconShown && pointTextBounds && pointTextBounds.left >= 4 && pointTextBounds.left <= 7 && pointTextBounds.top >= 4 && pointTextBounds.right < 25 && pointTextBounds.bottom < 20,
      `${textLayerNames.join(",")} icon=${textIconShown} bounds=${JSON.stringify(pointTextBounds)}`,
    );
    await textPage.keyboard.press("Control+z");
    const layersAfterUndo = await textPage.$$eval(".layer-item", (items) => items.length);
    await textPage.keyboard.press("Control+y");
    const layersAfterRedo = await textPage.$$eval(".layer-item", (items) => items.length);
    check("typing a whole text is one undo step", layersAfterUndo === 1 && layersAfterRedo === 2, `${layersAfterUndo} then ${layersAfterRedo}`);

    // 10b. Clicking the text edits it; the name follows the text; undo restores the old text.
    await textPage.mouse.click(textOriginX + 8, textOriginY + 9);
    await textPage.keyboard.press("End");
    await textPage.keyboard.type("!!");
    await textPage.keyboard.press("Control+Enter");
    const editedName = await textPage.$eval(".layer-item:first-child .layer-name", (name) => name.textContent);
    const editedBounds = findChangedBounds((await exportAndDecode(textPage, "text-edited.png")).pixels);
    await textPage.keyboard.press("Control+z");
    const restoredName = await textPage.$eval(".layer-item:first-child .layer-name", (name) => name.textContent);
    const layerCountAfterEditUndo = await textPage.$$eval(".layer-item", (items) => items.length);
    check(
      "clicking text edits it in place; undo restores the old text",
      editedName === "Hi!!" && editedBounds.left === pointTextBounds.left && editedBounds.right > pointTextBounds.right && restoredName === "Hi" && layerCountAfterEditUndo === 2,
      `${editedName} ${JSON.stringify(editedBounds)} -> ${restoredName}`,
    );

    // 10c. A dragged box wraps its text onto several lines.
    await textPage.mouse.move(textOriginX + 2, textOriginY + 22);
    await textPage.mouse.down();
    await textPage.mouse.move(textOriginX + 20, textOriginY + 30, { steps: 3 });
    await textPage.mouse.move(textOriginX + 34, textOriginY + 40, { steps: 3 });
    await textPage.mouse.up();
    await textPage.keyboard.type("ab cd ef");
    await textPage.keyboard.press("Escape");
    await textPage.click('.layer-item:nth-child(2) .visibility-toggle');
    const boxBounds = findChangedBounds((await exportAndDecode(textPage, "text-box.png")).pixels);
    await textPage.click('.layer-item:nth-child(2) .visibility-toggle');
    check(
      "a dragged box wraps text to its width",
      boxBounds && boxBounds.left >= 2 && boxBounds.right <= 36 && boxBounds.bottom - boxBounds.top > 20,
      JSON.stringify(boxBounds),
    );

    // 10d. Painting on a text layer asks first, then turns it into pixels.
    await textPage.click(".layer-item:first-child .layer-name");
    await textPage.keyboard.press("b");
    await textPage.mouse.click(textOriginX + 10, textOriginY + 30);
    await textPage.waitForTimeout(300);
    const convertedIcon = await textPage.$eval(".layer-item:first-child .layer-kind-icon", (icon) => icon.className);
    check(
      "painting on text asks to convert it to pixels first",
      confirmMessages.length === 1 && /convert it to pixels/i.test(confirmMessages[0]) && convertedIcon.includes("image-icon"),
      `${confirmMessages.join(" | ")} ${convertedIcon}`,
    );
    await textPage.close();

    check("no console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
  } finally {
    await browser.close();
    await previewServer.close();
  }
  const failedCount = results.filter((result) => !result.passed).length;
  console.log(`\n${results.length - failedCount}/${results.length} checks passed`);
  process.exit(failedCount === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
