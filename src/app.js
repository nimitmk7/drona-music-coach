import {
  KEY_SIGNATURES,
  SAMPLE_PIECES,
  buildScoreNotes,
  midiToFreq,
  midiToNoteName,
  midiToStaffPosition,
} from './musicTheory.js';
import { analyzeSheetMusicImage } from './omr.js';
import {
  analyzePianoAudio,
  detectLivePitchFromSpectrum,
  synthesizePianoPCM,
} from './audioDsp.js';
import { evaluatePerformance } from './evaluator.js';
import {
  matchCuratedSong,
  parseSongLink,
  renderEngravedSheetPage,
  transcribeAudioToScore,
} from './transcriber.js';

const PIECES_BY_ID = Object.fromEntries(SAMPLE_PIECES.map((p) => [p.id, p]));

const state = {
  step: 1,
  sourceMode: 'photo', // 'photo' | 'song'
  clef: 'treble',
  keySig: 'C',
  timeSig: [4, 4],
  tempo: 104,
  strictness: 'standard',
  sourceImageCanvas: null,
  omrResult: null,
  scoreNotes: [],
  generatedMeta: null,
  selectedNoteIdx: -1,
  capturedPcm: null,
  capturedSampleRate: 44100,
  capturedSourceLabel: '',
  detectedAudioNotes: [],
  evaluation: null,
  breakdownFilter: 'all',
  // Audio / Recording
  audioCtx: null,
  audioUnlocked: false,
  micStream: null,
  micRecording: false,
  micChunks: [],
  micStartMs: 0,
  micRaf: 0,
  wakeLock: null,
  // Song-to-sheet mic listener
  songMicRecording: false,
  songMicStream: null,
  songMicNodes: null,
  songMicChunks: [],
  // Virtual piano recording
  virtualRecording: false,
  virtualStartMs: 0,
  virtualActiveNotes: new Map(),
  virtualRecordedNotes: [],
  activePlaybackSource: null,
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function getThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (v, fb) => (cs.getPropertyValue(v) || '').trim() || fb;
  return {
    bg: pick('--bg', '#f8fafc'),
    card: pick('--card', '#ffffff'),
    fg: pick('--fg', '#0f172a'),
    muted: pick('--muted', '#64748b'),
    border: pick('--border-strong', '#cbd5e1'),
    primary: pick('--primary', '#2563eb'),
    success: pick('--success', '#16a34a'),
    warning: pick('--warning', '#d97706'),
    error: pick('--error', '#dc2626'),
    extra: pick('--extra', '#7c3aed'),
  };
}

/**
 * iOS Safari / Chrome AudioContext unlock + AudioSession configuration.
 * Must be called inside a user gesture handler (click/pointerdown).
 */
function ensureAudioCtx() {
  if (navigator.audioSession) {
    try {
      navigator.audioSession.type = 'play-and-record';
    } catch (_) {}
  }
  if (!state.audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AC();
  }
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }
  if (!state.audioUnlocked) {
    try {
      const silentBuf = state.audioCtx.createBuffer(1, 1, state.audioCtx.sampleRate);
      const src = state.audioCtx.createBufferSource();
      src.buffer = silentBuf;
      src.connect(state.audioCtx.destination);
      src.start(0);
      state.audioUnlocked = true;
    } catch (_) {}
  }
  return state.audioCtx;
}

