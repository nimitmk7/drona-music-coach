/**
 * Real DSP Polyphonic Piano Pitch Detector & Acoustic Piano PCM Synthesizer.
 */

import { midiToFreq, midiToNoteName } from './musicTheory.js';

const MIN_MIDI = 36; // C2 (65.41 Hz)
const MAX_MIDI = 96; // C7 (2093.0 Hz)
const NUM_PITCHES = MAX_MIDI - MIN_MIDI + 1;

/**
 * In-place iterative Radix-2 Cooley-Tukey FFT.
 * re and im must be Float32Array/Float64Array of length N (power of 2).
 */
export function fftRadix2(re, im) {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wStepRe = Math.cos(ang);
    const wStepIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Peak magnitude near fractional FFT bin b with +-radius search.
 */
function binPeak(mag, b, radius = 1) {
  const halfN = mag.length - 1;
  const center = Math.round(b);
  if (center < 1 || center >= halfN) return 0;
  let best = 0;
  const lo = Math.max(1, center - radius);
  const hi = Math.min(halfN - 1, center + radius);
  for (let k = lo; k <= hi; k++) {
    if (mag[k] > best) best = mag[k];
  }
  return best;
}

/**
 * Analyze a mono PCM Float32Array recording of piano/keyboard audio
 * and extract Note Events: [{ midi, name, startSec, endSec, durationSec, confidence }]
 */
export function analyzePianoAudio(pcm, sampleRate, options = {}) {
  const fftSize = options.fftSize || 8192;
  const hopSize = options.hopSize || 1024;
  const maxPolyphony = options.maxPolyphony || 4;
  const preferFlat = Boolean(options.preferFlat);

  if (!pcm || pcm.length < fftSize / 2) {
    return { notes: [], frames: [], durationSec: 0, peakLevel: 0, error: 'Audio recording is too short to analyze.' };
  }

  // Compute peak amplitude & normalize
  let peakLevel = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peakLevel) peakLevel = a;
  }
  if (peakLevel < 0.0025) {
    return {
      notes: [],
      frames: [],
      durationSec: pcm.length / sampleRate,
      peakLevel,
      error: 'Recording is nearly silent. Check your microphone input or audio file level.',
    };
  }

  const normScale = 1.0 / peakLevel;
  const numFrames = Math.max(1, Math.floor((pcm.length - fftSize) / hopSize) + 1);
  const hopSec = hopSize / sampleRate;

  // Precompute Hann window
  const hann = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }

  // Precompute frequency bins for each MIDI pitch and harmonics 1..6
  const harmonicWeights = [1.0, 0.72, 0.50, 0.34, 0.22, 0.14];
  const pitchBins = new Array(NUM_PITCHES);
  for (let p = 0; p < NUM_PITCHES; p++) {
    const f0 = midiToFreq(MIN_MIDI + p);
    const bins = [];
    for (let h = 1; h <= 6; h++) {
      bins.push((f0 * h * fftSize) / sampleRate);
    }
    pitchBins[p] = bins;
  }

  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  const mag = new Float32Array(fftSize / 2);
  const prevMag = new Float32Array(fftSize / 2);
  const residual = new Float32Array(fftSize / 2);

  // Activation matrix: activations[p][frame]
  const activations = Array.from({ length: NUM_PITCHES }, () => new Float32Array(numFrames));
  const frameFlux = new Float32Array(numFrames);
  const frameRms = new Float32Array(numFrames);
  let globalMaxAct = 0;

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hopSize;
    let sumSq = 0;
    for (let i = 0; i < fftSize; i++) {
      const idx = offset + i;
      const sample = idx < pcm.length ? pcm[idx] * normScale : 0;
      sumSq += sample * sample;
      re[i] = sample * hann[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / fftSize);
    frameRms[f] = rms;
    if (rms < 0.012) {
      prevMag.fill(0);
      continue;
    }

    fftRadix2(re, im);

    let flux = 0;
    let maxBinMag = 0;
    for (let k = 0; k < mag.length; k++) {
      const mVal = Math.hypot(re[k], im[k]) / fftSize;
      mag[k] = mVal;
      if (mVal > maxBinMag) maxBinMag = mVal;
      const diff = mVal - prevMag[k];
      if (diff > 0) flux += diff;
      prevMag[k] = mVal;
    }
    frameFlux[f] = flux;
    if (maxBinMag < 0.002) continue;

    residual.set(mag);
    const frameFloor = Math.max(0.004, maxBinMag * 0.14);

    for (let voice = 0; voice < maxPolyphony; voice++) {
      let bestP = -1;
      let bestScore = 0;
      let bestF0Mag = 0;

      for (let p = 0; p < NUM_PITCHES; p++) {
        const bins = pitchBins[p];
        const f0Mag = binPeak(residual, bins[0], 1);
        if (f0Mag < frameFloor * 0.45) continue;

        const h2 = binPeak(residual, bins[1], 1);
        const h3 = binPeak(residual, bins[2], 1);
        const h4 = binPeak(residual, bins[3], 2);
        const h5 = binPeak(residual, bins[4], 2);

        // Guard against subharmonic illusions: fundamental must carry real energy relative to 2nd harmonic
        if (h2 > 0 && f0Mag < h2 * 0.18) continue;

        // Weighted harmonic comb sum
        let score =
          harmonicWeights[0] * f0Mag +
          harmonicWeights[1] * Math.min(h2, f0Mag * 2.2) +
          harmonicWeights[2] * Math.min(h3, f0Mag * 1.8) +
          harmonicWeights[3] * Math.min(h4, f0Mag * 1.4) +
          harmonicWeights[4] * Math.min(h5, f0Mag * 1.1);

        // Favor odd-harmonic presence to avoid choosing 1 octave below the true fundamental
        const oddSupport = (f0Mag + 0.65 * h3 + 0.35 * h5) / (f0Mag + h2 + h3 + h4 + 1e-6);
        score *= 0.55 + 0.65 * Math.min(1, oddSupport * 1.35);

        if (score > bestScore) {
          bestScore = score;
          bestP = p;
          bestF0Mag = f0Mag;
        }
      }

      if (bestP < 0 || bestScore < frameFloor) break;

      activations[bestP][f] = bestScore;
      if (bestScore > globalMaxAct) globalMaxAct = bestScore;

      // Subtract the detected note's harmonic template from the residual spectrum
      const bins = pitchBins[bestP];
      for (let h = 0; h < bins.length; h++) {
        const center = Math.round(bins[h]);
        const rad = h < 2 ? 2 : 3;
        const subtractCap = bestF0Mag * (h === 0 ? 1.15 : 1.1 / Math.sqrt(h + 1));
        for (let b = Math.max(1, center - rad); b <= Math.min(residual.length - 1, center + rad); b++) {
          residual[b] = Math.max(0, residual[b] - subtractCap);
        }
      }
    }
  }

  if (globalMaxAct <= 0) {
    return {
      notes: [],
      frames: [],
      durationSec: pcm.length / sampleRate,
      peakLevel,
      error: 'No pitched piano notes were detected in the audio.',
    };
  }

  // Median flux for onset boost detection
  const sortedFlux = Array.from(frameFlux).filter((v) => v > 0).sort((a, b) => a - b);
  const medianFlux = sortedFlux.length ? sortedFlux[Math.floor(sortedFlux.length * 0.5)] : 0;

  // Segment activation curves into discrete note events (supporting repeated notes!)
  const activeThresh = globalMaxAct * 0.14;
  const releaseThresh = activeThresh * 0.48;
  const minNoteFrames = Math.max(2, Math.round(0.06 / hopSec));
  const rawNotes = [];

  for (let p = 0; p < NUM_PITCHES; p++) {
    const curve = activations[p];
    let inNote = false;
    let startFrame = 0;
    let peakInNote = 0;
    let minSincePeak = Infinity;
    let lowCount = 0;

    const closeNote = (endFrame) => {
      const len = endFrame - startFrame;
      if (len >= minNoteFrames) {
        const midi = MIN_MIDI + p;
        rawNotes.push({
          midi,
          name: midiToNoteName(midi, preferFlat),
          startSec: Number((startFrame * hopSec).toFixed(3)),
          endSec: Number((endFrame * hopSec).toFixed(3)),
          durationSec: Number((len * hopSec).toFixed(3)),
          confidence: Number(Math.min(1, peakInNote / globalMaxAct).toFixed(3)),
          _peak: peakInNote,
        });
      }
    };

    for (let f = 0; f < numFrames; f++) {
      const val = curve[f];
      if (!inNote) {
        if (val >= activeThresh) {
          inNote = true;
          startFrame = f;
          peakInNote = val;
          minSincePeak = val;
          lowCount = 0;
        }
      } else {
        // Check for repeated note re-articulation on the same pitch!
        const framesElapsed = f - startFrame;
        const dipped = minSincePeak < peakInNote * 0.72;
        const sharpJump =
          framesElapsed >= minNoteFrames + 1 &&
          val >= activeThresh * 1.15 &&
          (
            (dipped && val > minSincePeak * 1.42) ||
            (f > 0 && val > curve[f - 1] * 1.55 && frameFlux[f] > medianFlux * 1.8)
          );

        if (sharpJump) {
          closeNote(f);
          startFrame = f;
          peakInNote = val;
          minSincePeak = val;
          lowCount = 0;
          continue;
        }

        if (val > peakInNote) {
          peakInNote = val;
          minSincePeak = val;
        } else if (val < minSincePeak) {
          minSincePeak = val;
        }

        if (val < releaseThresh) {
          lowCount++;
          if (lowCount >= 2) {
            closeNote(f - lowCount + 1);
            inNote = false;
          }
        } else {
          lowCount = 0;
        }
      }
    }
    if (inNote) closeNote(numFrames);
  }

  // Sort by start time, then pitch
  rawNotes.sort((a, b) => a.startSec - b.startSec || a.midi - b.midi);

  // Filter out sympathetic harmonic/octave ghost notes triggered simultaneously with a much louder fundamental
  const filteredNotes = [];
  for (const n of rawNotes) {
    const isGhost = rawNotes.some(
      (other) =>
        other !== n &&
        Math.abs(other.startSec - n.startSec) < 0.05 &&
        other._peak > n._peak * 2.8 &&
        (n.midi - other.midi === 12 || n.midi - other.midi === 19 || other.midi - n.midi === 12)
    );
    if (!isGhost) {
      const { _peak, ...clean } = n;
      filteredNotes.push(clean);
    }
  }

  return {
    notes: filteredNotes,
    durationSec: Number((pcm.length / sampleRate).toFixed(3)),
    peakLevel: Number(peakLevel.toFixed(4)),
    error: null,
  };
}

