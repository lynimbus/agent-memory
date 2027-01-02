/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1-20, EC levels L & M)
 * and high-contrast UTF-8 half-block terminal renderer.
 */

// GF(256) with primitive polynomial 0x11D (x^8 + x^4 + x^3 + x^2 + 1)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// ISO/IEC 18004 Table 9: [ecCodewordsPerBlock, g1Blocks, g1DataCW, g2Blocks, g2DataCW]
// Index = version (1..20)
export const EC_SPECS = Object.freeze({
  L: Object.freeze([
    null,
    [7, 1, 19, 0, 0], // v1
    [10, 1, 34, 0, 0], // v2
    [15, 1, 55, 0, 0], // v3
    [20, 1, 80, 0, 0], // v4
    [26, 1, 108, 0, 0], // v5
    [18, 2, 68, 0, 0], // v6
    [20, 2, 78, 0, 0], // v7
    [24, 2, 97, 0, 0], // v8
    [30, 2, 116, 0, 0], // v9
    [18, 2, 68, 2, 69], // v10
    [20, 4, 81, 0, 0], // v11
    [24, 2, 92, 2, 93], // v12
    [26, 4, 107, 0, 0], // v13
    [30, 3, 115, 1, 116], // v14
    [22, 5, 87, 1, 88], // v15
    [24, 5, 98, 1, 99], // v16
    [28, 1, 107, 5, 108], // v17
    [30, 5, 120, 1, 121], // v18
    [28, 3, 113, 4, 114], // v19
    [28, 3, 107, 5, 108], // v20
  ]),
  M: Object.freeze([
    null,
    [10, 1, 16, 0, 0], // v1
    [16, 1, 28, 0, 0], // v2
    [26, 1, 44, 0, 0], // v3
    [18, 2, 32, 0, 0], // v4
    [24, 2, 43, 0, 0], // v5
    [16, 4, 27, 0, 0], // v6
    [18, 4, 31, 0, 0], // v7
    [22, 2, 38, 2, 39], // v8
    [22, 3, 36, 2, 37], // v9
    [26, 4, 43, 1, 44], // v10
    [30, 1, 50, 4, 51], // v11
    [22, 6, 36, 2, 37], // v12
    [22, 8, 37, 1, 38], // v13
    [24, 4, 40, 5, 41], // v14
    [24, 5, 41, 5, 42], // v15
    [28, 7, 45, 3, 46], // v16
    [28, 10, 46, 1, 47], // v17
    [26, 9, 43, 4, 44], // v18
    [26, 3, 44, 11, 45], // v19
    [26, 3, 41, 13, 42], // v20
  ]),
});

// ISO/IEC 18004 Table E.1: alignment pattern center coordinates for versions 1..20
const ALIGNMENT_CENTERS = Object.freeze([
  null,
  [], // v1
  [6, 18], // v2
  [6, 22], // v3
  [6, 26], // v4
  [6, 30], // v5
  [6, 34], // v6
  [6, 22, 38], // v7
  [6, 24, 42], // v8
  [6, 26, 46], // v9
  [6, 28, 50], // v10
  [6, 30, 54], // v11
  [6, 32, 58], // v12
  [6, 34, 62], // v13
  [6, 26, 46, 66], // v14
  [6, 26, 48, 70], // v15
  [6, 26, 50, 74], // v16
  [6, 30, 54, 78], // v17
  [6, 30, 56, 82], // v18
  [6, 30, 58, 86], // v19
  [6, 34, 62, 90], // v20
]);

const EC_FORMAT_BITS = Object.freeze({ L: 0b01, M: 0b00 });