function playSinglePianoTone(midi, durationSec = 0.55) {
  const ctx = ensureAudioCtx();
  const pcm = synthesizePianoPCM([{ midi, startSec: 0, durationSec }], ctx.sampleRate);
  const buf = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
  buf.copyToChannel(pcm, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
}

function playPCMBuffer(pcm, sampleRate) {
  if (!pcm || !pcm.length) return;
  const ctx = ensureAudioCtx();
  if (state.activePlaybackSource) {
    try { state.activePlaybackSource.stop(); } catch (_) {}
  }
  const buf = ctx.createBuffer(1, pcm.length, sampleRate);
  buf.copyToChannel(pcm, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  state.activePlaybackSource = src;
}

function recomputeTimeline(notes, timeSig) {
  let beat = 0;
  const preferFlat = (KEY_SIGNATURES[state.keySig] || KEY_SIGNATURES.C).preferFlat;
  return notes.map((n, idx) => {
    const startBeat = beat;
    beat += n.durationBeats;
    return {
      ...n,
      id: `note-${idx}`,
      name: midiToNoteName(n.midi, preferFlat),
      startBeat,
      measure: Math.floor(startBeat / timeSig[0]) + 1,
      beatInMeasure: Number(((startBeat % timeSig[0]) + 1).toFixed(2)),
    };
  });
}

/* =========================================================================
 * SAMPLE SHEET PHOTO GENERATOR (REAL RASTER IMAGE -> CV OMR)
 * ========================================================================= */
function renderSamplePhotoCanvas(piece) {
  const notes = buildScoreNotes(piece);
  const s = 18;
  const width = Math.max(900, 200 + notes.length * 54);
  const height = 270;
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');

  const grad = ctx.createRadialGradient(width * 0.48, height * 0.45, 40, width * 0.5, height * 0.5, width * 0.65);
  grad.addColorStop(0, '#fcfaf4');
  grad.addColorStop(1, '#e8e2d5');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = '#1f1f1f';
  ctx.font = '600 17px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText(piece.title, width / 2, 34);

  const staffLeft = 44;
  const staffRight = width - 44;
  const topLineY = 98;
  const bottomLineY = topLineY + 4 * s;

  ctx.fillStyle = '#1b1b1b';
  for (let l = 0; l < 5; l++) ctx.fillRect(staffLeft, topLineY + l * s - 1, staffRight - staffLeft, 2);

  // Treble clef
  const clefX = staffLeft + 24;
  ctx.fillRect(clefX, topLineY - s * 1.1, 3, s * 6.0);
  ctx.strokeStyle = '#161616';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.ellipse(clefX + 2, topLineY + s * 3.0, s * 0.72, s * 0.9, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(clefX + 2, topLineY + s * 0.5, s * 0.5, s * 0.95, 0, 0, Math.PI * 2);
  ctx.stroke();

  if (piece.keySig === 'G') {
    ctx.font = '700 22px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.fillText('#', staffLeft + 48, topLineY + 7);
  }

  const tsX = staffLeft + 68;
  ctx.fillRect(tsX, topLineY + 2, 16, s * 1.65);
  ctx.fillRect(tsX, topLineY + s * 2.15, 16, s * 1.65);
  ctx.fillStyle = '#f6f2e8';
  ctx.font = '700 18px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText(String(piece.timeSig[0]), tsX + 8, topLineY + s * 1.35);
  ctx.fillText(String(piece.timeSig[1]), tsX + 8, topLineY + s * 3.45);
  ctx.fillStyle = '#161616';

  const startX = staffLeft + 132;
  const stepX = (staffRight - startX - 36) / Math.max(1, notes.length);
  const rendered = [];

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const pos = midiToStaffPosition(n.midi, piece.clef, piece.keySig);
    const cx = startX + i * stepX;
    const cy = bottomLineY - pos.step * (s / 2);

    if (pos.step <= -2) {
      for (let st = -2; st >= pos.step; st -= 2) ctx.fillRect(cx - s * 0.85, bottomLineY - st * (s / 2) - 1, s * 1.7, 2);
    }
    if (pos.step >= 10) {
      for (let st = 10; st <= pos.step; st += 2) ctx.fillRect(cx - s * 0.85, bottomLineY - st * (s / 2) - 1, s * 1.7, 2);
    }

    const rx = s * 0.62;
    const ry = s * 0.45;
    ctx.beginPath();
    ctx.ellipse(cx, cy, n.durationBeats >= 2 ? rx * 1.06 : rx, n.durationBeats >= 2 ? ry * 1.05 : ry, 0, 0, Math.PI * 2);
    if (n.durationBeats >= 2) {
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = '#141414';
      ctx.stroke();
    } else {
      ctx.fillStyle = '#141414';
      ctx.fill();
    }

    let stemX = null;
    let stemTipY = null;
    if (n.durationBeats < 4) {
      const stemUp = pos.step < 4;
      const stemLen = s * 3.1;
      stemX = stemUp ? cx + rx - 1.5 : cx - rx + 1.5;
      stemTipY = stemUp ? cy - stemLen : cy + stemLen;
      ctx.fillStyle = '#161616';
      ctx.fillRect(stemX - 1, Math.min(cy, stemTipY), 2.5, Math.abs(cy - stemTipY));
    }

    if (i > 0 && n.measure !== notes[i - 1].measure) {
      const bx = (rendered[i - 1].cx + cx) / 2;
      ctx.fillRect(bx, topLineY, 2, 4 * s + 2);
    }
    rendered.push({ ...n, cx, cy, stemX, stemTipY });
  }

  ctx.fillStyle = '#141414';
  for (let i = 0; i < rendered.length - 1; i++) {
    const a = rendered[i];
    const b = rendered[i + 1];
    if (a.durationBeats === 0.5 && b.durationBeats === 0.5 && a.measure === b.measure) {
      const yb = Math.min(a.stemTipY, b.stemTipY);
      ctx.fillRect(a.stemX - 1, Math.min(a.cy, yb), 2.5, Math.abs(a.cy - yb));
      ctx.fillRect(b.stemX - 1, Math.min(b.cy, yb), 2.5, Math.abs(b.cy - yb));
      ctx.fillRect(Math.min(a.stemX, b.stemX), yb - 2, Math.abs(b.stemX - a.stemX) + 2, 6);
    }
  }

  ctx.fillRect(staffRight - 7, topLineY, 2, 4 * s + 2);
  ctx.fillRect(staffRight - 3, topLineY, 4, 4 * s + 2);
  return c;
}

/* =========================================================================
 * VISUAL RENDERERS
 * ========================================================================= */
function drawPhotoOverlay() {
  const canvas = document.getElementById('photoOverlayCanvas');
  if (!state.sourceImageCanvas) return;
  const src = state.sourceImageCanvas;
  canvas.width = src.width;
  canvas.height = src.height;
  const ctx = canvas.getContext('2d');
  const deskewDeg = state.omrResult && state.omrResult.deskewAngleDeg ? state.omrResult.deskewAngleDeg : 0;
  if (deskewDeg !== 0) {
    ctx.save();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((deskewDeg * Math.PI) / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    ctx.restore();
  } else {
    ctx.drawImage(src, 0, 0);
  }

  if (!document.getElementById('toggleOmrOverlay').checked || !state.omrResult) return;

  const colors = getThemeColors();
  for (const staff of state.omrResult.staves) {
    ctx.strokeStyle = 'rgba(14, 165, 233, 0.55)';
    ctx.lineWidth = 1.5;
    for (const line of staff.lines) {
      ctx.beginPath();
      ctx.moveTo(staff.xStart, line.yStart !== undefined ? line.yStart : line.y);
      ctx.lineTo(staff.xEnd, line.yEnd !== undefined ? line.yEnd : line.y);
      ctx.stroke();
    }
    if (staff.headerEndX) {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.7)';
      ctx.beginPath();
      ctx.moveTo(staff.headerEndX, staff.topLineY - staff.staffSpace);
      ctx.lineTo(staff.headerEndX, staff.bottomLineY + staff.staffSpace);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  for (const n of state.omrResult.notes) {
    if (!n.bbox) continue;
    ctx.strokeStyle = colors.success;
    ctx.lineWidth = 2;
    ctx.strokeRect(n.bbox.x - 3, n.bbox.y - 3, n.bbox.w + 6, n.bbox.h + 6);
    ctx.fillStyle = colors.success;
    ctx.font = '600 12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(n.name, n.bbox.cx, n.bbox.y - 7);
  }
}

function drawStaffCanvas(canvasEl, notes, { annotated = null, extraNotes = [], selectedIdx = -1 } = {}) {
  const c = getThemeColors();
  const count = Math.max(1, notes.length);
  const s = 13;
  const leftPad = 68;
  const rightPad = 36;
  const noteGap = Math.max(46, Math.min(64, 720 / count));
  const width = Math.max(560, leftPad + count * noteGap + rightPad);
  const height = annotated ? 178 : 150;
  canvasEl.width = width;
  canvasEl.height = height;
  const ctx = canvasEl.getContext('2d');
  ctx.clearRect(0, 0, width, height);

  const topLineY = annotated ? 54 : 46;
  const bottomLineY = topLineY + 4 * s;

  ctx.strokeStyle = c.muted;
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 1.2;
  for (let l = 0; l < 5; l++) {
    ctx.beginPath();
    ctx.moveTo(14, topLineY + l * s);
    ctx.lineTo(width - 14, topLineY + l * s);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  ctx.fillStyle = c.fg;
  ctx.font = '600 13px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(state.clef === 'treble' ? 'Treble' : 'Bass', 16, topLineY - 12);
  ctx.font = '700 15px monospace';
  ctx.fillText(String(state.timeSig[0]), 22, topLineY + s * 1.7);
  ctx.fillText(String(state.timeSig[1]), 22, topLineY + s * 3.7);

  const hitAreas = [];

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const evalItem = annotated ? annotated[i] : null;
    const pos = midiToStaffPosition(n.midi, state.clef, state.keySig);
    const cx = leftPad + i * noteGap + 18;
    const cy = bottomLineY - pos.step * (s / 2);

    if (i > 0 && n.measure !== notes[i - 1].measure) {
      ctx.strokeStyle = c.muted;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx - noteGap * 0.48, topLineY);
      ctx.lineTo(cx - noteGap * 0.48, bottomLineY);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    let noteColor = c.fg;
    if (evalItem) {
      if (evalItem.status === 'correct') noteColor = c.success;
      else if (evalItem.status === 'timing') noteColor = c.warning;
      else noteColor = c.error;
    } else if (i === selectedIdx) {
      noteColor = c.primary;
    }

    if (i === selectedIdx && !annotated) {
      ctx.fillStyle = c.primary;
      ctx.globalAlpha = 0.16;
      ctx.beginPath();
      ctx.arc(cx, cy, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = c.muted;
    ctx.lineWidth = 1.2;
    if (pos.step <= -2) {
      for (let st = -2; st >= pos.step; st -= 2) {
        const ly = bottomLineY - st * (s / 2);
        ctx.beginPath(); ctx.moveTo(cx - 11, ly); ctx.lineTo(cx + 11, ly); ctx.stroke();
      }
    }
    if (pos.step >= 10) {
      for (let st = 10; st <= pos.step; st += 2) {
        const ly = bottomLineY - st * (s / 2);
        ctx.beginPath(); ctx.moveTo(cx - 11, ly); ctx.lineTo(cx + 11, ly); ctx.stroke();
      }
    }

    if (pos.accidental !== 0) {
      ctx.fillStyle = noteColor;
      ctx.font = '700 13px serif';
      ctx.textAlign = 'right';
      ctx.fillText(pos.accidental > 0 ? '#' : 'b', cx - 9, cy + 4);
    }

    ctx.save();
    if (evalItem && evalItem.status === 'missed') ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.ellipse(cx, cy, 7.5, 5.5, -0.22, 0, Math.PI * 2);
    if (n.durationBeats >= 2 || (evalItem && evalItem.status === 'missed')) {
      ctx.strokeStyle = noteColor;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    } else {
      ctx.fillStyle = noteColor;
      ctx.fill();
    }
    ctx.restore();

    if (n.durationBeats < 4) {
      const stemUp = pos.step < 4;
      const sx = stemUp ? cx + 6.8 : cx - 6.8;
      const sy2 = stemUp ? cy - 30 : cy + 30;
      ctx.strokeStyle = noteColor;
      ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.moveTo(sx, cy); ctx.lineTo(sx, sy2); ctx.stroke();
      if (n.durationBeats <= 0.5) {
        ctx.beginPath();
        ctx.moveTo(sx, sy2);
        ctx.quadraticCurveTo(sx + 10, stemUp ? sy2 + 6 : sy2 - 6, sx + 7, stemUp ? sy2 + 14 : sy2 - 14);
        ctx.stroke();
      }
    }

    ctx.fillStyle = noteColor;
    ctx.font = '600 12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(n.name, cx, bottomLineY + 32);

    if (evalItem) {
      ctx.font = '500 11px sans-serif';
      if (evalItem.status === 'wrong') {
        ctx.fillStyle = c.error;
        ctx.fillText(`→ ${evalItem.played.name}`, cx, bottomLineY + 48);
      } else if (evalItem.status === 'missed') {
        ctx.fillStyle = c.error;
        ctx.fillText('missed', cx, bottomLineY + 48);
      } else if (evalItem.status === 'timing') {
        ctx.fillStyle = c.warning;
        ctx.fillText(evalItem.timingDeltaSec < 0 ? 'early' : 'late', cx, bottomLineY + 48);
      }
    }

    hitAreas.push({ idx: i, cx, cy, r: 24 });
  }

  if (annotated && extraNotes.length && notes.length) {
    const lastBeat = Math.max(1, notes[notes.length - 1].startBeat + notes[notes.length - 1].durationBeats);
    const spanW = (notes.length - 1) * noteGap;
    for (const ex of extraNotes) {
      const ratio = clamp(ex.approxBeat / lastBeat, 0, 1.05);
      const x = Math.min(width - 24, leftPad + 18 + ratio * spanW);
      ctx.fillStyle = c.extra;
      ctx.font = '600 11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`+${ex.played.name}`, x, 20);
      ctx.beginPath(); ctx.arc(x, 28, 3.5, 0, Math.PI * 2); ctx.fill();
    }
  }

  canvasEl._hitAreas = hitAreas;
}

function drawPianoRoll() {
  const canvas = document.getElementById('pianoRollCanvas');
  const ev = state.evaluation;
  if (!ev) return;
  const c = getThemeColors();

  const allMidis = [...state.scoreNotes.map((n) => n.midi), ...state.detectedAudioNotes.map((n) => n.midi)];
  const minMidi = Math.min(...allMidis, 60) - 2;
  const maxMidi = Math.max(...allMidis, 72) + 2;
  const midiSpan = Math.max(8, maxMidi - minMidi + 1);

  const maxTime = Math.max(
    2,
    ...ev.alignedScore.map((a) => a.expectedSec + a.expected.durationBeats * ev.secPerBeat),
    ...state.detectedAudioNotes.map((n) => n.endSec)
  ) + 0.4;

  const leftPad = 48, rightPad = 24, topPad = 18, botPad = 26;
  const pxPerSec = Math.max(70, Math.min(130, 680 / maxTime));
  const width = Math.max(560, Math.ceil(leftPad + maxTime * pxPerSec + rightPad));
  const rowH = Math.max(12, Math.min(18, Math.floor(170 / midiSpan)));
  const height = topPad + midiSpan * rowH + botPad;

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);

  for (let m = minMidi; m <= maxMidi; m++) {
    const y = topPad + (maxMidi - m) * rowH;
    const pc = ((m % 12) + 12) % 12;
    if ([1, 3, 6, 8, 10].includes(pc)) {
      ctx.fillStyle = c.border;
      ctx.globalAlpha = 0.22;
      ctx.fillRect(leftPad, y, width - leftPad - rightPad, rowH);
      ctx.globalAlpha = 1;
    }
    if (pc === 0 || pc === 5 || m === minMidi || m === maxMidi) {
      ctx.fillStyle = c.muted;
      ctx.font = '12px monospace';
      ctx.textAlign = 'right';
      ctx.fillText(midiToNoteName(m), leftPad - 6, y + rowH - 2);
    }
  }

  ctx.strokeStyle = c.border;
  ctx.lineWidth = 1;
  for (let t = 0; t <= Math.ceil(maxTime); t++) {
    const x = leftPad + t * pxPerSec;
    ctx.beginPath(); ctx.moveTo(x, topPad); ctx.lineTo(x, height - botPad); ctx.stroke();
    ctx.fillStyle = c.muted;
    ctx.font = '12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${t}s`, x, height - 8);
  }

  for (const item of ev.alignedScore) {
    const x = leftPad + Math.max(0, item.expectedSec) * pxPerSec;
    const w = Math.max(10, item.expected.durationBeats * ev.secPerBeat * pxPerSec * 0.88);
    const y = topPad + (maxMidi - item.expected.midi) * rowH + 1;
    ctx.strokeStyle = item.status === 'missed' ? c.error : c.muted;
    ctx.lineWidth = 1.6;
    ctx.setLineDash(item.status === 'missed' ? [4, 3] : []);
    ctx.strokeRect(x, y, w, rowH - 2);
    ctx.setLineDash([]);
  }

  const statusByPlay = new Map();
  for (const item of ev.alignedScore) {
    if (item.played) statusByPlay.set(item.played, item.status);
  }
  for (const play of state.detectedAudioNotes) {
    const st = statusByPlay.get(play) || 'extra';
    const color = st === 'correct' ? c.success : st === 'timing' ? c.warning : st === 'wrong' ? c.error : c.extra;
    const x = leftPad + play.startSec * pxPerSec;
    const w = Math.max(8, play.durationSec * pxPerSec);
    const y = topPad + (maxMidi - play.midi) * rowH + 2;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(x, y, w, Math.max(6, rowH - 4));
    ctx.globalAlpha = 1;
  }
}

function drawLiveWave(dataArray) {
  const canvas = document.getElementById('liveWaveCanvas');
  const rect = canvas.getBoundingClientRect();
  if (rect.width > 0 && canvas.width !== Math.round(rect.width)) canvas.width = Math.round(rect.width);
  const ctx = canvas.getContext('2d');
  const c = getThemeColors();
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  ctx.strokeStyle = c.border;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();

  if (!dataArray) return;
  ctx.strokeStyle = c.primary;
  ctx.lineWidth = 2;
  ctx.beginPath();
  const slice = w / dataArray.length;
  for (let i = 0; i < dataArray.length; i++) {
    const y = (0.5 - dataArray[i] * 0.45) * h;
    if (i === 0) ctx.moveTo(0, y); else ctx.lineTo(i * slice, y);
  }
  ctx.stroke();
}

/* =========================================================================
 * UI FLOW & PHOTO LOADING (EXIF-SAFE FOR IPHONE CAMERA)
 * ========================================================================= */
function switchStep(step) {
  state.step = step;
  [1, 2, 3].forEach((s) => {
    document.getElementById(`panelStep${s}`).classList.toggle('hidden', s !== step);
    const tab = document.getElementById(`tabStep${s}`);
    tab.className = s === step ? 'step-tab btn-primary' : 'step-tab btn-ghost';
  });
  if (step === 1) { drawPhotoOverlay(); renderReferenceScore(); }
  if (step === 2) {
    drawLiveWave(null);
    const banner = document.getElementById('step2NoNotesBanner');
    if (banner) banner.classList.toggle('hidden', state.scoreNotes.length > 0);
  }
  if (step === 3 && state.evaluation) renderEvaluationReport();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function runOmrOnCurrentCanvas() {
  if (!state.sourceImageCanvas) return;
  const statusEl = document.getElementById('omrStatusText');
  const warnBanner = document.getElementById('omrWarningBanner');
  const warnDetail = document.getElementById('omrWarningDetail');
  statusEl.textContent = 'Scanning sheet music photo...';

  const ctx = state.sourceImageCanvas.getContext('2d');
  const imgData = ctx.getImageData(0, 0, state.sourceImageCanvas.width, state.sourceImageCanvas.height);
  const res = analyzeSheetMusicImage(imgData, { clef: state.clef, keySig: state.keySig, timeSig: state.timeSig });
  state.omrResult = res;
  state.selectedNoteIdx = -1;

  if (res.success) {
    state.scoreNotes = res.notes;
    const notesParts = [`Detected ${res.staves.length} staff system${res.staves.length > 1 ? 's' : ''} & ${res.notes.length} notes`];
    if (res.deskewAngleDeg) notesParts.push(`auto-straightened ${res.deskewAngleDeg}°`);
    if (res.usedRelaxedFallback) notesParts.push('relaxed mode — please tap any note to verify');
    statusEl.textContent = `${notesParts.join(' · ')}.`;
    if (warnBanner) warnBanner.classList.add('hidden');
  } else {
    state.scoreNotes = [];
    const errMsg = res.error || 'Could not detect notes from this photo.';
    statusEl.textContent = errMsg;
    if (warnBanner) {
      warnDetail.textContent = errMsg;
      warnBanner.classList.remove('hidden');
    }
  }

  document.getElementById('photoEmptyState').classList.add('hidden');
  document.getElementById('photoCanvasWrap').classList.remove('hidden');
  drawPhotoOverlay();
  renderReferenceScore();
  if (state.detectedAudioNotes.length && state.scoreNotes.length) {
    runEvaluation(false);
  }
}

async function loadUploadedPhoto(file) {
  if (!file) return;
  document.querySelectorAll('.sample-btn').forEach((b) => {
    b.className = 'sample-btn btn btn-sm btn-ghost';
  });
  const statusEl = document.getElementById('omrStatusText');
  statusEl.textContent = 'Loading photo...';

  const drawSourceToCanvas = (src, w, h) => {
    const maxDim = 1400;
    let tw = w;
    let th = h;
    if (tw > maxDim || th > maxDim) {
      const sc = maxDim / Math.max(tw, th);
      tw = Math.round(tw * sc);
      th = Math.round(th * sc);
    }
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    c.getContext('2d').drawImage(src, 0, 0, tw, th);
    state.sourceImageCanvas = c;
    runOmrOnCurrentCanvas();
  };

  // Prefer createImageBitmap for reliable EXIF rotation handling on iPhone photos
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      drawSourceToCanvas(bmp, bmp.width, bmp.height);
      bmp.close();
      return;
    } catch (_) {
      // Fall back to HTMLImageElement below
    }
  }

  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    drawSourceToCanvas(img, img.naturalWidth, img.naturalHeight);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    statusEl.textContent = 'Could not decode that photo. Try JPEG or PNG format.';
  };
  img.src = url;
}

function loadSamplePhoto(sampleId) {
  const piece = PIECES_BY_ID[sampleId];
  if (!piece) return;
  document.querySelectorAll('.sample-btn').forEach((b) => {
    b.className = b.dataset.sample === sampleId
      ? 'sample-btn btn btn-sm btn-primary'
      : 'sample-btn btn btn-sm btn-ghost';
  });
  state.clef = piece.clef;
  state.keySig = piece.keySig;
  state.timeSig = [...piece.timeSig];
  state.tempo = piece.tempo;
  document.getElementById('clefSelect').value = state.clef;
  document.getElementById('keySigSelect').value = state.keySig;
  document.getElementById('timeSigSelect').value = `${state.timeSig[0]}/${state.timeSig[1]}`;
  document.getElementById('bpmSlider').value = state.tempo;
  document.getElementById('bpmValue').textContent = state.tempo;

  state.sourceImageCanvas = renderSamplePhotoCanvas(piece);
  runOmrOnCurrentCanvas();
}

function renderReferenceScore() {
  document.getElementById('detectedCountBadge').textContent = state.scoreNotes.length;
  drawStaffCanvas(document.getElementById('refScoreCanvas'), state.scoreNotes, { selectedIdx: state.selectedNoteIdx });
  const bar = document.getElementById('noteEditorBar');
  if (state.selectedNoteIdx >= 0 && state.selectedNoteIdx < state.scoreNotes.length) {
    const n = state.scoreNotes[state.selectedNoteIdx];
    bar.classList.remove('hidden');
    document.getElementById('editNoteIdx').textContent = state.selectedNoteIdx + 1;
    document.getElementById('editNoteName').textContent = n.name;
    document.getElementById('editDurationSelect').value = String(n.durationBeats);
  } else {
    bar.classList.add('hidden');
  }
}

function playReferenceScore() {
  if (!state.scoreNotes.length) return;
  const spb = 60 / state.tempo;
  const timed = state.scoreNotes.map((n) => ({
    midi: n.midi,
    startSec: 0.08 + n.startBeat * spb,
    durationSec: n.durationBeats * spb * 0.86,
  }));
  const ctx = ensureAudioCtx();
  playPCMBuffer(synthesizePianoPCM(timed, ctx.sampleRate), ctx.sampleRate);
}

function ingestAudioPCM(pcm, sampleRate, label) {
  state.capturedPcm = pcm;
  state.capturedSampleRate = sampleRate;
  state.capturedSourceLabel = label;

  const preferFlat = (KEY_SIGNATURES[state.keySig] || KEY_SIGNATURES.C).preferFlat;
  const dsp = analyzePianoAudio(pcm, sampleRate, { preferFlat });
  state.detectedAudioNotes = dsp.notes || [];

  document.getElementById('capturedAudioBar').classList.remove('hidden');
  document.getElementById('capturedAudioInfo').textContent = dsp.error
    ? `${label}: ${dsp.error}`
    : `${label} (${dsp.durationSec.toFixed(1)}s) — ${state.detectedAudioNotes.length} notes detected`;

  runEvaluation(true);
}

function runEvaluation(navigateToReport = true) {
  state.evaluation = evaluatePerformance(state.scoreNotes, state.detectedAudioNotes, {
    targetTempo: state.tempo,
    timeSig: state.timeSig,
    strictness: state.strictness,
  });
  renderEvaluationReport();
  if (navigateToReport) switchStep(3);
}

function renderEvaluationReport() {
  const ev = state.evaluation;
  if (!ev) return;

  document.getElementById('gradeLetter').textContent = ev.grade;
  document.getElementById('gradePct').textContent = `${ev.overallScore}%`;
  document.getElementById('verdictHeadline').textContent = ev.verdict;
  document.getElementById('verdictSubtext').textContent =
    `${state.capturedSourceLabel ? state.capturedSourceLabel + ' • ' : ''}${ev.counts.correct} spot-on, ${ev.counts.timing} timing off, ${ev.counts.wrong} wrong, ${ev.counts.missed} missed, ${ev.counts.extra} extra.`;

  const c = getThemeColors();
  document.getElementById('gradeLetter').style.color =
    ev.verdictStatus === 'pass' ? c.success : ev.verdictStatus === 'partial' ? c.warning : c.error;

  document.getElementById('metricPitch').textContent = `${ev.metrics.pitchAccuracy}%`;
  document.getElementById('metricPitchSub').textContent = `${ev.counts.correct + ev.counts.timing} / ${ev.counts.totalExpected} pitches right`;
  document.getElementById('metricRhythm').textContent = `${ev.metrics.rhythmAccuracy}%`;
  document.getElementById('metricRhythmSub').textContent = `${ev.counts.timing} timing warning${ev.counts.timing === 1 ? '' : 's'}`;
  document.getElementById('metricComplete').textContent = `${ev.metrics.completeness}%`;
  document.getElementById('metricCompleteSub').textContent = `${ev.counts.missed} missed • ${ev.counts.extra} extra`;
  document.getElementById('metricTempo').textContent = ev.metrics.estimatedBpm ? `${ev.metrics.estimatedBpm} BPM` : '—';
  document.getElementById('metricTempoSub').textContent = `Reference: ${ev.metrics.targetTempo} BPM`;

  drawStaffCanvas(document.getElementById('annotatedScoreCanvas'), state.scoreNotes, {
    annotated: ev.alignedScore,
    extraNotes: ev.extraNotes,
  });
  drawPianoRoll();

  document.getElementById('coachFeedbackList').innerHTML = ev.feedback.map((line) => `<li>${line}</li>`).join('');
  const recoverBtn = document.getElementById('turnRecordingToSheetBtn');
  if (recoverBtn) {
    recoverBtn.classList.toggle('hidden', !(state.scoreNotes.length === 0 && state.capturedPcm && state.capturedPcm.length > 0));
  }
  renderBreakdownTable();
}

function renderBreakdownTable() {
  const ev = state.evaluation;
  if (!ev) return;
  const tbody = document.getElementById('noteBreakdownBody');
  const rows = ev.alignedScore.filter((it) => state.breakdownFilter === 'all' || it.status !== 'correct');

  const pill = (st) => {
    if (st === 'correct') return '<span class="pill pill-correct">Correct</span>';
    if (st === 'timing') return '<span class="pill pill-timing">Timing Off</span>';
    if (st === 'wrong') return '<span class="pill pill-wrong">Wrong Pitch</span>';
    return '<span class="pill pill-wrong">Missed</span>';
  };

  let html = rows.map((it) => `
    <tr>
      <td class="mono muted">Bar ${it.expected.measure} • B${it.expected.beatInMeasure}</td>
      <td class="mono"><strong>${it.expected.name}</strong></td>
      <td class="mono" ${it.status === 'wrong' ? 'style="color:var(--error);font-weight:700"' : ''}>${it.played ? it.played.name : '—'}</td>
      <td class="muted">${it.timingLabel}</td>
      <td>${pill(it.status)}</td>
    </tr>
  `).join('');

  for (const ex of ev.extraNotes) {
    html += `
      <tr>
        <td class="mono muted">Bar ${ex.measure}</td>
        <td class="mono muted">—</td>
        <td class="mono" style="color:var(--extra);font-weight:700">${ex.played.name}</td>
        <td class="muted">${ex.played.startSec.toFixed(2)}s</td>
        <td><span class="pill pill-extra">Extra Note</span></td>
      </tr>
    `;
  }

  if (!html) html = '<tr><td colspan="5" class="muted" style="text-align:center;padding:16px">No mistakes to show — clean performance!</td></tr>';
  tbody.innerHTML = html;
}

/* =========================================================================
 * ZERO-FEEDBACK IOS MICROPHONE RECORDING + WAKE LOCK
 * ========================================================================= */
function playClick(ctx, time, accent = false) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = accent ? 1150 : 820;
  gain.gain.setValueAtTime(accent ? 0.25 : 0.16, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.055);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(time);
  osc.stop(time + 0.06);
}

async function toggleMicRecording() {
  const errEl = document.getElementById('micErrorMsg');
  errEl.classList.add('hidden');

  if (state.micRecording) {
    stopMicRecording();
    return;
  }

  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    errEl.textContent = 'Microphone requires an HTTPS link in Safari or Chrome on iPhone. Upload an audio recording or test with the virtual keyboard below.';
    errEl.classList.remove('hidden');
    return;
  }

  try {
    const ctx = ensureAudioCtx();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    state.micStream = stream;

    // Keep iPhone screen awake while playing piano
    if (navigator.wakeLock && navigator.wakeLock.request) {
      navigator.wakeLock.request('screen').then((wl) => { state.wakeLock = wl; }).catch(() => {});
    }

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0.25;

    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0; // CRITICAL on iPhone: prevents microphone feedback screech through speaker!

    state.micChunks = [];
    let capturing = false;
    processor.onaudioprocess = (ev) => {
      if (!capturing) return;
      state.micChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };

    source.connect(analyser);
    source.connect(processor);
    processor.connect(zeroGain);
    zeroGain.connect(ctx.destination);

    state._micNodes = { source, analyser, processor, zeroGain };
    state.micRecording = true;

    document.getElementById('recordMicBtnText').textContent = 'Stop & Evaluate';
    document.getElementById('recIndicator').classList.remove('hidden');
    const statusLbl = document.getElementById('recStatusLabel');

    if (document.getElementById('countInCheck').checked) {
      const spb = 60 / state.tempo;
      const now = ctx.currentTime + 0.08;
      for (let b = 0; b < 4; b++) playClick(ctx, now + b * spb, b === 0);
      statusLbl.textContent = 'Count-in: 1, 2, 3, 4...';
      await new Promise((r) => setTimeout(r, Math.round(4 * spb * 1000)));
      if (!state.micRecording) return;
    }

    capturing = true;
    state.micStartMs = performance.now();
    statusLbl.textContent = 'Listening to your piano...';

    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(analyser.frequencyBinCount);
    const tick = () => {
      if (!state.micRecording) return;
      analyser.getFloatTimeDomainData(timeBuf);
      analyser.getFloatFrequencyData(freqBuf);
      drawLiveWave(timeBuf);
      const live = detectLivePitchFromSpectrum(freqBuf, ctx.sampleRate, analyser.fftSize);
      document.getElementById('livePitchReadout').textContent = live
        ? `Note: ${live.name} (${Math.round(midiToFreq(live.midi))} Hz)`
        : 'Note: —';
      const sec = (performance.now() - state.micStartMs) / 1000;
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = (sec % 60).toFixed(1).padStart(4, '0');
      document.getElementById('recTimerLabel').textContent = `${mm}:${ss}`;
      state.micRaf = requestAnimationFrame(tick);
    };
    tick();
  } catch (err) {
    errEl.textContent = `Could not access microphone (${err.message}). Allow Microphone permission in Safari/Chrome Settings or upload an audio file.`;
    errEl.classList.remove('hidden');
  }
}

function stopMicRecording() {
  state.micRecording = false;
  cancelAnimationFrame(state.micRaf);
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
  if (state._micNodes) {
    try {
      state._micNodes.source.disconnect();
      state._micNodes.processor.disconnect();
      state._micNodes.zeroGain.disconnect();
    } catch (_) {}
  }
  if (state.micStream) {
    state.micStream.getTracks().forEach((t) => t.stop());
    state.micStream = null;
  }
  document.getElementById('recordMicBtnText').textContent = 'Start Listening';
  document.getElementById('recIndicator').classList.add('hidden');
  document.getElementById('recStatusLabel').textContent = 'Recording analyzed';
  drawLiveWave(null);

  const totalLen = state.micChunks.reduce((s, a) => s + a.length, 0);
  if (totalLen > 0) {
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const ch of state.micChunks) { merged.set(ch, offset); offset += ch.length; }
    ingestAudioPCM(merged, state.audioCtx ? state.audioCtx.sampleRate : 44100, 'Microphone Recording');
  }
}

