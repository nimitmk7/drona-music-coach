/**
 * Classical Computer Vision Optical Music Recognition (OMR) Engine
 * Operates directly on RGBA ImageData (from <canvas> or raw pixel buffers).
 */

import { staffStepToMidi, midiToNoteName, KEY_SIGNATURES } from './musicTheory.js';

/**
 * Convert RGBA pixel buffer to grayscale Float32/Uint8 array.
 */
export function toGrayscale(data, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    // Rec. 601 luma
    gray[i] = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
  }
  return gray;
}

/**
 * Adaptive local binarization using Bradley-Roth integral image.
 * Returns Uint8Array where 1 = ink (dark), 0 = paper (light).
 */
export function adaptiveThreshold(gray, width, height, thresholdRatio = 0.14) {
  const w1 = width + 1;
  const integral = new Float64Array(w1 * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const rowOff = y * width;
    const intRow = (y + 1) * w1;
    const prevRow = y * w1;
    for (let x = 0; x < width; x++) {
      rowSum += gray[rowOff + x];
      integral[intRow + x + 1] = integral[prevRow + x + 1] + rowSum;
    }
  }

  const win = Math.max(15, Math.min(61, Math.round(Math.min(width, height) / 18) | 1));
  const half = win >> 1;
  const binary = new Uint8Array(width * height);

  // Also compute global darkness floor so clean synthetic/scanned pages binarize sharply
  let minVal = 255;
  let maxVal = 0;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] < minVal) minVal = gray[i];
    if (gray[i] > maxVal) maxVal = gray[i];
  }
  const hardWhiteCutoff = Math.min(235, maxVal - Math.max(18, (maxVal - minVal) * 0.12));

  for (let y = 0; y < height; y++) {
    const y1 = Math.max(0, y - half);
    const y2 = Math.min(height - 1, y + half);
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const val = gray[rowOff + x];
      if (val >= hardWhiteCutoff) {
        binary[rowOff + x] = 0;
        continue;
      }
      const x1 = Math.max(0, x - half);
      const x2 = Math.min(width - 1, x + half);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[(y2 + 1) * w1 + (x2 + 1)] -
        integral[y1 * w1 + (x2 + 1)] -
        integral[(y2 + 1) * w1 + x1] +
        integral[y1 * w1 + x1];
      const localMean = sum / area;
      binary[rowOff + x] = val < localMean * (1 - thresholdRatio) || val < minVal + (maxVal - minVal) * 0.32 ? 1 : 0;
    }
  }
  return binary;
}

/**
 * Detect 5-line musical staves using horizontal long-run projection profiles.
 */