/**
 * Synthesize realistic acoustic piano PCM Float32Array from a list of timed notes:
 * [{ midi, startSec, durationSec, velocity? }]
 */
export function synthesizePianoPCM(timedNotes, sampleRate = 44100) {
  let totalSec = 0.5;
  for (const n of timedNotes) {
    totalSec = Math.max(totalSec, n.startSec + n.durationSec + 0.35);
  }
  const numSamples = Math.ceil(totalSec * sampleRate);
  const out = new Float32Array(numSamples);

  const harmonics = [
    { mult: 1, amp: 1.0, decay: 1.6 },
    { mult: 2, amp: 0.48, decay: 2.3 },
    { mult: 3, amp: 0.24, decay: 3.1 },
    { mult: 4, amp: 0.13, decay: 4.0 },
    { mult: 5, amp: 0.07, decay: 5.2 },
    { mult: 6, amp: 0.035, decay: 6.4 },
  ];

  for (const note of timedNotes) {
    const f0 = midiToFreq(note.midi);
    const vel = note.velocity ?? 0.85;
    const startIdx = Math.max(0, Math.floor(note.startSec * sampleRate));
    const releaseTail = 0.16;
    const noteLen = Math.floor((note.durationSec + releaseTail) * sampleRate);
    const endIdx = Math.min(numSamples, startIdx + noteLen);
    const attackSamples = Math.max(1, Math.floor(0.008 * sampleRate));
    const sustainEnd = Math.floor(note.durationSec * sampleRate);

    // Subtle piano string inharmonicity coefficient B
    const B = 0.00018;

    for (let i = startIdx; i < endIdx; i++) {
      const rel = i - startIdx;
      const t = rel / sampleRate;

      // Envelope: quick hammer attack, sustained natural string decay, quick damper release
      let env = 1.0;
      if (rel < attackSamples) {
        env = rel / attackSamples;
      }
      if (rel > sustainEnd) {
        const relT = (rel - sustainEnd) / (releaseTail * sampleRate);
        env *= Math.max(0, 1 - relT) ** 2;
      }

      let sample = 0;
      for (let h = 0; h < harmonics.length; h++) {
        const hm = harmonics[h];
        const freq = f0 * hm.mult * Math.sqrt(1 + B * hm.mult * hm.mult);
        if (freq > sampleRate * 0.45) continue;
        const hEnv = Math.exp(-hm.decay * t);
        sample += hm.amp * hEnv * Math.sin(2 * Math.PI * freq * t);
      }
      out[i] += sample * env * vel * 0.34;
    }
  }

  // Soft-clip normalize to avoid distortion on loud chords
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.92) {
    const s = 0.92 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= s;
  }

  return out;
}