export function computeFormatBits(ecLevel, mask) {
  const data = ((EC_FORMAT_BITS[ecLevel] & 0b11) << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if (rem & (1 << i)) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export function computeVersionBits(version) {
  if (version < 7) return 0;
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if (rem & (1 << i)) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function selectVersion(byteLen, ecLevel) {
  const table = EC_SPECS[ecLevel];
  if (!table) {
    throw new Error(`Unsupported QR error correction level "${ecLevel}" (expected "L" or "M")`);
  }
  for (let v = 1; v < table.length; v += 1) {
    const [, g1B, g1D, g2B, g2D] = table[v];
    const totalDataBytes = g1B * g1D + g2B * g2D;
    const countBits = v <= 9 ? 8 : 16;
    const overheadBits = 4 + countBits;
    const requiredBytes = Math.ceil((overheadBits + byteLen * 8) / 8);
    if (requiredBytes <= totalDataBytes) {
      return v;
    }
  }
  throw new Error(`Payload too large for QR versions 1-20 at EC level ${ecLevel} (${byteLen} bytes)`);
}

function encodeDataCodewords(bytes, version, ecLevel) {
  const [, g1B, g1D, g2B, g2D] = EC_SPECS[ecLevel][version];
  const totalDataBytes = g1B * g1D + g2B * g2D;
  const totalBits = totalDataBytes * 8;
  const bits = [];

  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < termLen; i += 1) bits.push(0);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  // Convert to bytes and fill with alternating 0xEC, 0x11
  const out = new Uint8Array(totalDataBytes);
  const usedBytes = bits.length / 8;
  for (let i = 0; i < usedBytes; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i * 8 + j];
    }
    out[i] = b;
  }
  for (let i = usedBytes; i < totalDataBytes; i += 1) {
    out[i] = (i - usedBytes) % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function interleaveBlocks(dataCodewords, version, ecLevel) {
  const [ecLen, g1B, g1D, g2B, g2D] = EC_SPECS[ecLevel][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1B; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g1D);
    offset += g1D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecLen));
  }
  for (let i = 0; i < g2B; i += 1) {
    const blk = dataCodewords.subarray(offset, offset + g2D);
    offset += g2D;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeEc(blk, ecLen));
  }

  const maxDataLen = Math.max(g1D, g2D);
  const result = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const blk of ecBlocks) {
      result.push(blk[i]);
    }
  }
  return new Uint8Array(result);
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  return { size, modules, isFunc };
}

function setFunc(grid, r, c, dark) {
  if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
  grid.modules[r][c] = dark ? 1 : 0;
  grid.isFunc[r][c] = 1;
}

function drawFinder(grid, top, left) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) continue;
      const inBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const isDark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (inBorder || inCore);
      setFunc(grid, r, c, isDark);
    }
  }
}

