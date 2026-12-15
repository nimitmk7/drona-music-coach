/**
 * Song Link Parser, Automatic Audio-to-Sheet-Music Transcriber,
 * Krumhansl-Schmuckler Key Estimator, and Multi-System Sheet Music Engraver.
 */

import {
  KEY_SIGNATURES,
  SAMPLE_PIECES,
  buildScoreNotes,
  midiToNoteName,
  midiToStaffPosition,
  noteNameToMidi,
} from './musicTheory.js';
import { analyzePianoAudio } from './audioDsp.js';

// Krumhansl-Schmuckler major key pitch-class profiles (C=0 .. B=11)
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KEY_ROOT_PC = { C: 0, G: 7, D: 2, A: 9, F: 5, Bb: 10, Eb: 3 };

// Curated piano arrangements for popular songs when a streaming link matches by title
export const CURATED_SONGS = [
  ...SAMPLE_PIECES.map((p) => ({
    ...p,
    keywords: [p.title.toLowerCase(), p.id.replace(/_/g, ' ')],
  })),
  {
    id: 'fur_elise',
    title: 'Für Elise (Opening)',
    composer: 'L. van Beethoven',
    clef: 'treble',
    keySig: 'C',
    timeSig: [3, 4],
    tempo: 112,
    keywords: ['fur elise', 'für elise', 'beethoven elise', 'bagatelle'],
    notes: [
      { name: 'E5', beats: 0.5 }, { name: 'D#5', beats: 0.5 }, { name: 'E5', beats: 0.5 }, { name: 'D#5', beats: 0.5 },
      { name: 'E5', beats: 0.5 }, { name: 'B4', beats: 0.5 }, { name: 'D5', beats: 0.5 }, { name: 'C5', beats: 0.5 },
      { name: 'A4', beats: 1 }, { name: 'C4', beats: 0.5 }, { name: 'E4', beats: 0.5 }, { name: 'A4', beats: 0.5 },
      { name: 'B4', beats: 1 }, { name: 'E4', beats: 0.5 }, { name: 'G#4', beats: 0.5 }, { name: 'B4', beats: 0.5 },
      { name: 'C5', beats: 1 },
    ],
  },
  {
    id: 'happy_birthday',
    title: 'Happy Birthday',
    composer: 'Traditional',
    clef: 'treble',
    keySig: 'C',
    timeSig: [3, 4],
    tempo: 100,
    keywords: ['happy birthday', 'birthday song'],
    notes: [
      { name: 'G4', beats: 0.5 }, { name: 'G4', beats: 0.5 }, { name: 'A4', beats: 1 }, { name: 'G4', beats: 1 },
      { name: 'C5', beats: 1 }, { name: 'B4', beats: 2 },
      { name: 'G4', beats: 0.5 }, { name: 'G4', beats: 0.5 }, { name: 'A4', beats: 1 }, { name: 'G4', beats: 1 },
      { name: 'D5', beats: 1 }, { name: 'C5', beats: 2 },
    ],
  },
  {
    id: 'canon_in_d',
    title: 'Canon in D (Melody)',
    composer: 'J. Pachelbel',
    clef: 'treble',
    keySig: 'D',
    timeSig: [4, 4],
    tempo: 88,
    keywords: ['canon in d', 'pachelbel', 'canon'],
    notes: [
      { name: 'F#5', beats: 2 }, { name: 'E5', beats: 2 },
      { name: 'D5', beats: 2 }, { name: 'C#5', beats: 2 },
      { name: 'B4', beats: 2 }, { name: 'A4', beats: 2 },
      { name: 'B4', beats: 2 }, { name: 'C#5', beats: 2 },
      { name: 'D5', beats: 1 }, { name: 'F#5', beats: 1 }, { name: 'A5', beats: 1 }, { name: 'G5', beats: 1 },
      { name: 'F#5', beats: 1 }, { name: 'D5', beats: 1 }, { name: 'F#5', beats: 1 }, { name: 'E5', beats: 1 },
    ],
  },
  {
    id: 'mary_lamb',
    title: 'Mary Had a Little Lamb',
    composer: 'Traditional',
    clef: 'treble',
    keySig: 'C',
    timeSig: [4, 4],
    tempo: 112,
    keywords: ['mary had a little lamb', 'little lamb'],
    notes: [
      { name: 'E4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'C4', beats: 1 }, { name: 'D4', beats: 1 },
      { name: 'E4', beats: 1 }, { name: 'E4', beats: 1 }, { name: 'E4', beats: 2 },
      { name: 'D4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'D4', beats: 2 },
      { name: 'E4', beats: 1 }, { name: 'G4', beats: 1 }, { name: 'G4', beats: 2 },
    ],
  },
];

/**
 * Parse a user-entered song link or query string.
 */
export function parseSongLink(rawInput) {
  const input = String(rawInput || '').trim();
  if (!input) return { kind: 'empty', raw: '' };

  const isUrl = /^https?:\/\//i.test(input);
  if (!isUrl) {
    return { kind: 'search', raw: input, query: input };
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    return { kind: 'search', raw: input, query: input };
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const path = parsed.pathname.toLowerCase();

  // Direct audio file URLs (.mp3, .wav, .m4a, .ogg, .aac, .flac, .webm)
  if (/\.(mp3|wav|m4a|ogg|aac|flac|webm|opus)(\?.*)?$/i.test(path)) {
    const fileName = decodeURIComponent(parsed.pathname.split('/').pop() || 'Audio Track')
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    return { kind: 'direct_audio', url: input, title: fileName || 'Song from Link', host };
  }

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be' || host === 'music.youtube.com') {
    let videoId = parsed.searchParams.get('v');
    if (!videoId && host === 'youtu.be') videoId = parsed.pathname.slice(1).split('/')[0];
    if (!videoId && path.startsWith('/shorts/')) videoId = parsed.pathname.split('/')[2];
    return { kind: 'youtube', url: input, videoId: videoId || null, host };
  }

  if (host.includes('spotify.com')) {
    const parts = parsed.pathname.split('/').filter(Boolean);
    const trackIdx = parts.indexOf('track');
    return { kind: 'spotify', url: input, trackId: trackIdx >= 0 ? parts[trackIdx + 1] : null, host };
  }

  if (host.includes('music.apple.com') || host.includes('itunes.apple.com')) {
    const segs = parsed.pathname.split('/').filter(Boolean);
    const slug = segs[segs.length - 2] && segs[segs.length - 2] !== 'album' ? segs[segs.length - 2] : '';
    const hint = decodeURIComponent(slug).replace(/-/g, ' ').trim();
    const trackId = parsed.searchParams.get('i') || segs[segs.length - 1] || null;
    return { kind: 'apple_music', url: input, trackId, titleHint: hint, host };
  }

  if (host.includes('soundcloud.com')) {
    const segs = parsed.pathname.split('/').filter(Boolean);
    const hint = segs.length >= 2 ? decodeURIComponent(segs[1]).replace(/-/g, ' ') : '';
    return { kind: 'soundcloud', url: input, titleHint: hint, host };
  }

  return { kind: 'web_url', url: input, host };
}

/**
 * Match a song title or query against our built-in curated piano arrangements.
 */
export function matchCuratedSong(text) {
  const norm = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return null;

  for (const song of CURATED_SONGS) {
    for (const kw of song.keywords) {
      const kNorm = kw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .trim();
      if (kNorm && (norm.includes(kNorm) || kNorm.includes(norm))) {
        return {
          ...song,
          scoreNotes: buildScoreNotes(song),
        };
      }
    }
  }
  return null;
}

/**
 * Estimate tempo (BPM in [60, 160]) from detected note onsets using IOI cluster scoring.
 */
export function estimateTempoFromNotes(notes) {
  if (!notes || notes.length < 3) return 100;

  // Deduplicate simultaneous chord onsets (within 65ms)
  const onsets = [];
  for (const n of notes) {
    if (!onsets.length || n.startSec - onsets[onsets.length - 1] > 0.065) {
      onsets.push(n.startSec);
    }
  }
  if (onsets.length < 3) return 100;

  // Collect consecutive inter-onset intervals
  const iois = [];
  for (let i = 1; i < onsets.length; i++) {
    const dt = onsets[i] - onsets[i - 1];
    if (dt >= 0.14 && dt <= 2.4) iois.push(dt);
  }
  if (!iois.length) return 100;

  // Score candidate tempos from 64 to 156 BPM (step 2 BPM)
  let bestBpm = 100;
  let bestScore = -1;
  for (let bpm = 64; bpm <= 156; bpm += 2) {
    const spb = 60 / bpm;
    let score = 0;
    for (const dt of iois) {
      // Check alignment to common note values: 0.5, 1, 2 beats
      const beats = dt / spb;
      const nearest = beats < 0.72 ? 0.5 : beats < 1.45 ? 1.0 : beats < 2.6 ? 2.0 : 4.0;
      const relErr = Math.abs(beats - nearest) / nearest;
      if (relErr < 0.16) {
        // Slightly prefer quarter-note pulse (nearest === 1) to prevent double-time/half-time octave errors
        const pulseBonus = nearest === 1.0 ? 1.18 : nearest === 0.5 ? 0.96 : 0.9;
        score += (1 - relErr / 0.16) * pulseBonus;
      }
    }
    // Gentle prior toward comfortable piano tempo ~96-116 BPM to break 2x ties cleanly
    const prior = 1 - Math.abs(bpm - 106) / 360;
    const total = score * prior;
    if (total > bestScore) {
      bestScore = total;
      bestBpm = bpm;
    }
  }
  return bestBpm;
}

/**
 * Estimate most likely key signature from detected notes using Krumhansl-Schmuckler profiles.
 */
export function detectKeySignature(notes) {
  if (!notes || notes.length < 3) return 'C';
  const pcWeights = new Float64Array(12);
  for (const n of notes) {
    const pc = ((Math.round(n.midi) % 12) + 12) % 12;
    pcWeights[pc] += Math.max(0.15, n.durationSec || 0.4) * (n.confidence || 0.8);
  }

  let bestKey = 'C';
  let bestCorr = -Infinity;
  const meanW = pcWeights.reduce((a, b) => a + b, 0) / 12;

  for (const [keyName, rootPc] of Object.entries(KEY_ROOT_PC)) {
    const rotated = Array.from({ length: 12 }, (_, pc) => MAJOR_PROFILE[(pc - rootPc + 12) % 12]);
    const meanP = rotated.reduce((a, b) => a + b, 0) / 12;
    let num = 0;
    let denW = 0;
    let denP = 0;
    for (let pc = 0; pc < 12; pc++) {
      const dw = pcWeights[pc] - meanW;
      const dp = rotated[pc] - meanP;
      num += dw * dp;
      denW += dw * dw;
      denP += dp * dp;
    }
    const corr = denW > 0 && denP > 0 ? num / Math.sqrt(denW * denP) : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestKey = keyName;
    }
  }
  return bestKey;
}

/**
 * Quantize a raw beat duration into standard engraved sheet music values (0.5, 1, 2, 4).
 */
function quantizeDuration(rawBeats) {
  if (rawBeats < 0.72) return 0.5;
  if (rawBeats < 1.48) return 1;
  if (rawBeats < 2.9) return 2;
  return 4;
}

/**
 * Transcribe a mono Float32Array PCM song recording into quantized Sheet Music!
 * @param {Float32Array} pcm
 * @param {number} sampleRate
 * @param {{ title?: string, maxDurationSec?: number, maxNotes?: number, melodyOnly?: boolean, timeSig?: [number,number] }} options
 */
export function transcribeAudioToScore(pcm, sampleRate, options = {}) {
  const maxDurationSec = options.maxDurationSec || 35;
  const maxNotes = options.maxNotes || 48;
  const melodyOnly = options.melodyOnly !== false; // default true for clean playable lead sheets
  const timeSig = options.timeSig || [4, 4];

  if (!pcm || pcm.length < sampleRate * 0.25) {
    return { success: false, error: 'Audio clip is too short to transcribe into sheet music.' };
  }

  // Cap clip length for crisp, responsive in-browser transcription on iPhone
  const maxSamples = Math.min(pcm.length, Math.floor(maxDurationSec * sampleRate));
  const slice = maxSamples < pcm.length ? pcm.subarray(0, maxSamples) : pcm;

  const dsp = analyzePianoAudio(slice, sampleRate, {
    maxPolyphony: melodyOnly ? 1 : 3,
    fftSize: 8192,
    hopSize: 1024,
  });

  if (dsp.error || !dsp.notes.length) {
    return { success: false, error: dsp.error || 'No clear musical notes detected in this audio.' };
  }

  const rawNotes = dsp.notes.slice(0, maxNotes);
  const tempo = options.tempo || estimateTempoFromNotes(rawNotes);
  const keySig = options.keySig || detectKeySignature(rawNotes);
  const preferFlat = (KEY_SIGNATURES[keySig] || KEY_SIGNATURES.C).preferFlat;

  // Choose Treble or Bass clef from median pitch
  const sortedMidis = rawNotes.map((n) => n.midi).sort((a, b) => a - b);
  const medianMidi = sortedMidis[Math.floor(sortedMidis.length / 2)];
  const clef = options.clef || (medianMidi < 57 ? 'bass' : 'treble');

  const spb = 60 / tempo;
  const tStart = rawNotes[0].startSec;

  // Group simultaneous notes (within 65ms) and quantize onto musical beat grid
  const groups = [];
  for (const n of rawNotes) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(n.startSec - last.startSec) < 0.065) {
      if (!last.notes.some((x) => x.midi === n.midi)) last.notes.push(n);
    } else {
      groups.push({ startSec: n.startSec, notes: [n] });
    }
  }

  const scoreNotes = [];
  let currentBeat = 0;
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g];
    const nextGrp = g + 1 < groups.length ? groups[g + 1] : null;
    const avgDurSec = grp.notes.reduce((s, n) => s + n.durationSec, 0) / grp.notes.length;
    const ioiSec = nextGrp ? nextGrp.startSec - grp.startSec : avgDurSec;
    // Use IOI when notes flow continuously, or note duration on phrase endings
    const effectiveSec = nextGrp && ioiSec < avgDurSec * 1.9 ? ioiSec : avgDurSec;
    const qBeats = quantizeDuration(effectiveSec / spb);

    // If melodyOnly, keep strongest/highest melodic note per onset
    const chosen = melodyOnly
      ? [grp.notes.reduce((best, cur) => (cur.confidence > best.confidence ? cur : best), grp.notes[0])]
      : grp.notes.sort((a, b) => a.midi - b.midi);

    for (const item of chosen) {
      scoreNotes.push({
        id: `tr-${scoreNotes.length}`,
        midi: item.midi,
        name: midiToNoteName(item.midi, preferFlat),
        startBeat: currentBeat,
        durationBeats: qBeats,
        measure: Math.floor(currentBeat / timeSig[0]) + 1,
        beatInMeasure: Number(((currentBeat % timeSig[0]) + 1).toFixed(2)),
      });
    }
    currentBeat += qBeats;
  }

  return {
    success: scoreNotes.length > 0,
    title: options.title || 'Transcribed Song',
    clef,
    keySig,
    timeSig,
    tempo,
    durationSec: dsp.durationSec,
    notes: scoreNotes,
    error: null,
  };
}