/**
 * Real-time lightweight single-frame pitch detector for live microphone tuning display.
 */
export function detectLivePitchFromSpectrum(freqFloatDb, sampleRate, fftSize) {
  // Convert dB array from Web Audio AnalyserNode into linear magnitudes
  const len = freqFloatDb.length;
  let maxLin = 0;
  const mag = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const db = freqFloatDb[i];
    const lin = db > -100 ? Math.pow(10, db / 20) : 0;
    mag[i] = lin;
    if (lin > maxLin) maxLin = lin;
  }
  if (maxLin < 0.008) return null;

  let bestMidi = -1;
  let bestScore = 0;
  for (let midi = MIN_MIDI; midi <= MAX_MIDI; midi++) {
    const f0 = midiToFreq(midi);
    const b1 = (f0 * fftSize) / sampleRate;
    const h1 = binPeak(mag, b1, 1);
    if (h1 < maxLin * 0.18) continue;
    const h2 = binPeak(mag, b1 * 2, 1);
    const h3 = binPeak(mag, b1 * 3, 1);
    if (h2 > 0 && h1 < h2 * 0.2) continue;
    const score = h1 + 0.65 * Math.min(h2, h1 * 2) + 0.4 * Math.min(h3, h1 * 1.5);
    if (score > bestScore) {
      bestScore = score;
      bestMidi = midi;
    }
  }
  if (bestMidi < 0) return null;
  return { midi: bestMidi, name: midiToNoteName(bestMidi), confidence: Math.min(1, bestScore / (maxLin * 1.8)) };
}