function drawAlignment(grid, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunc(grid, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function drawFunctionPatterns(grid, version) {
  const { size } = grid;
  drawFinder(grid, 0, 0);
  drawFinder(grid, 0, size - 7);
  drawFinder(grid, size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (const r of centers) {
    for (const c of centers) {
      const overlapsTopLeft = r <= 8 && c <= 8;
      const overlapsTopRight = r <= 8 && c >= size - 9;
      const overlapsBottomLeft = r >= size - 9 && c <= 8;
      if (overlapsTopLeft || overlapsTopRight || overlapsBottomLeft) continue;
      drawAlignment(grid, r, c);
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(grid, 6, i, i % 2 === 0);
    setFunc(grid, i, 6, i % 2 === 0);
  }

  // Dark module
  setFunc(grid, 4 * version + 9, 8, true);

  // Reserve format info modules (actual bits written after masking)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(grid, 8, i, false);
      setFunc(grid, i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(grid, 8, i, false);
  }
  for (let i = size - 7; i < size; i += 1) {
    setFunc(grid, i, 8, false);
  }

  // Version info (version >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(grid, a, b, dark);
      setFunc(grid, b, a, dark);
    }
  }
}

function placeCodewords(grid, codewords) {
  const { size, modules, isFunc } = grid;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatInfo(modules, size, ecLevel, mask) {
  const bits = computeFormatBits(ecLevel, mask);
  const bitAt = (i) => (bits >>> i) & 1;

  // Copy 1 (around top-left finder): MSB (14) at (8,0) .. LSB (0) at (0,8)
  const copy1Coords = [
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
    [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  ];
  for (let i = 0; i < 15; i += 1) {
    const [r, c] = copy1Coords[i];
    modules[r][c] = bitAt(i);
  }

  // Copy 2 (bottom-left & top-right): MSB (14) at (size-1, 8) .. LSB (0) at (8, size-1)
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 1 - i] = bitAt(i);
  }
  for (let i = 8; i < 15; i += 1) {
    modules[size - 15 + i][8] = bitAt(i);
  }
}

function applyMaskAndFormat(grid, ecLevel, mask) {
  const { size, modules, isFunc } = grid;
  const out = Array.from({ length: size }, (_, r) => {
    const row = new Uint8Array(size);
    for (let c = 0; c < size; c += 1) {
      row[c] = isFunc[r][c] ? modules[r][c] : modules[r][c] ^ (maskCondition(mask, r, c) ? 1 : 0);
    }
    return row;
  });
  writeFormatInfo(out, size, ecLevel, mask);
  return out;
}

function computePenalty(modules) {
  const size = modules.length;
  let penalty = 0;

  // N1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // N2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // N3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPat = (arr, start) => {
    const p1 =
      arr[start] === 1 && arr[start + 1] === 0 && arr[start + 2] === 1 &&
      arr[start + 3] === 1 && arr[start + 4] === 1 && arr[start + 5] === 0 &&
      arr[start + 6] === 1 && arr[start + 7] === 0 && arr[start + 8] === 0 &&
      arr[start + 9] === 0 && arr[start + 10] === 0;
    const p2 =
      arr[start] === 0 && arr[start + 1] === 0 && arr[start + 2] === 0 &&
      arr[start + 3] === 0 && arr[start + 4] === 1 && arr[start + 5] === 0 &&
      arr[start + 6] === 1 && arr[start + 7] === 1 && arr[start + 8] === 1 &&
      arr[start + 9] === 0 && arr[start + 10] === 1;
    return p1 || p2;
  };
  const colBuf = new Uint8Array(size);
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c <= size - 11; c += 1) {
      if (isPat(modules[r], c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) colBuf[r] = modules[r][c];
    for (let r = 0; r <= size - 11; r += 1) {
      if (isPat(colBuf, r)) penalty += 40;
    }
  }

  // N4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      darkCount += modules[r][c];
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/**
 * Encode a UTF-8 string into a standard ISO/IEC 18004 QR Code matrix.
 * Returns { version, size, ecLevel, mask, modules } where modules[r][c] is 1 (dark) or 0 (light).
 */
export function encodeQr(text, { ecLevel = "L" } = {}) {
  const level = String(ecLevel || "L").toUpperCase();
  const bytes = Buffer.from(String(text ?? ""), "utf8");
  const version = selectVersion(bytes.length, level);
  const size = version * 4 + 17;

  const dataCW = encodeDataCodewords(bytes, version, level);
  const fullCW = interleaveBlocks(dataCW, version, level);

  const grid = createMatrix(size);
  drawFunctionPatterns(grid, version);
  placeCodewords(grid, fullCW);

  let bestMask = 0;
  let bestModules = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMaskAndFormat(grid, level, mask);
    const p = computePenalty(candidate);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version,
    size,
    ecLevel: level,
    mask: bestMask,
    modules: bestModules,
  };
}

/**
 * Render a QR code matrix into compact UTF-8 half-block terminal art.
 *
 * When `ansi` is true (default), locks explicit black-on-white ANSI colors (`\x1b[30;47m` ... `\x1b[0m`)
 * so the QR code has guaranteed high-contrast dark modules on a white background in both dark and
 * light terminal themes.
 * When `ansi` is false, renders inverted plain Unicode blocks so dark-theme terminals still show a
 * bright background with dark modules.
 */
export function renderQrTerminal(qrOrText, { quietZone = 2, ansi = true, ecLevel = "L" } = {}) {
  const qr = typeof qrOrText === "string" ? encodeQr(qrOrText, { ecLevel }) : qrOrText;
  const { size, modules } = qr;
  const border = Math.max(2, Number(quietZone) || 2);
  const total = size + border * 2;

  const isDark = (r, c) => {
    const mr = r - border;
    const mc = c - border;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return modules[mr][mc] === 1;
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = ansi ? "\x1b[30;47m" : "";
    for (let c = 0; c < total; c += 1) {
      const topDark = isDark(r, c);
      const botDark = r + 1 < total ? isDark(r + 1, c) : false;
      if (ansi) {
        // Black fg (dark module) on white bg (light module)
        if (topDark && botDark) line += "█";
        else if (topDark && !botDark) line += "▀";
        else if (!topDark && botDark) line += "▄";
        else line += " ";
      } else {
        // Plain inverted mapping for dark terminals: light module = bright block, dark module = space
        if (!topDark && !botDark) line += "█";
        else if (!topDark && botDark) line += "▀";
        else if (topDark && !botDark) line += "▄";
        else line += " ";
      }
    }
    if (ansi) line += "\x1b[0m";
    lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}