export function detectStaves(binary, width, height) {
  const minRunLen = Math.max(18, Math.floor(width * 0.08));
  const rowLongPixels = new Int32Array(height);
  const rowMinX = new Int32Array(height).fill(width);
  const rowMaxX = new Int32Array(height).fill(0);

  for (let y = 0; y < height; y++) {
    const off = y * width;
    let runStart = -1;
    let gap = 0;
    const maxGap = Math.max(3, Math.floor(width * 0.008));
    for (let x = 0; x < width; x++) {
      if (binary[off + x]) {
        if (runStart < 0) runStart = x;
        gap = 0;
      } else if (runStart >= 0) {
        gap++;
        if (gap > maxGap) {
          const runEnd = x - gap;
          const runLen = runEnd - runStart + 1;
          if (runLen >= minRunLen) {
            rowLongPixels[y] += runLen;
            if (runStart < rowMinX[y]) rowMinX[y] = runStart;
            if (runEnd > rowMaxX[y]) rowMaxX[y] = runEnd;
          }
          runStart = -1;
          gap = 0;
        }
      }
    }
    if (runStart >= 0) {
      const runEnd = width - 1 - gap;
      const runLen = runEnd - runStart + 1;
      if (runLen >= minRunLen) {
        rowLongPixels[y] += runLen;
        if (runStart < rowMinX[y]) rowMinX[y] = runStart;
        if (runEnd > rowMaxX[y]) rowMaxX[y] = runEnd;
      }
    }
  }

  let maxProj = 0;
  for (let y = 0; y < height; y++) {
    if (rowLongPixels[y] > maxProj) maxProj = rowLongPixels[y];
  }
  if (maxProj < width * 0.14) return [];

  const lineThresh = Math.max(width * 0.16, maxProj * 0.36);
  const rawLines = [];
  let inBand = false;
  let bandStart = 0;
  let bandMinX = width;
  let bandMaxX = 0;

  for (let y = 0; y <= height; y++) {
    const active = y < height && rowLongPixels[y] >= lineThresh;
    if (active && !inBand) {
      inBand = true;
      bandStart = y;
      bandMinX = rowMinX[y];
      bandMaxX = rowMaxX[y];
    } else if (active && inBand) {
      if (rowMinX[y] < bandMinX) bandMinX = rowMinX[y];
      if (rowMaxX[y] > bandMaxX) bandMaxX = rowMaxX[y];
    } else if (!active && inBand) {
      inBand = false;
      const bandEnd = y - 1;
      const thickness = bandEnd - bandStart + 1;
      if (thickness <= Math.max(8, height * 0.02)) {
        rawLines.push({
          y: (bandStart + bandEnd) / 2,
          yTop: bandStart,
          yBottom: bandEnd,
          thickness,
          xStart: bandMinX,
          xEnd: bandMaxX,
        });
      }
    }
  }

  // Group raw lines into 5-line staves with consistent spacing
  const staves = [];
  let i = 0;
  while (i + 4 < rawLines.length) {
    const group = rawLines.slice(i, i + 5);
    const spacings = [];
    for (let k = 0; k < 4; k++) spacings.push(group[k + 1].y - group[k].y);
    const avgSpace = spacings.reduce((a, b) => a + b, 0) / 4;
    const consistent =
      avgSpace >= 5 &&
      avgSpace <= height * 0.14 &&
      spacings.every((sp) => Math.abs(sp - avgSpace) <= Math.max(2.2, avgSpace * 0.26));

    if (consistent) {
      const avgThick = group.reduce((a, l) => a + l.thickness, 0) / 5;
      const xStart = Math.min(...group.map((l) => l.xStart));
      const xEnd = Math.max(...group.map((l) => l.xEnd));
      staves.push({
        lines: group,
        topLineY: group[0].y,
        bottomLineY: group[4].y,
        staffSpace: avgSpace,
        lineThickness: Math.max(1, avgThick),
        xStart,
        xEnd,
      });
      i += 5;
    } else {
      i += 1;
    }
  }

  // Secondary 3-strip perspective-aware pass: detects staves even when phone perspective tilts each staff differently
  if (height >= 260 && width >= 260) {
    const findStripStaves = (x0, x1) => {
      const sw = Math.max(1, x1 - x0);
      const proj = new Int32Array(height);
      for (let y = 0; y < height; y++) {
        const off = y * width;
        let c = 0;
        for (let x = x0; x < x1; x++) if (binary[off + x]) c++;
        proj[y] = c;
      }
      const thresh = Math.floor(sw * 0.42);
      const lines = [];
      let inB = false;
      let bS = 0;
      for (let y = 0; y <= height; y++) {
        const act = y < height && proj[y] >= thresh;
        if (act && !inB) { inB = true; bS = y; }
        else if (!act && inB) {
          inB = false;
          const thick = y - bS;
          if (thick <= Math.max(8, height * 0.02)) {
            lines.push({ y: (bS + y - 1) / 2, thickness: thick });
          }
        }
      }
      const out = [];
      let idx = 0;
      while (idx + 4 < lines.length) {
        const g = lines.slice(idx, idx + 5);
        const sp = [0, 1, 2, 3].map((k) => g[k + 1].y - g[k].y);
        const avg = sp.reduce((a, b) => a + b, 0) / 4;
        if (avg >= 5 && avg <= height * 0.14 && sp.every((v) => Math.abs(v - avg) <= Math.max(2.2, avg * 0.25))) {
          out.push({
            top: g[0].y,
            bot: g[4].y,
            space: avg,
            thick: g.reduce((a, l) => a + l.thickness, 0) / 5,
            lines: g.map((l) => l.y),
            xc: (x0 + x1) / 2,
          });
          idx += 5;
        } else {
          idx += 1;
        }
      }
      return out;
    };

    const leftStaves = findStripStaves(Math.floor(width * 0.18), Math.floor(width * 0.36));
    const midStaves = findStripStaves(Math.floor(width * 0.41), Math.floor(width * 0.59));
    const rightStaves = findStripStaves(Math.floor(width * 0.64), Math.floor(width * 0.82));

    // Anchor on the strip that found the most staves, then match corresponding staves in the other strips to fit exact perspective slopes
    const allStrips = [leftStaves, midStaves, rightStaves];
    const anchor = [...allStrips].sort((a, b) => b.length - a.length)[0];

    const traceXBounds = (yAt, space) => {
      // Trace left/right span along the fitted sloped staff
      const xsList = [];
      const xeList = [];
      for (let li = 0; li < 5; li++) {
        let xs = width;
        let xe = 0;
        let run = 0;
        for (let x = 0; x < width; x++) {
          const yc = Math.round(yAt(li, x));
          let hit = false;
          for (let dy = -2; dy <= 2; dy++) {
            const yy = yc + dy;
            if (yy >= 0 && yy < height && binary[yy * width + x]) { hit = true; break; }
          }
          if (hit) {
            run++;
            if (run >= 3) {
              if (x - run + 1 < xs) xs = x - run + 1;
              if (x > xe) xe = x;
            }
          } else {
            run = 0;
          }
        }
        if (xs < xe) { xsList.push(xs); xeList.push(xe); }
      }
      if (!xsList.length) return { xStart: Math.floor(width * 0.05), xEnd: Math.floor(width * 0.95) };
      xsList.sort((a, b) => a - b);
      xeList.sort((a, b) => a - b);
      const med = (arr) => arr[Math.floor(arr.length / 2)];
      return {
        xStart: Math.max(0, Math.min(med(xsList), Math.floor(width * 0.25))),
        xEnd: Math.min(width - 1, Math.max(med(xeList), Math.floor(width * 0.75))),
      };
    };

    if (anchor.length >= 2) {
      // Replace partial global list with the complete multi-strip perspective-fitted set
      const fitted = [];
      for (const aSt of anchor) {
        const samples = allStrips
          .map((strip) =>
            strip.find((cand) => Math.abs((cand.top + cand.bot) / 2 - (aSt.top + aSt.bot) / 2) <= aSt.space * 1.4)
          )
          .filter(Boolean);

        const fitLineSlope = (pts) => {
          if (pts.length < 2) return { slope: 0, intercept: pts[0].y };
          const first = pts[0];
          const last = pts[pts.length - 1];
          const dx = last.x - first.x || 1;
          const slope = (last.y - first.y) / dx;
          // Reject bogus huge slopes (> 4 degrees)
          const clampedSlope = Math.abs(slope) <= 0.07 ? slope : 0;
          return { slope: clampedSlope, intercept: first.y - clampedSlope * first.x };
        };

        const lineFits = [0, 1, 2, 3, 4].map((li) =>
          fitLineSlope(samples.map((st) => ({ x: st.xc, y: st.lines[li] })))
        );
        const avgSpace = samples.reduce((acc, st) => acc + st.space, 0) / samples.length;
        const avgThick = samples.reduce((acc, st) => acc + st.thick, 0) / samples.length;
        const lineYAt = (li, x) => lineFits[li].slope * x + lineFits[li].intercept;
        const { xStart, xEnd } = traceXBounds(lineYAt, avgSpace);
        const midX = (xStart + xEnd) / 2;

        fitted.push({
          lines: lineFits.map((lf, li) => ({
            y: lineYAt(li, midX),
            yStart: lineYAt(li, xStart),
            yEnd: lineYAt(li, xEnd),
            slope: lf.slope,
            intercept: lf.intercept,
            thickness: avgThick,
            xStart,
            xEnd,
          })),
          lineYAt,
          topLineYAt: (x) => lineYAt(0, x),
          bottomLineYAt: (x) => lineYAt(4, x),
          staffSpaceAt: (x) => Math.max(5, (lineYAt(4, x) - lineYAt(0, x)) / 4),
          topLineY: lineYAt(0, midX),
          bottomLineY: lineYAt(4, midX),
          staffSpace: avgSpace,
          lineThickness: Math.max(1, avgThick),
          xStart,
          xEnd,
        });
      }

      if (fitted.length > staves.length) {
        staves.length = 0;
        staves.push(...fitted);
      }
    }

    staves.sort((a, b) => a.topLineY - b.topLineY);
  }

  return staves;
}