/* =========================================================================
 * MULTI-TOUCH VIRTUAL PIANO (C4 - C6)
 * ========================================================================= */
const KEY_MAP = {
  a: 60, w: 61, s: 62, e: 63, d: 64, f: 65, t: 66, g: 67, y: 68, h: 69, u: 70, j: 71,
  k: 72, o: 73, l: 74, p: 75, ';': 76,
};

function buildVirtualPiano() {
  const wrap = document.getElementById('virtualPianoContainer');
  wrap.innerHTML = '';
  const whiteMidis = [60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79, 81, 83, 84];
  const hasSharp = new Set([60, 62, 65, 67, 69, 72, 74, 77, 79, 81]);
  const reverseKey = {};
  for (const [k, m] of Object.entries(KEY_MAP)) reverseKey[m] = k.toUpperCase();

  const pressNote = (midi, el) => {
    el.classList.add('active');
    playSinglePianoTone(midi, 0.55);
    if (state.virtualRecording) {
      const nowSec = (performance.now() - state.virtualStartMs) / 1000;
      state.virtualActiveNotes.set(midi, nowSec);
    }
  };
  const releaseNote = (midi, el) => {
    el.classList.remove('active');
    if (state.virtualRecording && state.virtualActiveNotes.has(midi)) {
      const startSec = state.virtualActiveNotes.get(midi);
      state.virtualActiveNotes.delete(midi);
      const dur = Math.max(0.22, (performance.now() - state.virtualStartMs) / 1000 - startSec);
      state.virtualRecordedNotes.push({ midi, startSec, durationSec: dur });
    }
  };

  for (const wm of whiteMidis) {
    const wEl = document.createElement('div');
    wEl.className = 'piano-key-white';
    wEl.dataset.midi = wm;
    wEl.innerHTML = `<span>${midiToNoteName(wm)}</span>${reverseKey[wm] ? `<span style="font-size:10px;opacity:0.55">${reverseKey[wm]}</span>` : ''}`;
    wEl.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); pressNote(wm, wEl); });
    wEl.addEventListener('pointerup', () => releaseNote(wm, wEl));
    wEl.addEventListener('pointercancel', () => releaseNote(wm, wEl));
    wEl.addEventListener('pointerleave', () => { if (wEl.classList.contains('active')) releaseNote(wm, wEl); });

    if (hasSharp.has(wm)) {
      const bm = wm + 1;
      const bEl = document.createElement('div');
      bEl.className = 'piano-key-black';
      bEl.dataset.midi = bm;
      bEl.textContent = reverseKey[bm] || '';
      bEl.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); pressNote(bm, bEl); });
      bEl.addEventListener('pointerup', (e) => { e.stopPropagation(); releaseNote(bm, bEl); });
      bEl.addEventListener('pointercancel', (e) => { e.stopPropagation(); releaseNote(bm, bEl); });
      bEl.addEventListener('pointerleave', () => { if (bEl.classList.contains('active')) releaseNote(bm, bEl); });
      wEl.appendChild(bEl);
    }
    wrap.appendChild(wEl);
  }

  window.addEventListener('keydown', (e) => {
    if (e.repeat || ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
    const m = KEY_MAP[e.key.toLowerCase()];
    if (m !== undefined) {
      const el = wrap.querySelector(`[data-midi="${m}"]`);
      if (el) pressNote(m, el);
    }
  });
  window.addEventListener('keyup', (e) => {
    const m = KEY_MAP[e.key.toLowerCase()];
    if (m !== undefined) {
      const el = wrap.querySelector(`[data-midi="${m}"]`);
      if (el) releaseNote(m, el);
    }
  });
}

