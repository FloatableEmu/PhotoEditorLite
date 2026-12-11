/**
 * Minimal PNG encoder for 8-bit straight-alpha RGBA.
 *
 * We encode ourselves instead of using canvas.toBlob() because a 2D canvas
 * stores premultiplied pixels internally, which silently rounds the colour of
 * semi-transparent pixels. Writing the bytes directly guarantees that what we
 * rendered is exactly what lands in the file.
 *
 * Compression uses the platform's CompressionStream("deflate"), which emits
 * the zlib format PNG requires, and streams rows so no second full-size
 * filtered copy of the image is held in memory.
 */

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BYTES_PER_PIXEL = 4;
/** Rows filtered per chunk handed to the compressor. */
const ROWS_PER_COMPRESSION_CHUNK = 64;

/** PNG row filter types (PNG spec section 9.2). */
const enum RowFilter {
  None = 0,
  Sub = 1,
  Up = 2,
  Average = 3,
  Paeth = 4,
}

const CRC_TABLE = buildCrcTable();

/**
 * Encodes RGBA pixels as a PNG file.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param rgbaPixels - Straight-alpha RGBA, rows top to bottom, width * height * 4 bytes.
 * @returns The complete PNG file.
 */
export async function encodePngRgba8(width: number, height: number, rgbaPixels: Uint8Array): Promise<Uint8Array> {
  if (width <= 0 || height <= 0 || rgbaPixels.length !== width * height * BYTES_PER_PIXEL) {
    throw new Error(`PNG encoder received ${rgbaPixels.length} bytes for a ${width}x${height} image.`);
  }
  const compressedData = await compressFilteredRows(width, height, rgbaPixels);
  const headerChunk = buildChunk("IHDR", buildHeaderData(width, height));
  const dataChunk = buildChunk("IDAT", compressedData);
  const endChunk = buildChunk("IEND", new Uint8Array(0));
  return concatenateBytes([PNG_SIGNATURE, headerChunk, dataChunk, endChunk]);
}

/**
 * Builds the 13-byte IHDR payload: 8-bit depth, colour type 6 (RGBA),
 * deflate compression, adaptive filtering, no interlace.
 */