/**
 * Remove horizontal staff lines while preserving vertical strokes and noteheads crossing them.
 */
export function removeStaffLines(binary, width, height, staves) {
  const out = new Uint8Array(binary);
  for (const staff of staves) {
    const maxLineH = Math.max(2, Math.round(staff.lineThickness) + 1);
    const maxOffset = Math.max(1, Math.ceil(staff.lineThickness * 0.72));
    const x0 = Math.max(0, Math.floor(staff.xStart) - 2);
    const x1 = Math.min(width - 1, Math.ceil(staff.xEnd) + 2);

    // 5 staff lines plus up to 3 ledger lines above/below
    const lineSpecs = [];
    for (let li = 0; li < staff.lines.length; li++) {
      const l = staff.lines[li];
      lineSpecs.push((x) => (l.slope !== undefined ? l.slope * x + l.intercept : l.y));
    }
    const topFn = staff.topLineYAt || (() => staff.topLineY);
    const botFn = staff.bottomLineYAt || (() => staff.bottomLineY);
    const spFn = staff.staffSpaceAt || (() => staff.staffSpace);
    for (let k = 1; k <= 3; k++) {
      lineSpecs.push((x) => topFn(x) - k * spFn(x));
      lineSpecs.push((x) => botFn(x) + k * spFn(x));
    }

    for (const yAt of lineSpecs) {
      for (let x = x0; x <= x1; x++) {
        const rawY = yAt(x);
        const yCenter = Math.round(rawY);
        if (yCenter < 0 || yCenter >= height) continue;
        let probeY = -1;
        for (let dy = -maxOffset; dy <= maxOffset; dy++) {
          const yy = yCenter + dy;
          if (yy >= 0 && yy < height && binary[yy * width + x]) {
            probeY = yy;
            break;
          }
        }
        if (probeY < 0) continue;
        let top = probeY;
        while (top > 0 && binary[(top - 1) * width + x]) top--;
        let bot = probeY;
        while (bot < height - 1 && binary[(bot + 1) * width + x]) bot++;
        const runH = bot - top + 1;
        if (runH <= maxLineH && top >= rawY - maxOffset - 0.6 && bot <= rawY + maxOffset + 0.6) {
          for (let yy = top; yy <= bot; yy++) {
            out[yy * width + x] = 0;
          }
        }
      }
    }
  }
  return out;
}

/**
 * Connected components labeling (4-connected) inside a bounding box.
 */
function findComponents(mask, width, height, x0, y0, x1, y1, targetVal = 1) {
  const visited = new Uint8Array(width * height);
  const comps = [];
  const stack = [];

  for (let y = y0; y <= y1; y++) {
    const rowOff = y * width;
    for (let x = x0; x <= x1; x++) {
      const idx = rowOff + x;
      if (mask[idx] !== targetVal || visited[idx]) continue;

      let minX = x, maxX = x, minY = y, maxY = y;
      let count = 0;
      let sumX = 0, sumY = 0;
      let touchesBorder = false;

      visited[idx] = 1;
      stack.push(idx);
      while (stack.length > 0) {
        const cur = stack.pop();
        const cy = (cur / width) | 0;
        const cx = cur - cy * width;
        count++;
        sumX += cx;
        sumY += cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx <= x0 || cx >= x1 || cy <= y0 || cy >= y1) touchesBorder = true;

        // 4-neighbors
        if (cx > x0) {
          const n = cur - 1;
          if (!visited[n] && mask[n] === targetVal) { visited[n] = 1; stack.push(n); }
        }
        if (cx < x1) {
          const n = cur + 1;
          if (!visited[n] && mask[n] === targetVal) { visited[n] = 1; stack.push(n); }
        }
        if (cy > y0) {
          const n = cur - width;
          if (!visited[n] && mask[n] === targetVal) { visited[n] = 1; stack.push(n); }
        }
        if (cy < y1) {
          const n = cur + width;
          if (!visited[n] && mask[n] === targetVal) { visited[n] = 1; stack.push(n); }
        }
      }

      comps.push({
        minX, maxX, minY, maxY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        cx: sumX / count,
        cy: sumY / count,
        area: count,
        touchesBorder,
      });
    }
  }
  return comps;
}

/**
 * Estimate where the left header (clef, key signature, time signature) ends on a staff.
 */