function simulateTestTake(mode) {
  if (!state.scoreNotes.length) { switchStep(1); return; }
  const baseTempo = mode === 'fast' ? Math.round(state.tempo * 1.22) : state.tempo;
  const spb = 60 / baseTempo;
  const timed = [];
  let drift = 0;

  for (let i = 0; i < state.scoreNotes.length; i++) {
    const n = state.scoreNotes[i];
    if (mode === 'mistakes' && i === Math.floor(state.scoreNotes.length * 0.5)) continue;
    if (mode === 'mistakes' && i === Math.floor(state.scoreNotes.length * 0.72)) drift += 0.36;
    let midi = n.midi;
    if (mode === 'mistakes' && i === Math.min(2, state.scoreNotes.length - 1)) midi += 1;
    const jitter = mode === 'accurate' ? ((i % 3) - 1) * 0.012 : 0;
    timed.push({
      midi,
      startSec: 0.25 + n.startBeat * spb + drift + jitter,
      durationSec: Math.max(0.14, n.durationBeats * spb * 0.84),
    });
  }
  if (mode === 'mistakes' && timed.length) {
    const last = timed[timed.length - 1];
    timed.push({ midi: last.midi + 2, startSec: last.startSec + last.durationSec + 0.32, durationSec: 0.4 });
  }

  const pcm = synthesizePianoPCM(timed, 44100);
  const labels = {
    accurate: 'Simulated Accurate Piano Take',
    mistakes: 'Simulated Mistakes Piano Take',
    fast: `Simulated Fast Take (${baseTempo} BPM)`,
  };
  ingestAudioPCM(pcm, 44100, labels[mode]);
}

