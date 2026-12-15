/**
 * Music theory utilities, clef/key mappings, and built-in sample sheet music pieces.
 */

export const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const NOTE_NAMES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

// Diatonic pitch classes (C=0, D=2, E=4, F=5, G=7, A=9, B=11)
export const DIATONIC_SEMITONES = [0, 2, 4, 5, 7, 9, 11];
export const DIATONIC_LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];

export const KEY_SIGNATURES = {
  'C':  { label: 'C Major / A minor',  sharps: [],                          flats: [],                          preferFlat: false },
  'G':  { label: 'G Major / E minor',  sharps: ['F'],                       flats: [],                          preferFlat: false },
  'D':  { label: 'D Major / B minor',  sharps: ['F', 'C'],                  flats: [],                          preferFlat: false },
  'A':  { label: 'A Major / F# minor', sharps: ['F', 'C', 'G'],             flats: [],                          preferFlat: false },
  'F':  { label: 'F Major / D minor',  sharps: [],                          flats: ['B'],                       preferFlat: true },
  'Bb': { label: 'Bb Major / G minor', sharps: [],                          flats: ['B', 'E'],                  preferFlat: true },
  'Eb': { label: 'Eb Major / C minor', sharps: [],                          flats: ['B', 'E', 'A'],             preferFlat: true },
};

// Reference bottom staff line (diatonic index from C0: C0=0, D0=1, ..., E4=30, G2=18)
export const CLEFS = {
  treble: { label: 'Treble Clef', bottomLineDiatonic: 4 * 7 + 2 }, // E4 = 30
  bass:   { label: 'Bass Clef',   bottomLineDiatonic: 2 * 7 + 4 }, // G2 = 18
};

export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function freqToMidi(freq) {
  if (!freq || freq <= 0) return null;
  return 69 + 12 * Math.log2(freq / 440);
}

export function midiToNoteName(midi, preferFlat = false) {
  const rounded = Math.round(midi);
  const octave = Math.floor(rounded / 12) - 1;
  const pc = ((rounded % 12) + 12) % 12;
  const names = preferFlat ? NOTE_NAMES_FLAT : NOTE_NAMES_SHARP;
  return `${names[pc]}${octave}`;
}

export function noteNameToMidi(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(String(name).trim());
  if (!m) return null;
  const letterIdx = DIATONIC_LETTERS.indexOf(m[1].toUpperCase());
  const acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  const octave = parseInt(m[3], 10);
  return (octave + 1) * 12 + DIATONIC_SEMITONES[letterIdx] + acc;
}

/**
 * Convert a staff diatonic step (0 = bottom line, 1 = first space, ..., 8 = top line)
 * into a MIDI pitch given clef, key signature, and optional local accidental (-1, 0, +1).
 */
export function staffStepToMidi(step, clef = 'treble', keySig = 'C', accidental = 0) {
  const clefInfo = CLEFS[clef] || CLEFS.treble;
  const absDiatonic = clefInfo.bottomLineDiatonic + Math.round(step);
  const octave = Math.floor(absDiatonic / 7);
  const letterIdx = ((absDiatonic % 7) + 7) % 7;
  const letter = DIATONIC_LETTERS[letterIdx];

  let semitone = DIATONIC_SEMITONES[letterIdx];
  const key = KEY_SIGNATURES[keySig] || KEY_SIGNATURES.C;
  if (accidental !== 0) {
    semitone += accidental;
  } else if (key.sharps.includes(letter)) {
    semitone += 1;
  } else if (key.flats.includes(letter)) {
    semitone -= 1;
  }
  return (octave + 1) * 12 + semitone;
}

/**
 * Convert a MIDI pitch to { step, accidental } relative to bottom staff line (step = 0).
 */
export function midiToStaffPosition(midi, clef = 'treble', keySig = 'C') {
  const clefInfo = CLEFS[clef] || CLEFS.treble;
  const key = KEY_SIGNATURES[keySig] || KEY_SIGNATURES.C;
  const rounded = Math.round(midi);
  const octave = Math.floor(rounded / 12) - 1;
  const pc = ((rounded % 12) + 12) % 12;

  // Try matching a natural/key-signature letter first
  for (let l = 0; l < 7; l++) {
    const letter = DIATONIC_LETTERS[l];
    let keySemi = DIATONIC_SEMITONES[l];
    if (key.sharps.includes(letter)) keySemi = (keySemi + 1) % 12;
    if (key.flats.includes(letter)) keySemi = (keySemi + 11) % 12;
    if (keySemi === pc) {
      let adjOctave = octave;
      if (letter === 'B' && key.sharps.includes('B') && pc === 0) adjOctave -= 1;
      const absDiatonic = adjOctave * 7 + l;
      return { step: absDiatonic - clefInfo.bottomLineDiatonic, accidental: 0 };
    }
  }

  // Otherwise use sharp or flat depending on key preference
  if (key.preferFlat) {
    for (let l = 0; l < 7; l++) {
      if ((DIATONIC_SEMITONES[l] + 11) % 12 === pc) {
        const absDiatonic = octave * 7 + l;
        return { step: absDiatonic - clefInfo.bottomLineDiatonic, accidental: -1 };
      }
    }
  }
  for (let l = 0; l < 7; l++) {
    if ((DIATONIC_SEMITONES[l] + 1) % 12 === pc) {
      const absDiatonic = octave * 7 + l;
      return { step: absDiatonic - clefInfo.bottomLineDiatonic, accidental: 1 };
    }
  }
  // Fallback natural match
  const naturalIdx = DIATONIC_SEMITONES.indexOf(pc);
  const absDiatonic = octave * 7 + (naturalIdx >= 0 ? naturalIdx : 0);
  return { step: absDiatonic - clefInfo.bottomLineDiatonic, accidental: 0 };
}