function estimateHeaderEndX(noStaff, width, height, staff) {
  const s = staff.staffSpace;
  const searchStart = Math.max(0, Math.floor(staff.xStart));
  const searchEnd = Math.min(width - 1, Math.floor(staff.xStart + s * 11));
  const y0 = Math.max(0, Math.floor(staff.topLineY - s * 2.5));
  const y1 = Math.min(height - 1, Math.ceil(staff.bottomLineY + s * 2.5));

  // Find tall clef symbol near the left start of the staff
  const comps = findComponents(noStaff, width, height, searchStart, y0, searchEnd, y1, 1);
  let headerEnd = staff.xStart + s * 2.4;

  // Clef is typically a tall symbol (>= 3.0 * s height) within first 5*s of xStart
  for (const c of comps) {
    if (c.minX < staff.xStart + s * 5.2 && c.h >= s * 2.8 && c.w >= s * 0.8) {
      headerEnd = Math.max(headerEnd, c.maxX + s * 0.45);
    }
  }

  // Also check for time signature digits right after clef (stacked vertically around top-half & bottom-half)
  const timeSigZoneEnd = headerEnd + s * 3.8;
  const headerComps = comps
    .filter((c) => c.minX >= headerEnd - s * 0.3 && c.maxX <= timeSigZoneEnd && c.h >= s * 1.4 && c.h <= s * 2.6 && c.w >= s * 0.65 && c.w <= s * 2.1)
    .sort((a, b) => a.minX - b.minX);

  // If two vertically stacked symbols share similar X (like 4/4 or 3/4 time signature)
  for (let i = 0; i < headerComps.length; i++) {
    for (let j = i + 1; j < headerComps.length; j++) {
      const a = headerComps[i];
      const b = headerComps[j];
      if (Math.abs(a.cx - b.cx) < s * 0.8 && Math.abs(a.cy - b.cy) > s * 1.3 && Math.abs(a.cy - b.cy) < s * 3.0) {
        headerEnd = Math.max(headerEnd, Math.max(a.maxX, b.maxX) + s * 0.45);
      }
    }
  }

  // Also skip key signature sharps/flats directly between clef and time signature
  for (const c of comps) {
    if (c.minX < headerEnd && c.maxX > headerEnd - s * 0.3 && c.maxX < staff.xStart + s * 7.5 && c.h >= s * 1.3) {
      headerEnd = Math.max(headerEnd, c.maxX + s * 0.35);
    }
  }

  return Math.min(staff.xEnd - s * 2, Math.max(staff.xStart + s * 2.0, headerEnd));
}

/**
 * Check if a notehead has a vertical stem and optional beam/flag.
 */
function inspectStemAndBeam(noStaff, width, height, note, staff) {
  const s = staff.staffSpace;
  const checkStemSide = (dir) => {
    // dir = -1 (up, right side of notehead) or +1 (down, left side of notehead)
    const xMin = Math.max(0, Math.floor(dir < 0 ? note.cx + note.w * 0.15 : note.cx - note.w * 0.68));
    const xMax = Math.min(width - 1, Math.ceil(dir < 0 ? note.cx + note.w * 0.68 : note.cx - note.w * 0.15));
    const minStemLen = Math.round(s * 1.75);
    const maxStemSearch = Math.round(s * 4.5);

    let bestLen = 0;
    let bestX = -1;
    let bestTipY = note.cy;

    for (let x = xMin; x <= xMax; x++) {
      let contiguous = 0;
      let maxContig = 0;
      let tipY = note.cy;
      let misses = 0;
      for (let step = Math.round(s * 0.35); step <= maxStemSearch; step++) {
        const y = Math.round(note.cy + dir * step);
        if (y < 0 || y >= height) break;
        // Check x and +-1 neighbor for slight stem slant/anti-aliasing
        const hit =
          noStaff[y * width + x] ||
          (x > 0 && noStaff[y * width + x - 1]) ||
          (x < width - 1 && noStaff[y * width + x + 1]);
        if (hit) {
          contiguous++;
          misses = 0;
          if (contiguous > maxContig) {
            maxContig = contiguous;
            tipY = y;
          }
        } else {
          misses++;
          if (misses > Math.max(2, Math.round(staff.lineThickness * 1.5))) break;
        }
      }
      if (maxContig > bestLen) {
        bestLen = maxContig;
        bestX = x;
        bestTipY = tipY;
      }
    }

    if (bestLen < minStemLen) return null;

    // Inspect stem tip for beam or flag
    const beamBand = Math.max(3, Math.round(s * 0.55));
    let beamSpanLeft = 0;
    let beamSpanRight = 0;
    for (let dx = 2; dx <= Math.round(s * 2.2); dx++) {
      let colDark = 0;
      const rx = bestX + dx;
      if (rx < width) {
        for (let dy = -beamBand; dy <= beamBand; dy++) {
          const yy = bestTipY + dy;
          if (yy >= 0 && yy < height && noStaff[yy * width + rx]) colDark++;
        }
        if (colDark >= Math.max(2, Math.round(s * 0.22))) beamSpanRight++;
        else if (beamSpanRight > 0) break;
      }
    }
    for (let dx = 2; dx <= Math.round(s * 2.2); dx++) {
      let colDark = 0;
      const lx = bestX - dx;
      if (lx >= 0) {
        for (let dy = -beamBand; dy <= beamBand; dy++) {
          const yy = bestTipY + dy;
          if (yy >= 0 && yy < height && noStaff[yy * width + lx]) colDark++;
        }
        if (colDark >= Math.max(2, Math.round(s * 0.22))) beamSpanLeft++;
        else if (beamSpanLeft > 0) break;
      }
    }

    const hasBeamOrFlag = beamSpanLeft >= s * 0.65 || beamSpanRight >= s * 0.65;
    return { dir, stemX: bestX, stemTipY: bestTipY, stemLen: bestLen, hasBeamOrFlag };
  };

  const up = checkStemSide(-1);
  const down = checkStemSide(1);
  if (up && down) return up.stemLen >= down.stemLen ? up : down;
  return up || down;
}

/**
 * Check for a sharp (#) or flat (b) accidental directly to the left of a notehead.
 */