/* =========================================================================
 * WIRE UP EVENTS, IOS INSTALL BANNER & SERVICE WORKER
 * ========================================================================= */
function init() {
  document.querySelectorAll('.step-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchStep(Number(btn.dataset.step)));
  });

  document.getElementById('sheetFileInput').addEventListener('change', (e) => loadUploadedPhoto(e.target.files[0]));
  document.getElementById('sheetCameraInput').addEventListener('change', (e) => loadUploadedPhoto(e.target.files[0]));

  const photoDrop = document.getElementById('photoDropZone');
  photoDrop.addEventListener('dragover', (e) => { e.preventDefault(); photoDrop.classList.add('drop-active'); });
  photoDrop.addEventListener('dragleave', () => photoDrop.classList.remove('drop-active'));
  photoDrop.addEventListener('drop', (e) => {
    e.preventDefault(); photoDrop.classList.remove('drop-active');
    if (e.dataTransfer.files[0]) loadUploadedPhoto(e.dataTransfer.files[0]);
  });

  document.querySelectorAll('.sample-btn').forEach((btn) => {
    btn.addEventListener('click', () => loadSamplePhoto(btn.dataset.sample));
  });

  document.getElementById('toggleOmrOverlay').addEventListener('change', drawPhotoOverlay);
  document.getElementById('clefSelect').addEventListener('change', (e) => { state.clef = e.target.value; runOmrOnCurrentCanvas(); });
  document.getElementById('keySigSelect').addEventListener('change', (e) => { state.keySig = e.target.value; runOmrOnCurrentCanvas(); });
  document.getElementById('timeSigSelect').addEventListener('change', (e) => {
    state.timeSig = e.target.value.split('/').map(Number);
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    renderReferenceScore();
  });
  document.getElementById('bpmSlider').addEventListener('input', (e) => {
    state.tempo = Number(e.target.value);
    document.getElementById('bpmValue').textContent = state.tempo;
  });
  document.getElementById('strictnessSelect').addEventListener('change', (e) => {
    state.strictness = e.target.value;
    if (state.evaluation) runEvaluation(false);
  });

  document.getElementById('rescanBtn').addEventListener('click', runOmrOnCurrentCanvas);
  document.getElementById('playRefScoreBtn').addEventListener('click', playReferenceScore);
  document.getElementById('playRefWhileStep2').addEventListener('click', playReferenceScore);
  document.getElementById('goToStep2Btn').addEventListener('click', () => switchStep(2));

  document.getElementById('refScoreCanvas').addEventListener('click', (e) => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (canvas.width / rect.width);
    const y = (e.clientY - rect.top) * (canvas.height / rect.height);
    const hit = (canvas._hitAreas || []).find((h) => Math.hypot(h.cx - x, h.cy - y) <= h.r);
    if (hit) {
      state.selectedNoteIdx = hit.idx;
      playSinglePianoTone(state.scoreNotes[hit.idx].midi, 0.45);
      renderReferenceScore();
    }
  });

  document.getElementById('annotatedScoreCanvas').addEventListener('click', (e) => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (canvas.width / rect.width);
    const y = (e.clientY - rect.top) * (canvas.height / rect.height);
    const hit = (canvas._hitAreas || []).find((h) => Math.hypot(h.cx - x, h.cy - y) <= h.r);
    if (hit && state.scoreNotes[hit.idx]) playSinglePianoTone(state.scoreNotes[hit.idx].midi, 0.45);
  });

  document.getElementById('editPitchUp').addEventListener('click', () => {
    if (state.selectedNoteIdx < 0) return;
    state.scoreNotes[state.selectedNoteIdx].midi = clamp(state.scoreNotes[state.selectedNoteIdx].midi + 1, 36, 96);
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    playSinglePianoTone(state.scoreNotes[state.selectedNoteIdx].midi, 0.4);
    renderReferenceScore();
  });
  document.getElementById('editPitchDown').addEventListener('click', () => {
    if (state.selectedNoteIdx < 0) return;
    state.scoreNotes[state.selectedNoteIdx].midi = clamp(state.scoreNotes[state.selectedNoteIdx].midi - 1, 36, 96);
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    playSinglePianoTone(state.scoreNotes[state.selectedNoteIdx].midi, 0.4);
    renderReferenceScore();
  });
  document.getElementById('editDurationSelect').addEventListener('change', (e) => {
    if (state.selectedNoteIdx < 0) return;
    state.scoreNotes[state.selectedNoteIdx].durationBeats = Number(e.target.value);
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    renderReferenceScore();
  });
  document.getElementById('editDeleteNote').addEventListener('click', () => {
    if (state.selectedNoteIdx < 0) return;
    state.scoreNotes.splice(state.selectedNoteIdx, 1);
    state.selectedNoteIdx = -1;
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    renderReferenceScore();
  });
  document.getElementById('addNoteBtn').addEventListener('click', () => {
    const last = state.scoreNotes[state.scoreNotes.length - 1];
    state.scoreNotes.push({ midi: last ? last.midi : 60, durationBeats: 1 });
    state.scoreNotes = recomputeTimeline(state.scoreNotes, state.timeSig);
    state.selectedNoteIdx = state.scoreNotes.length - 1;
    playSinglePianoTone(state.scoreNotes[state.selectedNoteIdx].midi, 0.4);
    renderReferenceScore();
  });

  document.getElementById('recordMicBtn').addEventListener('click', toggleMicRecording);

  document.getElementById('audioFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const ctx = ensureAudioCtx();
      const ab = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab);
      const mono = new Float32Array(decoded.length);
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        const data = decoded.getChannelData(ch);
        for (let i = 0; i < decoded.length; i++) mono[i] += data[i] / decoded.numberOfChannels;
      }
      ingestAudioPCM(mono, decoded.sampleRate, `Audio File: ${file.name}`);
    } catch (err) {
      document.getElementById('micErrorMsg').textContent = `Could not decode audio file: ${err.message}`;
      document.getElementById('micErrorMsg').classList.remove('hidden');
    }
  });

  document.querySelectorAll('.sim-audio-btn').forEach((btn) => {
    btn.addEventListener('click', () => simulateTestTake(btn.dataset.sim));
  });

  document.getElementById('recordVirtualBtn').addEventListener('click', () => {
    ensureAudioCtx();
    state.virtualRecording = true;
    state.virtualStartMs = performance.now();
    state.virtualRecordedNotes = [];
    state.virtualActiveNotes.clear();
    document.getElementById('recordVirtualBtn').classList.add('hidden');
    document.getElementById('finishVirtualBtn').classList.remove('hidden');
  });
  document.getElementById('finishVirtualBtn').addEventListener('click', () => {
    state.virtualRecording = false;
    document.getElementById('recordVirtualBtn').classList.remove('hidden');
    document.getElementById('finishVirtualBtn').classList.add('hidden');
    if (state.virtualRecordedNotes.length) {
      const pcm = synthesizePianoPCM(state.virtualRecordedNotes, 44100);
      ingestAudioPCM(pcm, 44100, 'Interactive Keyboard Take');
    }
  });

  document.getElementById('playCapturedAudioBtn').addEventListener('click', () => playPCMBuffer(state.capturedPcm, state.capturedSampleRate));
  document.getElementById('replayRecordingReportBtn').addEventListener('click', () => playPCMBuffer(state.capturedPcm, state.capturedSampleRate));
  document.getElementById('evaluateNowBtn').addEventListener('click', () => switchStep(3));
  document.getElementById('retryStep2Btn').addEventListener('click', () => switchStep(2));

  document.getElementById('filterAllBtn').addEventListener('click', () => {
    state.breakdownFilter = 'all';
    document.getElementById('filterAllBtn').className = 'btn btn-sm btn-primary';
    document.getElementById('filterMistakesBtn').className = 'btn btn-sm btn-ghost';
    renderBreakdownTable();
  });
  document.getElementById('filterMistakesBtn').addEventListener('click', () => {
    state.breakdownFilter = 'mistakes';
    document.getElementById('filterMistakesBtn').className = 'btn btn-sm btn-primary';
    document.getElementById('filterAllBtn').className = 'btn btn-sm btn-ghost';
    renderBreakdownTable();
  });

  // iOS Home Screen install tip (shown only on iPhone/iPad when running inside browser tab)
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const iosBanner = document.getElementById('iosInstallBanner');
  if (isIOS && !isStandalone && !localStorage.getItem('drona_hide_ios_tip')) {
    iosBanner.classList.remove('hidden');
  }
  document.getElementById('dismissIosBanner').addEventListener('click', () => {
    iosBanner.classList.add('hidden');
    try { localStorage.setItem('drona_hide_ios_tip', '1'); } catch (_) {}
  });

  // Sync canvases automatically if iPhone switches Light <-> Dark mode
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      drawPhotoOverlay();
      renderReferenceScore();
      drawLiveWave(null);
      if (state.evaluation) renderEvaluationReport();
    });
  }

  // Register offline Service Worker
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Step 1 Mode Switcher (Photo vs Song Link -> Sheet)
  const switchSourceMode = (mode) => {
    state.sourceMode = mode;
    const isPhoto = mode === 'photo';
    document.getElementById('sourcePhotoPane').classList.toggle('hidden', !isPhoto);
    document.getElementById('sourceSongLinkPane').classList.toggle('hidden', isPhoto);
    document.getElementById('modePhotoTab').classList.toggle('active', isPhoto);
    document.getElementById('modePhotoTab').setAttribute('aria-selected', String(isPhoto));
    document.getElementById('modeSongLinkTab').classList.toggle('active', !isPhoto);
    document.getElementById('modeSongLinkTab').setAttribute('aria-selected', String(!isPhoto));
  };

  document.getElementById('modePhotoTab').addEventListener('click', () => switchSourceMode('photo'));
  document.getElementById('modeSongLinkTab').addEventListener('click', () => switchSourceMode('song'));

  document.getElementById('warnTrySongLinkBtn').addEventListener('click', () => switchSourceMode('song'));
  document.getElementById('warnAddNoteBtn').addEventListener('click', () => {
    document.getElementById('addNoteBtn').click();
    document.getElementById('omrWarningBanner').classList.add('hidden');
  });
  document.getElementById('step2BackToSheetBtn').addEventListener('click', () => switchStep(1));
  document.getElementById('turnRecordingToSheetBtn').addEventListener('click', () => {
    if (!state.capturedPcm || !state.capturedPcm.length) return;
    switchStep(1);
    switchSourceMode('song');
    transcribePCMAndApply(state.capturedPcm, state.capturedSampleRate, 'My Recorded Performance', 'Generated from your recording');
  });

  const setSongStatus = (msg) => {
    document.getElementById('songLinkStatus').textContent = msg;
  };

  const applyGeneratedScore = ({ title, subtitle, clef, keySig, timeSig, tempo, notes }) => {
    state.clef = clef || 'treble';
    state.keySig = keySig || 'C';
    state.timeSig = timeSig ? [...timeSig] : [4, 4];
    state.tempo = tempo || 104;
    state.scoreNotes = notes;
    state.selectedNoteIdx = -1;
    state.generatedMeta = { title, subtitle, clef: state.clef, keySig: state.keySig, timeSig: state.timeSig, tempo: state.tempo };
    const wb = document.getElementById('omrWarningBanner');
    if (wb) wb.classList.add('hidden');
    const sb = document.getElementById('step2NoNotesBanner');
    if (sb) sb.classList.add('hidden');

    document.getElementById('clefSelect').value = state.clef;
    document.getElementById('keySigSelect').value = state.keySig;
    document.getElementById('timeSigSelect').value = `${state.timeSig[0]}/${state.timeSig[1]}`;
    document.getElementById('bpmSlider').value = state.tempo;
    document.getElementById('bpmValue').textContent = state.tempo;

    const canvas = document.getElementById('generatedSheetCanvas');
    renderEngravedSheetPage(canvas, state.scoreNotes, state.generatedMeta);
    document.getElementById('generatedSheetWrap').classList.remove('hidden');
    document.getElementById('generatedSheetSummary').textContent =
      `${title} — ${notes.length} notes • Key of ${state.keySig} • ${state.tempo} BPM`;

    renderReferenceScore();
  };

  const transcribePCMAndApply = (pcm, sampleRate, title, subtitle) => {
    const melodyOnly = document.getElementById('melodyOnlyCheck').checked;
    const res = transcribeAudioToScore(pcm, sampleRate, {
      title,
      melodyOnly,
      timeSig: state.timeSig,
    });
    if (!res.success) {
      setSongStatus(res.error || 'Could not detect clear musical notes in this audio.');
      return false;
    }
    applyGeneratedScore({
      title: res.title,
      subtitle: subtitle || `Transcribed from audio (${res.durationSec.toFixed(1)}s)`,
      clef: res.clef,
      keySig: res.keySig,
      timeSig: res.timeSig,
      tempo: res.tempo,
      notes: res.notes,
    });
    setSongStatus(`Generated sheet music for "${res.title}" (${res.notes.length} notes, ~${res.tempo} BPM, Key of ${res.keySig}).`);
    return true;
  };

  const fetchAndTranscribeAudioUrl = async (audioUrl, title, subtitle) => {
    setSongStatus(`Downloading & transcribing audio for "${title}"...`);
    try {
      const resp = await fetch(audioUrl, { mode: 'cors' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ab = await resp.arrayBuffer();
      const ctx = ensureAudioCtx();
      const decoded = await ctx.decodeAudioData(ab);
      const mono = new Float32Array(decoded.length);
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        const d = decoded.getChannelData(ch);
        for (let i = 0; i < decoded.length; i++) mono[i] += d[i] / decoded.numberOfChannels;
      }
      return transcribePCMAndApply(mono, decoded.sampleRate, title, subtitle);
    } catch (err) {
      setSongStatus(
        `Could not download audio directly from this link (${err.message} — streaming sites restrict direct browser audio downloads). Play the song nearby and tap "Listen to Song (Mic)" or upload an audio clip below!`
      );
      return false;
    }
  };

  const renderSongMatches = (tracks) => {
    const wrap = document.getElementById('songMatchesWrap');
    const list = document.getElementById('songMatchesList');
    if (!tracks || !tracks.length) {
      wrap.classList.add('hidden');
      list.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    list.innerHTML = '';
    for (const tr of tracks.slice(0, 4)) {
      const row = document.createElement('div');
      row.className = 'song-match-item';
      const info = document.createElement('div');
      info.style.minWidth = '0';
      info.innerHTML = `<div style="font-weight:600;font-size:0.84rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${tr.trackName}</div><div class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${tr.artistName}</div>`;
      const btn = document.createElement('button');
      btn.className = 'btn btn-sm btn-primary';
      btn.textContent = 'Transcribe';
      btn.addEventListener('click', () => {
        fetchAndTranscribeAudioUrl(tr.previewUrl, tr.trackName, `${tr.artistName} (30s preview transcription)`);
      });
      row.appendChild(info);
      row.appendChild(btn);
      list.appendChild(row);
    }
  };

  const resolveSongLink = async (rawInput) => {
    const parsed = parseSongLink(rawInput);
    renderSongMatches([]);
    if (parsed.kind === 'empty') {
      setSongStatus('Paste a song link or type a song title first.');
      return;
    }

    // 1. Direct MP3/WAV/M4A/OGG link -> fetch & transcribe directly!
    if (parsed.kind === 'direct_audio') {
      await fetchAndTranscribeAudioUrl(parsed.url, parsed.title, `Transcribed from ${parsed.host}`);
      return;
    }

    // 2. Check curated piano arrangements immediately if plain title matches
    if (parsed.kind === 'search') {
      const curated = matchCuratedSong(parsed.query);
      if (curated) {
        applyGeneratedScore({
          title: curated.title,
          subtitle: curated.composer || 'Piano Arrangement',
          clef: curated.clef,
          keySig: curated.keySig,
          timeSig: curated.timeSig,
          tempo: curated.tempo,
          notes: curated.scoreNotes,
        });
        setSongStatus(`Generated engraved piano sheet music for "${curated.title}".`);
        return;
      }
    }

    // 3. Resolve streaming link metadata (YouTube / Spotify / SoundCloud / Apple Music)
    let resolvedTitle = parsed.query || parsed.titleHint || '';
    if (['youtube', 'spotify', 'soundcloud', 'web_url'].includes(parsed.kind)) {
      setSongStatus(`Looking up song info from ${parsed.host}...`);
      try {
        const oembedResp = await fetch(`https://noembed.com/embed?url=${encodeURIComponent(parsed.url)}`);
        if (oembedResp.ok) {
          const meta = await oembedResp.json();
          if (meta && meta.title) {
            resolvedTitle = meta.author_name && !meta.title.toLowerCase().includes(meta.author_name.toLowerCase())
              ? `${meta.title} ${meta.author_name}`
              : meta.title;
          }
        }
      } catch (_) {}
    }

    // Check curated piano arrangement against resolved link title!
    if (resolvedTitle) {
      const curated = matchCuratedSong(resolvedTitle);
      if (curated) {
        applyGeneratedScore({
          title: curated.title,
          subtitle: `${curated.composer || 'Piano Arrangement'} • Matched from link`,
          clef: curated.clef,
          keySig: curated.keySig,
          timeSig: curated.timeSig,
          tempo: curated.tempo,
          notes: curated.scoreNotes,
        });
        setSongStatus(`Matched "${curated.title}" from your link and generated piano sheet music!`);
        return;
      }
    }

    // 4. Search public Apple iTunes catalog for a matching 30-second audio preview to transcribe
    const searchTerm = resolvedTitle || parsed.trackId || '';
    if (searchTerm) {
      setSongStatus(`Searching audio previews for "${searchTerm}"...`);
      try {
        const itunesUrl = parsed.kind === 'apple_music' && parsed.trackId && /^\d+$/.test(parsed.trackId)
          ? `https://itunes.apple.com/lookup?id=${encodeURIComponent(parsed.trackId)}`
          : `https://itunes.apple.com/search?term=${encodeURIComponent(searchTerm)}&media=music&entity=song&limit=5`;
        const resp = await fetch(itunesUrl);
        if (resp.ok) {
          const json = await resp.json();
          const tracks = (json.results || []).filter((r) => r.previewUrl && r.trackName);
          if (tracks.length > 0) {
            renderSongMatches(tracks);
            setSongStatus(`Found "${tracks[0].trackName}" by ${tracks[0].artistName}. Transcribing 30s preview...`);
            await fetchAndTranscribeAudioUrl(
              tracks[0].previewUrl,
              tracks[0].trackName,
              `${tracks[0].artistName} (30s preview transcription)`
            );
            return;
          }
        }
      } catch (_) {}
    }

    setSongStatus(
      resolvedTitle
        ? `Identified "${resolvedTitle}", but direct audio couldn't be fetched from ${parsed.host || 'that link'}. Tap "Listen to Song (Mic)" while playing it nearby, or upload an audio clip below to generate sheet music!`
        : `Streaming sites like ${parsed.host || 'this link'} block direct browser audio extraction. Tap "Listen to Song (Mic)" while playing the song nearby, or upload an MP3/M4A/WAV clip below!`
    );
  };

  document.getElementById('generateSheetBtn').addEventListener('click', () => {
    resolveSongLink(document.getElementById('songLinkInput').value);
  });
  document.getElementById('songLinkInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      resolveSongLink(e.target.value);
    }
  });
  document.querySelectorAll('.song-preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('songLinkInput').value = btn.dataset.songPreset;
      resolveSongLink(btn.dataset.songPreset);
    });
  });

  // One-tap real audio-to-sheet transcription demo (works 100% offline!)
  document.getElementById('demoTranscribeBtn').addEventListener('click', () => {
    const piece = PIECES_BY_ID.minuet_g;
    const notes = buildScoreNotes(piece);
    const spb = 60 / piece.tempo;
    const pcm = synthesizePianoPCM(
      notes.map((n) => ({ midi: n.midi, startSec: 0.2 + n.startBeat * spb, durationSec: n.durationBeats * spb * 0.85 })),
      44100
    );
    document.getElementById('songLinkInput').value = 'https://demo.drona/audio/minuet_in_g.wav';
    transcribePCMAndApply(pcm, 44100, 'Minuet in G (Audio Transcription)', 'Transcribed live from WAV audio via FFT');
  });

  // Upload any song audio file -> generate Sheet Music
  document.getElementById('songAudioFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setSongStatus(`Decoding & transcribing "${file.name}" into sheet music...`);
    try {
      const ctx = ensureAudioCtx();
      const ab = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab);
      const mono = new Float32Array(decoded.length);
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        const d = decoded.getChannelData(ch);
        for (let i = 0; i < decoded.length; i++) mono[i] += d[i] / decoded.numberOfChannels;
      }
      const cleanTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
      transcribePCMAndApply(mono, decoded.sampleRate, cleanTitle, `Transcribed from ${file.name}`);
    } catch (err) {
      setSongStatus(`Could not decode audio file: ${err.message}`);
    }
  });

  // Listen to a song playing nearby via iPhone Mic -> generate Sheet Music
  document.getElementById('listenSongMicBtn').addEventListener('click', async () => {
    const label = document.getElementById('listenSongMicText');
    if (state.songMicRecording) {
      state.songMicRecording = false;
      label.textContent = 'Listen to Song (Mic)';
      if (state.songMicNodes) {
        try {
          state.songMicNodes.source.disconnect();
          state.songMicNodes.processor.disconnect();
          state.songMicNodes.zeroGain.disconnect();
        } catch (_) {}
      }
      if (state.songMicStream) {
        state.songMicStream.getTracks().forEach((t) => t.stop());
        state.songMicStream = null;
      }
      const total = state.songMicChunks.reduce((s, a) => s + a.length, 0);
      if (total > 0) {
        const merged = new Float32Array(total);
        let off = 0;
        for (const ch of state.songMicChunks) { merged.set(ch, off); off += ch.length; }
        const titleInput = document.getElementById('songLinkInput').value.trim();
        const title = titleInput && !/^https?:\/\//i.test(titleInput) ? titleInput : 'Song Captured via Mic';
        transcribePCMAndApply(merged, state.audioCtx ? state.audioCtx.sampleRate : 44100, title, 'Transcribed live from nearby audio');
      } else {
        setSongStatus('No audio captured. Try holding your iPhone closer to the speaker.');
      }
      return;
    }

    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setSongStatus('Microphone requires HTTPS in iPhone Safari or Chrome.');
      return;
    }

    try {
      const ctx = ensureAudioCtx();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      state.songMicStream = stream;
      state.songMicChunks = [];
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const zeroGain = ctx.createGain();
      zeroGain.gain.value = 0;
      processor.onaudioprocess = (ev) => {
        if (state.songMicRecording) state.songMicChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(ctx.destination);
      state.songMicNodes = { source, processor, zeroGain };
      state.songMicRecording = true;
      label.textContent = 'Stop & Generate Sheet';
      setSongStatus('Listening to song... Play 5–25 seconds of the melody, then tap "Stop & Generate Sheet".');
    } catch (err) {
      setSongStatus(`Microphone unavailable: ${err.message}`);
    }
  });

  // Download generated sheet music PNG
  document.getElementById('downloadSheetPngBtn').addEventListener('click', () => {
    const canvas = document.getElementById('generatedSheetCanvas');
    if (!canvas || !state.scoreNotes.length) return;
    const link = document.createElement('a');
    const slug = (state.generatedMeta?.title || 'drona-sheet-music')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    link.download = `${slug || 'drona-sheet'}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  });

  document.getElementById('practiceGeneratedBtn').addEventListener('click', () => switchStep(2));

  buildVirtualPiano();
  loadSamplePhoto('twinkle');
}

init();