export const SAMPLE_PIECES = [
  {
    id: 'twinkle',
    title: 'Twinkle Twinkle Little Star',
    composer: 'Traditional',
    clef: 'treble',
    keySig: 'C',
    timeSig: [4, 4],
    tempo: 104,
    notes: [
      { name: 'C4', beats: 1 }, { name: 'C4', beats: 1 }, { name: 'G4', beats: 1 }, { name: 'G4', beats: 1 },
      { name: 'A4', beats: 1 }, { name: 'A4', beats: 1 }, { name: 'G4', beats: 2 },
      { name: 'F4', beats: 1 }, { name: 'F4', beats: 1 }, { name: 'E4', beats: 1 }, { name: 'E4', beats: 1 },
      { name: 'D4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'C4', beats: 2 },
    ],
  },
  {
    id: 'ode_to_joy',
    title: 'Ode to Joy (Theme)',
    composer: 'L. van Beethoven',
    clef: 'treble',
    keySig: 'C',
    timeSig: [4, 4],
    tempo: 112,
    notes: [
      { name: 'E4', beats: 1 }, { name: 'E4', beats: 1 }, { name: 'F4', beats: 1 }, { name: 'G4', beats: 1 },
      { name: 'G4', beats: 1 }, { name: 'F4', beats: 1 }, { name: 'E4', beats: 1 }, { name: 'D4', beats: 1 },
      { name: 'C4', beats: 1 }, { name: 'C4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'E4', beats: 1 },
      { name: 'E4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'D4', beats: 2 },
    ],
  },
  {
    id: 'c_major_scale',
    title: 'C Major Ascending & Descending',
    composer: 'Keyboard Etude',
    clef: 'treble',
    keySig: 'C',
    timeSig: [4, 4],
    tempo: 100,
    notes: [
      { name: 'C4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'E4', beats: 1 }, { name: 'F4', beats: 1 },
      { name: 'G4', beats: 1 }, { name: 'A4', beats: 1 }, { name: 'B4', beats: 1 }, { name: 'C5', beats: 1 },
      { name: 'B4', beats: 1 }, { name: 'A4', beats: 1 }, { name: 'G4', beats: 1 }, { name: 'F4', beats: 1 },
      { name: 'E4', beats: 1 }, { name: 'D4', beats: 1 }, { name: 'C4', beats: 2 },
    ],
  },
  {
    id: 'minuet_g',
    title: 'Minuet in G (Opening)',
    composer: 'C. Petzold / J.S. Bach',
    clef: 'treble',
    keySig: 'G',
    timeSig: [3, 4],
    tempo: 110,
    notes: [
      { name: 'D5', beats: 1 }, { name: 'G4', beats: 0.5 }, { name: 'A4', beats: 0.5 }, { name: 'B4', beats: 0.5 }, { name: 'C5', beats: 0.5 },
      { name: 'D5', beats: 1 }, { name: 'G4', beats: 1 }, { name: 'G4', beats: 1 },
      { name: 'E5', beats: 1 }, { name: 'C5', beats: 0.5 }, { name: 'D5', beats: 0.5 }, { name: 'E5', beats: 0.5 }, { name: 'F#5', beats: 0.5 },
      { name: 'G5', beats: 1 }, { name: 'G4', beats: 1 }, { name: 'G4', beats: 1 },
    ],
  },
];

export function buildScoreNotes(piece) {
  let beat = 0;
  const preferFlat = (KEY_SIGNATURES[piece.keySig] || KEY_SIGNATURES.C).preferFlat;
  return piece.notes.map((n, idx) => {
    const midi = noteNameToMidi(n.name);
    const startBeat = beat;
    beat += n.beats;
    return {
      id: `n-${idx}`,
      midi,
      name: midiToNoteName(midi, preferFlat),
      startBeat,
      durationBeats: n.beats,
      measure: Math.floor(startBeat / piece.timeSig[0]) + 1,
      beatInMeasure: (startBeat % piece.timeSig[0]) + 1,
    };
  });
}