function detectAccidentalLeft(noStaff, width, height, note, staff, customMinX) {
  const s = staff.staffSpace;
  const x0 = Math.max(0, customMinX !== undefined ? customMinX : Math.floor(note.minX - s * 1.65));
  const x1 = Math.max(0, Math.floor(note.minX - s * 0.25));
  const y0 = Math.max(0, Math.floor(note.cy - s * 1.55));
  const y1 = Math.min(height - 1, Math.ceil(note.cy + s * 1.55));
  if (x1 <= x0 + 2) return 0;

  const comps = findComponents(noStaff, width, height, x0, y0, x1, y1, 1);
  for (const c of comps) {
    if (c.touchesBorder) continue; // barlines or stems extending outside the accidental box
    if (c.w >= s * 0.42 && c.w <= s * 1.3 && c.h >= s * 1.2 && c.h <= s * 2.6) {
      const topReach = note.cy - c.minY;
      const botReach = c.maxY - note.cy;
      if (topReach > botReach * 1.55 && topReach >= s * 0.85) {
        return -1; // flat
      }
      if (Math.abs(topReach - botReach) <= s * 0.5 && c.w >= s * 0.55 && c.area / (c.w * c.h) < 0.6) {
        return 1; // sharp
      }
    }
  }
  return 0;
}

/**
 * Estimate small tilt angle (degrees) via horizontal projection variance on a downsampled binary mask.
 */
function estimateDeskewAngle(binary, width, height) {
  const step = Math.max(1, Math.floor(Math.max(width, height) / 280));
  const sw = Math.floor(width / step);
  const sh = Math.floor(height / step);
  const cx = sw / 2;
  const cy = sh / 2;
  const pts = [];
  for (let y = 0; y < sh; y++) {
    const oy = y * step * width;
    for (let x = 0; x < sw; x++) {
      if (binary[oy + x * step]) pts.push([x - cx, y - cy]);
    }
  }
  if (pts.length < 40) return 0;

  let bestAngle = 0;
  let bestVar = -1;
  for (let deg = -6; deg <= 6; deg += 1.0) {
    const rad = (deg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    const bins = new Int32Array(sh);
    for (let i = 0; i < pts.length; i++) {
      const ry = Math.round(pts[i][0] * sinA + pts[i][1] * cosA + cy);
      if (ry >= 0 && ry < sh) bins[ry]++;
    }
    let sumSq = 0;
    for (let y = 0; y < sh; y++) sumSq += bins[y] * bins[y];
    if (sumSq > bestVar) {
      bestVar = sumSq;
      bestAngle = deg;
    }
  }
  return Math.abs(bestAngle) >= 0.9 ? bestAngle : 0;
}

/**
 * Rotate a binary ink mask by angleDeg around the image center (nearest-neighbor).
 */
function rotateBinary(binary, width, height, angleDeg) {
  if (Math.abs(angleDeg) < 0.1) return binary;
  const rad = (-angleDeg * Math.PI) / 180; // inverse map
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const cx = width / 2;
  const cy = height / 2;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const sx = Math.round(dx * cosA - dy * sinA + cx);
      const sy = Math.round(dx * sinA + dy * cosA + cy);
      if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
        out[rowOff + x] = binary[sy * width + sx];
      }
    }
  }
  return out;
}

/**
 * Fast separable morphological closing (dilate then erode) inside a bounding box.
 * Seals thin white letter glyphs (C/D/E/F/G/A/B) printed inside beginner piano noteheads.
 */
function closeBinaryROI(src, width, height, x0, y0, x1, y1, radius = 2) {
  const dilH = new Uint8Array(width * height);
  const dil = new Uint8Array(width * height);
  const eroH = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);

  // Horizontal dilate
  for (let y = y0; y <= y1; y++) {
    const off = y * width;
    for (let x = x0; x <= x1; x++) {
      let hit = 0;
      for (let dx = -radius; dx <= radius; dx++) {
        const xx = x + dx;
        if (xx >= x0 && xx <= x1 && src[off + xx]) { hit = 1; break; }
      }
      dilH[off + x] = hit;
    }
  }
  // Vertical dilate
  for (let y = y0; y <= y1; y++) {
    const off = y * width;
    for (let x = x0; x <= x1; x++) {
      let hit = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy;
        if (yy >= y0 && yy <= y1 && dilH[yy * width + x]) { hit = 1; break; }
      }
      dil[off + x] = hit;
    }
  }
  // Horizontal erode
  for (let y = y0; y <= y1; y++) {
    const off = y * width;
    for (let x = x0; x <= x1; x++) {
      let all = 1;
      for (let dx = -radius; dx <= radius; dx++) {
        const xx = x + dx;
        if (xx < x0 || xx > x1 || !dil[off + xx]) { all = 0; break; }
      }
      eroH[off + x] = all;
    }
  }
  // Vertical erode
  for (let y = y0; y <= y1; y++) {
    const off = y * width;
    for (let x = x0; x <= x1; x++) {
      let all = 1;
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy;
        if (yy < y0 || yy > y1 || !eroH[yy * width + x]) { all = 0; break; }
      }
      out[off + x] = all;
    }
  }
  return out;
}

/**
 * Extract note detections from detected staves using strict or relaxed thresholds.
 */