function buildHeaderData(width: number, height: number): Uint8Array {
  const headerData = new Uint8Array(13);
  const view = new DataView(headerData.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  headerData[8] = 8; // bit depth
  headerData[9] = 6; // colour type: truecolour with alpha
  headerData[10] = 0; // compression: deflate
  headerData[11] = 0; // filter method: adaptive
  headerData[12] = 0; // interlace: none
  return headerData;
}

/**
 * Filters each row and streams it through zlib deflate.
 * @returns The zlib stream for the IDAT chunk.
 */
async function compressFilteredRows(width: number, height: number, rgbaPixels: Uint8Array): Promise<Uint8Array> {
  const compressor = new CompressionStream("deflate");
  const writer = compressor.writable.getWriter();
  const compressedChunksPromise = collectStream(compressor.readable);

  const rowByteLength = width * BYTES_PER_PIXEL;
  const filteredRowLength = rowByteLength + 1;
  for (let chunkStartRow = 0; chunkStartRow < height; chunkStartRow += ROWS_PER_COMPRESSION_CHUNK) {
    const chunkRowCount = Math.min(ROWS_PER_COMPRESSION_CHUNK, height - chunkStartRow);
    const chunkBytes = new Uint8Array(chunkRowCount * filteredRowLength);
    for (let rowOffset = 0; rowOffset < chunkRowCount; rowOffset += 1) {
      const rowIndex = chunkStartRow + rowOffset;
      const currentRow = rgbaPixels.subarray(rowIndex * rowByteLength, (rowIndex + 1) * rowByteLength);
      const previousRow = rowIndex > 0 ? rgbaPixels.subarray((rowIndex - 1) * rowByteLength, rowIndex * rowByteLength) : null;
      writeBestFilteredRow(currentRow, previousRow, chunkBytes.subarray(rowOffset * filteredRowLength, (rowOffset + 1) * filteredRowLength));
    }
    await writer.write(chunkBytes);
  }
  await writer.close();
  return concatenateBytes(await compressedChunksPromise);
}

/**
 * Tries each PNG filter on a row and keeps the one with the smallest sum of
 * absolute signed bytes (the heuristic recommended by the PNG spec).
 * @param currentRow - Unfiltered row bytes.
 * @param previousRow - Unfiltered bytes of the row above, or null for the first row.
 * @param destination - Receives the filter type byte followed by the filtered row.
 */
function writeBestFilteredRow(currentRow: Uint8Array, previousRow: Uint8Array | null, destination: Uint8Array): void {
  const candidateRow = new Uint8Array(currentRow.length);
  let bestScore = Number.POSITIVE_INFINITY;
  for (const filterType of [RowFilter.None, RowFilter.Sub, RowFilter.Up, RowFilter.Average, RowFilter.Paeth]) {
    const score = applyRowFilter(filterType, currentRow, previousRow, candidateRow);
    if (score < bestScore) {
      bestScore = score;
      destination[0] = filterType;
      destination.set(candidateRow, 1);
    }
  }
}

/**
 * Applies one PNG filter to a row.
 * @returns Sum of absolute signed filtered bytes (lower compresses better).
 */
function applyRowFilter(
  filterType: RowFilter,
  currentRow: Uint8Array,
  previousRow: Uint8Array | null,
  output: Uint8Array,
): number {
  let score = 0;
  for (let byteIndex = 0; byteIndex < currentRow.length; byteIndex += 1) {
    const left = byteIndex >= BYTES_PER_PIXEL ? currentRow[byteIndex - BYTES_PER_PIXEL]! : 0;
    const above = previousRow ? previousRow[byteIndex]! : 0;
    const aboveLeft = previousRow && byteIndex >= BYTES_PER_PIXEL ? previousRow[byteIndex - BYTES_PER_PIXEL]! : 0;
    let predictor: number;
    switch (filterType) {
      case RowFilter.None:
        predictor = 0;
        break;
      case RowFilter.Sub:
        predictor = left;
        break;
      case RowFilter.Up:
        predictor = above;
        break;
      case RowFilter.Average:
        predictor = (left + above) >> 1;
        break;
      case RowFilter.Paeth:
        predictor = paethPredictor(left, above, aboveLeft);
        break;
    }
    const filteredByte = (currentRow[byteIndex]! - predictor) & 0xff;
    output[byteIndex] = filteredByte;
    score += filteredByte < 128 ? filteredByte : 256 - filteredByte;
  }
  return score;
}

/**
 * Paeth predictor (PNG spec section 9.4).
 */
export function paethPredictor(left: number, above: number, aboveLeft: number): number {
  const estimate = left + above - aboveLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceAbove = Math.abs(estimate - above);
  const distanceAboveLeft = Math.abs(estimate - aboveLeft);
  if (distanceLeft <= distanceAbove && distanceLeft <= distanceAboveLeft) {
    return left;
  }
  return distanceAbove <= distanceAboveLeft ? above : aboveLeft;
}

/**
 * Wraps a payload as a PNG chunk: length, type, data, CRC32(type + data).
 */
function buildChunk(chunkType: string, chunkData: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + chunkData.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, chunkData.length);
  for (let index = 0; index < 4; index += 1) {
    chunk[4 + index] = chunkType.charCodeAt(index);
  }
  chunk.set(chunkData, 8);
  view.setUint32(8 + chunkData.length, computeCrc32(chunk.subarray(4, 8 + chunkData.length)));
  return chunk;
}

/** Precomputes the CRC32 lookup table (polynomial 0xEDB88320). */
function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let tableIndex = 0; tableIndex < 256; tableIndex += 1) {
    let crcValue = tableIndex;
    for (let bit = 0; bit < 8; bit += 1) {
      crcValue = crcValue & 1 ? 0xedb88320 ^ (crcValue >>> 1) : crcValue >>> 1;
    }
    table[tableIndex] = crcValue >>> 0;
  }
  return table;
}

/**
 * Standard CRC32 as used by PNG.
 * @param bytes - Bytes to checksum.
 * @returns Unsigned 32-bit CRC.
 */
export function computeCrc32(bytes: Uint8Array): number {
  let crcValue = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crcValue = CRC_TABLE[(crcValue ^ bytes[index]!) & 0xff]! ^ (crcValue >>> 8);
  }
  return (crcValue ^ 0xffffffff) >>> 0;
}

/** Reads a byte stream to completion. */
async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return chunks;
    }
    chunks.push(value);
  }
}

/** Joins byte arrays into one. */
function concatenateBytes(parts: readonly Uint8Array[]): Uint8Array {
  const totalLength = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const part of parts) {
    joined.set(part, writeOffset);
    writeOffset += part.length;
  }
  return joined;
}