/**
 * Render a clean, high-resolution, multi-system engraved Sheet Music page onto a <canvas>
 * suitable for display, OMR scanning, or PNG download.
 */
export function renderEngravedSheetPage(canvas, scoreNotes, meta = {}) {
  const title = meta.title || 'Generated Sheet Music';
  const subtitle = meta.subtitle || '';
  const clef = meta.clef || 'treble';
  const keySig = meta.keySig || 'C';
  const timeSig = meta.timeSig || [4, 4];
  const tempo = meta.tempo || 100;

  const s = 14; // staff space px
  const width = 920;
  const notesPerRow = 12;
  const rows = [];
  for (let i = 0; i < Math.max(1, scoreNotes.length); i += notesPerRow) {
    rows.push(scoreNotes.slice(i, i + notesPerRow));
  }

  const headerH = 92;
  const rowH = 148;
  const height = headerH + rows.length * rowH + 36;

  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  // Crisp ivory music paper
  ctx.fillStyle = '#fcfbf7';
  ctx.fillRect(0, 0, width, height);

  // Title & tempo marking
  ctx.fillStyle = '#111827';
  ctx.font = '700 22px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText(title, width / 2, 38);

  if (subtitle) {
    ctx.fillStyle = '#4b5563';
    ctx.font = 'italic 13px Georgia, serif';
    ctx.fillText(subtitle, width / 2, 58);
  }

  ctx.fillStyle = '#1f2937';
  ctx.font = '600 13px sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`♩ = ${tempo} BPM  •  Key of ${keySig}  •  ${clef === 'treble' ? 'Treble Clef' : 'Bass Clef'}`, 44, 78);

  const staffLeft = 44;
  const staffRight = width - 44;

  for (let r = 0; r < rows.length; r++) {
    const rowNotes = rows[r];
    const topLineY = headerH + r * rowH + 36;
    const bottomLineY = topLineY + 4 * s;

    // 5 staff lines
    ctx.fillStyle = '#1f2937';
    for (let l = 0; l < 5; l++) {
      ctx.fillRect(staffLeft, topLineY + l * s - 0.75, staffRight - staffLeft, 1.5);
    }

    // Left barline
    ctx.fillRect(staffLeft, topLineY, 2, 4 * s);

    // Clef symbol label
    ctx.fillStyle = '#111827';
    ctx.font = '700 13px Georgia, serif';
    ctx.textAlign = 'left';
    ctx.fillText(clef === 'treble' ? 'G' : 'F', staffLeft + 10, topLineY + s * 2.5);
    if (r === 0) {
      ctx.font = '700 16px Georgia, serif';
      ctx.fillText(String(timeSig[0]), staffLeft + 34, topLineY + s * 1.7);
      ctx.fillText(String(timeSig[1]), staffLeft + 34, topLineY + s * 3.7);
    }

    const startX = staffLeft + (r === 0 ? 78 : 48);
    const stepX = (staffRight - startX - 28) / Math.max(1, rowNotes.length);
    const drawn = [];

    for (let i = 0; i < rowNotes.length; i++) {
      const n = rowNotes[i];
      const pos = midiToStaffPosition(n.midi, clef, keySig);
      const cx = startX + i * stepX + stepX * 0.35;
      const cy = bottomLineY - pos.step * (s / 2);

      // Barline on measure change
      if (i > 0 && n.measure !== rowNotes[i - 1].measure) {
        const bx = (drawn[i - 1].cx + cx) / 2;
        ctx.fillStyle = '#374151';
        ctx.fillRect(bx, topLineY, 1.5, 4 * s);
      }

      // Ledger lines
      ctx.fillStyle = '#1f2937';
      if (pos.step <= -2) {
        for (let st = -2; st >= pos.step; st -= 2) {
          ctx.fillRect(cx - 11, bottomLineY - st * (s / 2) - 0.75, 22, 1.5);
        }
      }
      if (pos.step >= 10) {
        for (let st = 10; st <= pos.step; st += 2) {
          ctx.fillRect(cx - 11, bottomLineY - st * (s / 2) - 0.75, 22, 1.5);
        }
      }

      // Accidental
      if (pos.accidental !== 0) {
        ctx.fillStyle = '#111827';
        ctx.font = '700 14px serif';
        ctx.textAlign = 'right';
        ctx.fillText(pos.accidental > 0 ? '#' : 'b', cx - 10, cy + 5);
      }

      // Notehead
      ctx.beginPath();
      ctx.ellipse(cx, cy, 7.6, 5.4, -0.22, 0, Math.PI * 2);
      if (n.durationBeats >= 2) {
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 2.2;
        ctx.stroke();
      } else {
        ctx.fillStyle = '#111827';
        ctx.fill();
      }

      // Stem
      let stemX = null;
      let stemTipY = null;
      if (n.durationBeats < 4) {
        const stemUp = pos.step < 4;
        stemX = stemUp ? cx + 6.8 : cx - 6.8;
        stemTipY = stemUp ? cy - 34 : cy + 34;
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 1.7;
        ctx.beginPath();
        ctx.moveTo(stemX, cy);
        ctx.lineTo(stemX, stemTipY);
        ctx.stroke();
      }

      // Note label beneath staff for learners
      ctx.fillStyle = '#4b5563';
      ctx.font = '600 11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(n.name, cx, bottomLineY + 34);

      drawn.push({ ...n, cx, cy, stemX, stemTipY });
    }

    // Beam consecutive eighth notes
    ctx.fillStyle = '#111827';
    for (let i = 0; i < drawn.length - 1; i++) {
      const a = drawn[i];
      const b = drawn[i + 1];
      if (a.durationBeats === 0.5 && b.durationBeats === 0.5 && a.measure === b.measure && a.stemX && b.stemX) {
        const yb = Math.min(a.stemTipY, b.stemTipY);
        ctx.fillRect(a.stemX - 0.8, Math.min(a.cy, yb), 1.8, Math.abs(a.cy - yb));
        ctx.fillRect(b.stemX - 0.8, Math.min(b.cy, yb), 1.8, Math.abs(b.cy - yb));
        ctx.fillRect(Math.min(a.stemX, b.stemX), yb - 2, Math.abs(b.stemX - a.stemX) + 1.5, 4.5);
      }
    }

    // End barline (double on last row)
    if (r === rows.length - 1) {
      ctx.fillRect(staffRight - 7, topLineY, 1.5, 4 * s);
      ctx.fillRect(staffRight - 3.5, topLineY, 3.5, 4 * s);
    } else {
      ctx.fillRect(staffRight - 1.5, topLineY, 1.5, 4 * s);
    }
  }
}