function extractNotesFromStaves(noStaff, width, height, staves, { clef, keySig, timeSig, preferFlat, relaxed = false }) {
  const rawDetections = [];

  for (let staffIdx = 0; staffIdx < staves.length; staffIdx++) {
    const staff = staves[staffIdx];
    const s = staff.staffSpace;
    const headerEndX = estimateHeaderEndX(noStaff, width, height, staff);
    staff.headerEndX = headerEndX;

    const roiX0 = Math.max(0, Math.floor(headerEndX));
    const roiX1 = Math.min(width - 1, Math.ceil(staff.xEnd - s * 0.2));
    const roiY0 = Math.max(0, Math.floor(staff.topLineY - s * 3.2));
    const roiY1 = Math.min(height - 1, Math.ceil(staff.bottomLineY + s * 3.2));

    // In relaxed mode, apply morphological closing so beginner noteheads with white letters inside seal shut
    const closeRadius = Math.max(2, Math.min(4, Math.round(s * 0.17)));
    const filledSrc = relaxed ? closeBinaryROI(noStaff, width, height, roiX0, roiY0, roiX1, roiY1, closeRadius) : noStaff;

    // 1. FILLED NOTEHEADS: horizontal run-length filter strips thin stems & barlines and long beams!
    const hFiltered = new Uint8Array(width * height);
    const minHRun = Math.max(2, Math.floor(s * (relaxed ? 0.42 : 0.52)));
    const maxHRun = Math.ceil(s * (relaxed ? 2.6 : 2.35));

    for (let y = roiY0; y <= roiY1; y++) {
      const off = y * width;
      let runStart = -1;
      for (let x = roiX0; x <= roiX1 + 1; x++) {
        const dark = x <= roiX1 && filledSrc[off + x] === 1;
        if (dark && runStart < 0) {
          runStart = x;
        } else if (!dark && runStart >= 0) {
          const len = x - runStart;
          if (len >= minHRun && len <= maxHRun) {
            for (let rx = runStart; rx < x; rx++) hFiltered[off + rx] = 1;
          }
          runStart = -1;
        }
      }
    }

    // Also strip very thin horizontal ledger-line remnants
    const noteMask = new Uint8Array(width * height);
    const minVRun = Math.max(2, Math.floor(s * (relaxed ? 0.3 : 0.42)));
    for (let x = roiX0; x <= roiX1; x++) {
      let runStart = -1;
      for (let y = roiY0; y <= roiY1 + 1; y++) {
        const dark = y <= roiY1 && hFiltered[y * width + x] === 1;
        if (dark && runStart < 0) {
          runStart = y;
        } else if (!dark && runStart >= 0) {
          const len = y - runStart;
          if (len >= minVRun) {
            for (let ry = runStart; ry < y; ry++) noteMask[ry * width + x] = 1;
          }
          runStart = -1;
        }
      }
    }

    const filledComps = findComponents(noteMask, width, height, roiX0, roiY0, roiX1, roiY1, 1);
    const staffCandidates = [];

    for (const c of filledComps) {
      const aspect = c.w / c.h;
      const fillRatio = c.area / (c.w * c.h);
      const minW = s * (relaxed ? 0.48 : 0.62);
      const maxW = s * (relaxed ? 2.4 : 2.1);
      const minH = s * (relaxed ? 0.42 : 0.55);
      const maxH = s * (relaxed ? 1.85 : 1.55);
      const minAspect = relaxed ? 0.52 : 0.65;
      const maxAspect = relaxed ? 2.6 : 2.3;
      const minFill = relaxed ? 0.34 : 0.48;
      if (
        c.w >= minW && c.w <= maxW &&
        c.h >= minH && c.h <= maxH &&
        aspect >= minAspect && aspect <= maxAspect &&
        fillRatio >= minFill
      ) {
        staffCandidates.push({
          ...c,
          isHollow: false,
          staffIdx,
        });
      }
    }

    // 2. HOLLOW NOTEHEADS (half & whole notes): find enclosed white holes surrounded by dark rings
    const whiteComps = findComponents(noStaff, width, height, roiX0, roiY0, roiX1, roiY1, 0);
    const pad = Math.max(2, Math.ceil(s * 0.5));
    const hasInk = (xFrom, xTo, yFrom, yTo) => {
      for (let yy = Math.max(roiY0, yFrom); yy <= Math.min(roiY1, yTo); yy++) {
        for (let xx = Math.max(roiX0, xFrom); xx <= Math.min(roiX1, xTo); xx++) {
          if (noStaff[yy * width + xx]) return true;
        }
      }
      return false;
    };

    const enclosedHoles = whiteComps.filter(
      (hole) =>
        !hole.touchesBorder &&
        hole.w >= s * 0.28 &&
        hole.w <= s * 1.45 &&
        hole.h >= s * 0.14 &&
        hole.h <= s * 1.05
    );

    const usedHole = new Uint8Array(enclosedHoles.length);
    const mergedHoles = [];
    for (let a = 0; a < enclosedHoles.length; a++) {
      if (usedHole[a]) continue;
      const ha = enclosedHoles[a];
      let partnerIdx = -1;
      for (let b = a + 1; b < enclosedHoles.length; b++) {
        if (usedHole[b]) continue;
        const hb = enclosedHoles[b];
        const dx = Math.abs(ha.cx - hb.cx);
        const vGap = Math.max(hb.minY - ha.maxY, ha.minY - hb.maxY);
        const combinedH = Math.max(ha.maxY, hb.maxY) - Math.min(ha.minY, hb.minY) + 1;
        if (dx <= s * 0.42 && vGap >= 0 && vGap <= Math.max(4, s * 0.35) && combinedH <= s * 1.15) {
          partnerIdx = b;
          break;
        }
      }
      if (partnerIdx >= 0) {
        const hb = enclosedHoles[partnerIdx];
        usedHole[a] = 1;
        usedHole[partnerIdx] = 1;
        const minX = Math.min(ha.minX, hb.minX);
        const maxX = Math.max(ha.maxX, hb.maxX);
        const minY = Math.min(ha.minY, hb.minY);
        const maxY = Math.max(ha.maxY, hb.maxY);
        mergedHoles.push({
          minX, maxX, minY, maxY,
          w: maxX - minX + 1,
          h: maxY - minY + 1,
          cx: (minX + maxX) / 2,
          cy: (minY + maxY) / 2,
        });
      } else {
        usedHole[a] = 1;
        mergedHoles.push(ha);
      }
    }

    for (const hole of mergedHoles) {
      const aspect = hole.w / hole.h;
      if (
        hole.w >= s * 0.3 && hole.w <= s * 1.45 &&
        hole.h >= s * 0.25 && hole.h <= s * 1.05 &&
        aspect >= 0.65 && aspect <= 2.7
      ) {
        const topOk = hasInk(hole.minX, hole.maxX, hole.minY - pad, hole.minY - 1);
        const botOk = hasInk(hole.minX, hole.maxX, hole.maxY + 1, hole.maxY + pad);
        const leftOk = hasInk(hole.minX - pad, hole.minX - 1, hole.minY, hole.maxY);
        const rightOk = hasInk(hole.maxX + 1, hole.maxX + pad, hole.minY, hole.maxY);

        if (topOk && botOk && leftOk && rightOk) {
          const estW = Math.min(s * 1.7, hole.w + s * 0.45);
          const estH = Math.min(s * 1.2, hole.h + s * 0.42);
          staffCandidates.push({
            minX: Math.round(hole.cx - estW / 2),
            maxX: Math.round(hole.cx + estW / 2),
            minY: Math.round(hole.cy - estH / 2),
            maxY: Math.round(hole.cy + estH / 2),
            w: estW,
            h: estH,
            cx: hole.cx,
            cy: hole.cy,
            area: estW * estH,
            isHollow: true,
            staffIdx,
          });
        }
      }
    }

    // Deduplicate overlapping detections (prefer hollow if ring center matches)
    staffCandidates.sort((a, b) => a.cx - b.cx);
    const deduped = [];
    for (const cand of staffCandidates) {
      const existing = deduped.find(
        (d) => Math.hypot(d.cx - cand.cx, d.cy - cand.cy) < s * 0.65
      );
      if (!existing) {
        deduped.push(cand);
      } else if (cand.isHollow && !existing.isHollow) {
        Object.assign(existing, cand);
      }
    }

    // Inspect stems, beams, accidentals, and compute pitch for each notehead
    for (let di = 0; di < deduped.length; di++) {
      const det = deduped[di];
      const stem = inspectStemAndBeam(noStaff, width, height, det, staff);
      if (!relaxed && !det.isHollow && !stem) continue;

      const prevNote = di > 0 ? deduped[di - 1] : null;
      const accSearchMinX = prevNote ? Math.max(Math.floor(det.minX - s * 1.65), Math.ceil(prevNote.maxX + s * 0.45)) : Math.floor(det.minX - s * 1.65);
      const accidental = accSearchMinX < det.minX - s * 0.45
        ? detectAccidentalLeft(noStaff, width, height, det, staff, accSearchMinX)
        : 0;

      let durationBeats = 1;
      if (det.isHollow) {
        durationBeats = stem ? 2 : 4;
      } else {
        durationBeats = stem && stem.hasBeamOrFlag ? 0.5 : 1;
      }

      const localBotY = staff.bottomLineYAt ? staff.bottomLineYAt(det.cx) : staff.bottomLineY;
      const localS = staff.staffSpaceAt ? staff.staffSpaceAt(det.cx) : s;
      const staffClef = staff.clef || clef;
      const rawStep = (localBotY - det.cy) / (localS / 2);
      const step = Math.round(rawStep);
      const midi = staffStepToMidi(step, staffClef, keySig, accidental);
      const name = midiToNoteName(midi, preferFlat);

      rawDetections.push({
        staffIdx,
        cx: det.cx,
        cy: det.cy,
        minX: det.minX,
        maxX: det.maxX,
        minY: det.minY,
        maxY: det.maxY,
        w: det.w,
        h: det.h,
        isHollow: det.isHollow,
        hasStem: Boolean(stem),
        hasBeamOrFlag: Boolean(stem && stem.hasBeamOrFlag),
        accidental,
        step,
        midi,
        name,
        durationBeats,
      });
    }
  }

  rawDetections.sort((a, b) => {
    if (a.staffIdx !== b.staffIdx) return a.staffIdx - b.staffIdx;
    return a.cx - b.cx;
  });

  const notes = [];
  let currentBeat = 0;
  let i = 0;
  while (i < rawDetections.length) {
    const first = rawDetections[i];
    const s = staves[first.staffIdx].staffSpace;
    const chordGroup = [first];
    let j = i + 1;
    while (
      j < rawDetections.length &&
      rawDetections[j].staffIdx === first.staffIdx &&
      Math.abs(rawDetections[j].cx - first.cx) < s * 0.75
    ) {
      chordGroup.push(rawDetections[j]);
      j++;
    }

    const chordDuration = Math.min(...chordGroup.map((n) => n.durationBeats));
    chordGroup.sort((a, b) => a.midi - b.midi);
    for (const item of chordGroup) {
      notes.push({
        id: `omr-${notes.length}`,
        midi: item.midi,
        name: item.name,
        step: item.step,
        accidental: item.accidental,
        startBeat: currentBeat,
        durationBeats: item.durationBeats,
        measure: Math.floor(currentBeat / timeSig[0]) + 1,
        beatInMeasure: (currentBeat % timeSig[0]) + 1,
        bbox: { x: item.minX, y: item.minY, w: item.w, h: item.h, cx: item.cx, cy: item.cy },
        staffIdx: item.staffIdx,
      });
    }
    currentBeat += chordDuration;
    i = j;
  }

  return { notes, rawDetections };
}

/**
 * Main OMR analysis entry point.
 * Automatically retries adaptive thresholds, small-angle deskew, and relaxed notehead extraction on real photos.
 * @param {ImageData|{data: Uint8ClampedArray|Uint8Array, width: number, height: number}} imageData
 * @param {{ clef?: 'treble'|'bass', keySig?: string, timeSig?: [number,number] }} options
 */
export function analyzeSheetMusicImage(imageData, options = {}) {
  const { width, height, data } = imageData;
  const clef = options.clef || 'treble';
  const keySig = options.keySig || 'C';
  const timeSig = options.timeSig || [4, 4];
  const preferFlat = (KEY_SIGNATURES[keySig] || KEY_SIGNATURES.C).preferFlat;

  const gray = toGrayscale(data, width, height);
  const thresholds = [0.14, 0.09, 0.21];

  let binary = null;
  let staves = [];
  let thresholdUsed = 0.14;
  let deskewAngleDeg = 0;

  for (const th of thresholds) {
    const bin = adaptiveThreshold(gray, width, height, th);
    let found = detectStaves(bin, width, height);
    if (found.length > 0) {
      binary = bin;
      staves = found;
      thresholdUsed = th;
      deskewAngleDeg = 0;
      break;
    }

    // Try automatic small-angle deskew on tilted smartphone photos
    const angle = estimateDeskewAngle(bin, width, height);
    if (angle !== 0) {
      const rotated = rotateBinary(bin, width, height, angle);
      found = detectStaves(rotated, width, height);
      if (found.length > 0) {
        binary = rotated;
        staves = found;
        thresholdUsed = th;
        deskewAngleDeg = angle;
        break;
      }
    }
  }

  if (staves.length === 0) {
    return {
      success: false,
      error: 'No 5-line musical staves were detected. Ensure the photo is well-lit, upright, cropped closer to the staves, and has clear dark staff lines.',
      staves: [],
      notes: [],
      rawDetections: [],
      thresholdUsed,
      deskewAngleDeg,
      usedRelaxedFallback: false,
    };
  }

  // Detect grand-staff pairs (e.g. piano sheet music: Treble top + Bass bottom)
  if (staves.length >= 2 && staves.length % 2 === 0) {
    let isGrand = true;
    for (let p = 0; p < staves.length; p += 2) {
      const gap = staves[p + 1].topLineY - staves[p].bottomLineY;
      const avgS = (staves[p].staffSpace + staves[p + 1].staffSpace) / 2;
      if (gap < avgS * 2.2 || gap > avgS * 9.5) {
        isGrand = false;
        break;
      }
    }
    if (isGrand) {
      for (let p = 0; p < staves.length; p += 2) {
        staves[p].clef = 'treble';
        staves[p + 1].clef = 'bass';
      }
    }
  }

  const noStaff = removeStaffLines(binary, width, height, staves);
  let usedRelaxedFallback = false;
  let extracted = extractNotesFromStaves(noStaff, width, height, staves, {
    clef, keySig, timeSig, preferFlat, relaxed: false,
  });

  // Always check morphologically-closed pass (seals white letters C/D/E/F/G/A/B inside beginner piano noteheads)
  // and merge any NEW stem-verified noteheads that strict mode missed!
  const closedExtracted = extractNotesFromStaves(noStaff, width, height, staves, {
    clef, keySig, timeSig, preferFlat, relaxed: true,
  });

  const mergedDetections = [...extracted.rawDetections];
  let addedFromClosed = 0;
  for (const cand of closedExtracted.rawDetections) {
    // Only merge closed-pass candidates that have a verified stem OR hollow oval ring
    // (prevents lyrics, fingerings, and dynamic marks like 'f' from becoming fake notes)
    if (!cand.hasStem && !cand.isHollow) continue;
    const s = staves[cand.staffIdx].staffSpace;
    const already = mergedDetections.some(
      (ex) => ex.staffIdx === cand.staffIdx && Math.hypot(ex.cx - cand.cx, ex.cy - cand.cy) < s * 0.72
    );
    if (!already) {
      mergedDetections.push(cand);
      addedFromClosed++;
    }
  }

  if (addedFromClosed > 0) {
    usedRelaxedFallback = true;
    mergedDetections.sort((a, b) => {
      if (a.staffIdx !== b.staffIdx) return a.staffIdx - b.staffIdx;
      return a.cx - b.cx;
    });
    const mergedNotes = [];
    let currentBeat = 0;
    let i = 0;
    while (i < mergedDetections.length) {
      const first = mergedDetections[i];
      const s = staves[first.staffIdx].staffSpace;
      const chordGroup = [first];
      let j = i + 1;
      while (
        j < mergedDetections.length &&
        mergedDetections[j].staffIdx === first.staffIdx &&
        Math.abs(mergedDetections[j].cx - first.cx) < s * 0.75
      ) {
        chordGroup.push(mergedDetections[j]);
        j++;
      }
      const chordDuration = Math.min(...chordGroup.map((n) => n.durationBeats));
      chordGroup.sort((a, b) => a.midi - b.midi);
      for (const item of chordGroup) {
        mergedNotes.push({
          id: `omr-${mergedNotes.length}`,
          midi: item.midi,
          name: item.name,
          step: item.step,
          accidental: item.accidental,
          startBeat: currentBeat,
          durationBeats: item.durationBeats,
          measure: Math.floor(currentBeat / timeSig[0]) + 1,
          beatInMeasure: (currentBeat % timeSig[0]) + 1,
          bbox: { x: item.minX, y: item.minY, w: item.w, h: item.h, cx: item.cx, cy: item.cy },
          staffIdx: item.staffIdx,
        });
      }
      currentBeat += chordDuration;
      i = j;
    }
    extracted = { notes: mergedNotes, rawDetections: mergedDetections };
  }

  return {
    success: extracted.notes.length > 0,
    error: extracted.notes.length === 0
      ? 'Detected musical staves, but no clear noteheads were found. Try cropping closer to a single line of music, using a higher-contrast photo, or adding notes manually.'
      : null,
    staves,
    notes: extracted.notes,
    rawDetections: extracted.rawDetections,
    thresholdUsed,
    deskewAngleDeg,
    usedRelaxedFallback,
  };
}
