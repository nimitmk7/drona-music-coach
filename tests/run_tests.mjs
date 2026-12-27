import assert from 'node:assert/strict';
import { SAMPLE_PIECES, buildScoreNotes, midiToStaffPosition } from '../src/musicTheory.js';
import { analyzeSheetMusicImage } from '../src/omr.js';
import { analyzePianoAudio, synthesizePianoPCM } from '../src/audioDsp.js';
import { evaluatePerformance } from '../src/evaluator.js';
import {
  parseSongLink,
  matchCuratedSong,
  transcribeAudioToScore,
} from '../src/transcriber.js';

/**
 * Pure-JS RGBA software rasterizer to generate genuine sheet music images
 * (with optional smartphone-style lighting gradient & noise) for testing OMR.
 */
function rasterizeSheetMusic(piece, { addPhotoNoise = false } = {}) {
  const notes = buildScoreNotes(piece);
  const s = 18; // staff space in px
  const width = Math.max(920, 190 + notes.length * 56);
  const height = 260;
  const data = new Uint8ClampedArray(width * height * 4);

  // Fill background (with optional uneven paper lighting)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let bg = 250;
      if (addPhotoNoise) {
        // Warm paper gradient + vignette + slight grain
        const gx = (x / width - 0.5) * 2;
        const gy = (y / height - 0.5) * 2;
        bg = Math.round(244 - 22 * (gx * gx * 0.6 + gy * gy * 0.4) - 10 * (x / width) + (((x * 37 + y * 17) % 9) - 4));
      }
      const p = (y * width + x) * 4;
      data[p] = bg;
      data[p + 1] = bg;
      data[p + 2] = Math.max(0, bg - (addPhotoNoise ? 6 : 0));
      data[p + 3] = 255;
    }
  }

  const setDark = (x, y, ink = 18) => {
    const xi = Math.round(x);
    const yi = Math.round(y);
    if (xi < 0 || xi >= width || yi < 0 || yi >= height) return;
    const p = (yi * width + xi) * 4;
    data[p] = Math.min(data[p], ink);
    data[p + 1] = Math.min(data[p + 1], ink);
    data[p + 2] = Math.min(data[p + 2], ink);
  };

  const drawRect = (x0, y0, w, h, ink = 20) => {
    for (let y = Math.floor(y0); y < Math.ceil(y0 + h); y++) {
      for (let x = Math.floor(x0); x < Math.ceil(x0 + w); x++) setDark(x, y, ink);
    }
  };

  const drawFilledEllipse = (cx, cy, rx, ry, ink = 16) => {
    for (let y = Math.floor(cy - ry - 1); y <= Math.ceil(cy + ry + 1); y++) {
      for (let x = Math.floor(cx - rx - 1); x <= Math.ceil(cx + rx + 1); x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1.0) setDark(x, y, ink);
      }
    }
  };

  const drawHollowEllipse = (cx, cy, rx, ry, stroke = 2.8, ink = 16) => {
    const irx = Math.max(1, rx - stroke);
    const iry = Math.max(1, ry - stroke * 0.85);
    for (let y = Math.floor(cy - ry - 1); y <= Math.ceil(cy + ry + 1); y++) {
      for (let x = Math.floor(cx - rx - 1); x <= Math.ceil(cx + rx + 1); x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        const idx = (x - cx) / irx;
        const idy = (y - cy) / iry;
        if (dx * dx + dy * dy <= 1.0 && idx * idx + idy * idy >= 1.0) setDark(x, y, ink);
      }
    }
  };

  const staffLeft = 40;
  const staffRight = width - 40;
  const topLineY = 92;
  const bottomLineY = topLineY + 4 * s;

  // 5 horizontal staff lines (thickness 2px)
  for (let l = 0; l < 5; l++) {
    drawRect(staffLeft, topLineY + l * s, staffRight - staffLeft, 2, 24);
  }

  // Stylized tall Treble Clef glyph at left header
  const clefX = staffLeft + 24;
  drawRect(clefX, topLineY - s * 1.1, 3, s * 6.0, 18);
  drawHollowEllipse(clefX + 2, topLineY + s * 3.0, s * 0.72, s * 0.9, 3.0, 18);
  drawHollowEllipse(clefX + 2, topLineY + s * 0.5, s * 0.5, s * 0.95, 2.6, 18);

  // Stylized Time Signature digits stacked vertically
  const tsX = staffLeft + 62;
  drawRect(tsX, topLineY + 2, 16, s * 1.7, 20);
  drawRect(tsX, topLineY + s * 2.1, 16, s * 1.7, 20);

  // Render notes left-to-right
  const startX = staffLeft + 128;
  const stepX = (staffRight - startX - 36) / Math.max(1, notes.length);
  const rendered = [];

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const pos = midiToStaffPosition(n.midi, piece.clef, piece.keySig);
    const cx = startX + i * stepX;
    const cy = bottomLineY - pos.step * (s / 2);

    // Ledger lines if below bottom line or above top line
    if (pos.step <= -2) {
      for (let st = -2; st >= pos.step; st -= 2) {
        const ly = bottomLineY - st * (s / 2);
        drawRect(cx - s * 0.85, ly - 1, s * 1.7, 2, 24);
      }
    }
    if (pos.step >= 10) {
      for (let st = 10; st <= pos.step; st += 2) {
        const ly = bottomLineY - st * (s / 2);
        drawRect(cx - s * 0.85, ly - 1, s * 1.7, 2, 24);
      }
    }

    const rx = s * 0.62;
    const ry = s * 0.45;
    if (n.durationBeats >= 2) {
      drawHollowEllipse(cx, cy, rx * 1.06, ry * 1.05, 3.0, 16);
    } else {
      drawFilledEllipse(cx, cy, rx, ry, 16);
    }

    // Stem (for half, quarter, eighth)
    let stemX = null;
    let stemTipY = null;
    if (n.durationBeats < 4) {
      const stemUp = pos.step < 4;
      const stemLen = s * 3.1;
      stemX = stemUp ? cx + rx - 1.5 : cx - rx + 1.5;
      stemTipY = stemUp ? cy - stemLen : cy + stemLen;
      drawRect(stemX - 1, Math.min(cy, stemTipY), 2.5, Math.abs(cy - stemTipY), 18);
    }

    // Barline after completing a measure
    if (i > 0 && n.measure !== notes[i - 1].measure) {
      const bx = (rendered[i - 1].cx + cx) / 2;
      drawRect(bx, topLineY, 2, 4 * s + 2, 24);
    }

    rendered.push({ ...n, cx, cy, stemX, stemTipY });
  }

  // Draw beams connecting consecutive eighth notes
  for (let i = 0; i < rendered.length - 1; i++) {
    const a = rendered[i];
    const b = rendered[i + 1];
    if (a.durationBeats === 0.5 && b.durationBeats === 0.5 && a.measure === b.measure) {
      const yBeam = Math.min(a.stemTipY, b.stemTipY);
      // Extend both stems to yBeam
      drawRect(a.stemX - 1, Math.min(a.cy, yBeam), 2.5, Math.abs(a.cy - yBeam), 18);
      drawRect(b.stemX - 1, Math.min(b.cy, yBeam), 2.5, Math.abs(b.cy - yBeam), 18);
      // Thick horizontal beam
      drawRect(Math.min(a.stemX, b.stemX), yBeam - 2, Math.abs(b.stemX - a.stemX) + 2, 6, 16);
    }
  }

  return { width, height, data };
}

console.log('=== 1. Testing Classical Computer Vision OMR Engine ===');
for (const piece of SAMPLE_PIECES) {
  for (const noisy of [false, true]) {
    const img = rasterizeSheetMusic(piece, { addPhotoNoise: noisy });
    const res = analyzeSheetMusicImage(img, { clef: piece.clef, keySig: piece.keySig, timeSig: piece.timeSig });
    const expected = buildScoreNotes(piece);

    assert.equal(res.success, true, `OMR should succeed on ${piece.id} (noisy=${noisy})`);
    assert.equal(res.staves.length, 1, `Should detect 1 staff on ${piece.id}`);
    assert.equal(
      res.notes.length,
      expected.length,
      `Note count mismatch on ${piece.id} (noisy=${noisy}): got ${res.notes.length} (${res.notes.map((n) => n.name).join(',')}), expected ${expected.length} (${expected.map((n) => n.name).join(',')})`
    );
    for (let i = 0; i < expected.length; i++) {
      assert.equal(
        res.notes[i].midi,
        expected[i].midi,
        `Pitch mismatch on ${piece.id} note #${i}: got ${res.notes[i].name}, expected ${expected[i].name}`
      );
      assert.equal(
        res.notes[i].durationBeats,
        expected[i].durationBeats,
        `Duration mismatch on ${piece.id} note #${i} (${expected[i].name}): got ${res.notes[i].durationBeats}, expected ${expected[i].durationBeats}`
      );
    }
    console.log(`  [PASS] OMR "${piece.title}" (${noisy ? 'photo-gradient+grain' : 'clean'}): ${res.notes.length}/${expected.length} exact pitches & durations`);
  }
}

console.log('\n=== 2. Testing Real DSP Piano Pitch Detector ===');
// Test A: Twinkle Twinkle (tests repeated C4-C4, G4-G4, A4-A4 re-articulation!)
{
  const piece = SAMPLE_PIECES[0];
  const expected = buildScoreNotes(piece);
  const spb = 60 / piece.tempo;
  const timed = expected.map((n) => ({
    midi: n.midi,
    startSec: 0.25 + n.startBeat * spb,
    durationSec: n.durationBeats * spb * 0.85,
  }));
  const pcm = synthesizePianoPCM(timed, 44100);
  const audioRes = analyzePianoAudio(pcm, 44100);

  assert.equal(audioRes.error, null);
  assert.equal(
    audioRes.notes.length,
    expected.length,
    `Repeated-note segmentation failed: got ${audioRes.notes.length} (${audioRes.notes.map((n) => n.name).join(',')}), expected ${expected.length}`
  );
  for (let i = 0; i < expected.length; i++) {
    assert.equal(audioRes.notes[i].midi, expected[i].midi, `DSP pitch mismatch at #${i}`);
  }
  console.log(`  [PASS] DSP Monophonic + Repeated Notes ("${piece.title}"): ${audioRes.notes.length}/${expected.length} notes exact`);
}

// Test B: Polyphonic Chords (C Major Triad -> F Major Triad -> G Major Triad)
{
  const chordTimed = [
    { midi: 60, startSec: 0.2, durationSec: 0.65 },
    { midi: 64, startSec: 0.2, durationSec: 0.65 },
    { midi: 67, startSec: 0.2, durationSec: 0.65 },
    { midi: 65, startSec: 1.05, durationSec: 0.65 },
    { midi: 69, startSec: 1.05, durationSec: 0.65 },
    { midi: 72, startSec: 1.05, durationSec: 0.65 },
  ];
  const pcm = synthesizePianoPCM(chordTimed, 44100);
  const audioRes = analyzePianoAudio(pcm, 44100);
  const detectedMidis = audioRes.notes.map((n) => n.midi);
  for (const expectedMidi of [60, 64, 67, 65, 69, 72]) {
    assert.ok(detectedMidis.includes(expectedMidi), `Polyphonic chord missing MIDI ${expectedMidi}; got ${detectedMidis}`);
  }
  console.log(`  [PASS] DSP Polyphonic Chords (C maj -> F maj): detected [${audioRes.notes.map((n) => n.name).join(', ')}]`);
}

console.log('\n=== 3. End-to-End Photo -> OMR -> Audio Recording -> Grading ===');
{
  const piece = SAMPLE_PIECES[0]; // Twinkle Twinkle
  const img = rasterizeSheetMusic(piece, { addPhotoNoise: true });
  const omr = analyzeSheetMusicImage(img, { clef: piece.clef, keySig: piece.keySig, timeSig: piece.timeSig });
  const scoreNotes = omr.notes;

  // Scenario A: Accurate performance
  const spbA = 60 / 104;
  const pcmAccurate = synthesizePianoPCM(
    scoreNotes.map((n) => ({ midi: n.midi, startSec: 0.3 + n.startBeat * spbA, durationSec: n.durationBeats * spbA * 0.85 })),
    44100
  );
  const evalA = evaluatePerformance(scoreNotes, analyzePianoAudio(pcmAccurate, 44100).notes, { targetTempo: 104, timeSig: piece.timeSig });
  assert.equal(evalA.verdictStatus, 'pass');
  assert.ok(evalA.overallScore >= 95, `Expected >= 95 on accurate take, got ${evalA.overallScore}`);
  assert.equal(evalA.counts.wrong, 0);
  assert.equal(evalA.counts.missed, 0);
  console.log(`  [PASS] Accurate Take: Score=${evalA.overallScore}% (${evalA.grade}), BPM=${evalA.metrics.estimatedBpm}, Verdict="${evalA.verdict}"`);

  // Scenario B: Faster Tempo (128 BPM instead of 104 BPM — should still pass cleanly!)
  const spbB = 60 / 128;
  const pcmFast = synthesizePianoPCM(
    scoreNotes.map((n) => ({ midi: n.midi, startSec: 0.2 + n.startBeat * spbB, durationSec: n.durationBeats * spbB * 0.84 })),
    44100
  );
  const evalB = evaluatePerformance(scoreNotes, analyzePianoAudio(pcmFast, 44100).notes, { targetTempo: 104, timeSig: piece.timeSig });
  assert.equal(evalB.verdictStatus, 'pass');
  assert.ok(evalB.overallScore >= 92, `Expected >= 92 on tempo-shifted accurate take, got ${evalB.overallScore}`);
  assert.ok(Math.abs(evalB.metrics.estimatedBpm - 128) <= 6, `Expected BPM ~128, got ${evalB.metrics.estimatedBpm}`);
  console.log(`  [PASS] Faster Tempo Take (128 BPM): Score=${evalB.overallScore}% (${evalB.grade}), Est. BPM=${evalB.metrics.estimatedBpm}`);

  // Scenario C: Mistakes Take (wrong note #2 G4->G#4, missed note #7 F4, dragged note #10 by +350ms, extra note at end)
  const spbC = 60 / 104;
  const mistakenTimed = [];
  let drift = 0;
  for (let i = 0; i < scoreNotes.length; i++) {
    if (i === 7) continue; // miss note #7 (F4)
    if (i === 10) drift += 0.36; // drag note #10 (E4) by 360ms
    const n = scoreNotes[i];
    const midi = i === 2 ? n.midi + 1 : n.midi; // play G#4 instead of G4 on note #2
    mistakenTimed.push({
      midi,
      startSec: 0.25 + n.startBeat * spbC + drift,
      durationSec: n.durationBeats * spbC * 0.84,
    });
  }
  // Extra spurious note D4 at end
  mistakenTimed.push({ midi: 62, startSec: 0.25 + 16.5 * spbC + drift, durationSec: 0.45 });

  const pcmMistakes = synthesizePianoPCM(mistakenTimed, 44100);
  const evalC = evaluatePerformance(scoreNotes, analyzePianoAudio(pcmMistakes, 44100).notes, { targetTempo: 104, timeSig: piece.timeSig });
  assert.equal(evalC.counts.wrong, 1, `Expected 1 wrong note, got ${evalC.counts.wrong}`);
  assert.equal(evalC.counts.missed, 1, `Expected 1 missed note, got ${evalC.counts.missed}`);
  assert.ok(evalC.counts.timing >= 1, `Expected >= 1 timing warning, got ${evalC.counts.timing}`);
  assert.equal(evalC.counts.extra, 1, `Expected 1 extra note, got ${evalC.counts.extra}`);
  assert.ok(evalC.overallScore >= 65 && evalC.overallScore <= 89, `Expected Mistakes Take score between 65 and 89, got ${evalC.overallScore}`);
  console.log(`  [PASS] Mistakes Take: Score=${evalC.overallScore}% (${evalC.grade}), Wrong=${evalC.counts.wrong}, Missed=${evalC.counts.missed}, Timing=${evalC.counts.timing}, Extra=${evalC.counts.extra}`);
  console.log('    Feedback sample:', evalC.feedback.slice(0, 4));
}

console.log('\n=== 4. Testing Song Link Parser & Audio-to-Sheet-Music Transcriber ===');
{
  const yt = parseSongLink('https://www.youtube.com/watch?v=k_UOuSklNL4');
  assert.equal(yt.kind, 'youtube');
  assert.equal(yt.videoId, 'k_UOuSklNL4');

  const sp = parseSongLink('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(sp.kind, 'spotify');
  assert.equal(sp.trackId, '4cOdK2wGLETKBW3PvgPWqT');

  const direct = parseSongLink('https://example.com/audio/my_piano_melody.mp3');
  assert.equal(direct.kind, 'direct_audio');
  assert.equal(direct.title, 'my piano melody');

  const furElise = matchCuratedSong('Beethoven - Für Elise (Official Piano)');
  assert.ok(furElise && furElise.id === 'fur_elise' && furElise.scoreNotes.length >= 16);
  console.log(`  [PASS] Link Parser & Curated Matcher: YouTube, Spotify, Direct MP3, "${furElise.title}"`);

  // End-to-End Audio -> Sheet Music Transcription: Ode to Joy (C Major, 112 BPM)
  const ode = SAMPLE_PIECES[1];
  const odeNotes = buildScoreNotes(ode);
  const spbOde = 60 / ode.tempo;
  const odePcm = synthesizePianoPCM(
    odeNotes.map((n) => ({ midi: n.midi, startSec: 0.25 + n.startBeat * spbOde, durationSec: n.durationBeats * spbOde * 0.85 })),
    44100
  );
  const trOde = transcribeAudioToScore(odePcm, 44100, { title: 'Ode from Audio' });
  assert.equal(trOde.success, true);
  assert.equal(trOde.clef, 'treble');
  assert.equal(trOde.keySig, 'C');
  assert.ok(Math.abs(trOde.tempo - 112) <= 8, `Expected tempo near 112, got ${trOde.tempo}`);
  assert.equal(trOde.notes.length, odeNotes.length);
  for (let i = 0; i < odeNotes.length; i++) {
    assert.equal(trOde.notes[i].midi, odeNotes[i].midi, `Transcribed Ode pitch mismatch at #${i}`);
  }
  console.log(`  [PASS] Audio -> Sheet Transcription ("Ode to Joy"): ${trOde.notes.length}/${odeNotes.length} notes, Key=${trOde.keySig}, Est. BPM=${trOde.tempo}`);

  // End-to-End Audio -> Sheet Music Transcription: Minuet in G (G Major, 110 BPM, eighth notes + F#5)
  const minuet = SAMPLE_PIECES[3];
  const minuetNotes = buildScoreNotes(minuet);
  const spbMin = 60 / minuet.tempo;
  const minPcm = synthesizePianoPCM(
    minuetNotes.map((n) => ({ midi: n.midi, startSec: 0.25 + n.startBeat * spbMin, durationSec: n.durationBeats * spbMin * 0.84 })),
    44100
  );
  const trMin = transcribeAudioToScore(minPcm, 44100, { title: 'Minuet from Audio', timeSig: [3, 4] });
  assert.equal(trMin.success, true);
  assert.equal(trMin.keySig, 'G', `Expected auto-detected key G, got ${trMin.keySig}`);
  assert.equal(trMin.notes.length, minuetNotes.length);
  for (let i = 0; i < minuetNotes.length; i++) {
    assert.equal(trMin.notes[i].midi, minuetNotes[i].midi, `Transcribed Minuet pitch mismatch at #${i}`);
  }
  console.log(`  [PASS] Audio -> Sheet Transcription ("Minuet in G"): ${trMin.notes.length}/${minuetNotes.length} notes, Key=${trMin.keySig}, Est. BPM=${trMin.tempo}`);
}

console.log('\n=== 5. Regression Tests: Tilted Photo Deskew & Empty-Score Recovery ===');
{
  // Rotate Twinkle Twinkle RGBA image by 3 degrees to simulate a crooked iPhone photo
  const piece = SAMPLE_PIECES[0];
  const src = rasterizeSheetMusic(piece, { addPhotoNoise: true });
  const tilted = new Uint8ClampedArray(src.width * src.height * 4);
  const rad = (-3 * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const cx = src.width / 2;
  const cy = src.height / 2;
  for (let y = 0; y < src.height; y++) {
    for (let x = 0; x < src.width; x++) {
      const sx = Math.round((x - cx) * cosA - (y - cy) * sinA + cx);
      const sy = Math.round((x - cx) * sinA + (y - cy) * cosA + cy);
      const dstP = (y * src.width + x) * 4;
      if (sx >= 0 && sx < src.width && sy >= 0 && sy < src.height) {
        const srcP = (sy * src.width + sx) * 4;
        tilted[dstP] = src.data[srcP];
        tilted[dstP + 1] = src.data[srcP + 1];
        tilted[dstP + 2] = src.data[srcP + 2];
        tilted[dstP + 3] = 255;
      } else {
        tilted[dstP] = 242; tilted[dstP + 1] = 242; tilted[dstP + 2] = 238; tilted[dstP + 3] = 255;
      }
    }
  }
  const omrTilted = analyzeSheetMusicImage({ width: src.width, height: src.height, data: tilted }, { clef: piece.clef, keySig: piece.keySig, timeSig: piece.timeSig });
  assert.equal(omrTilted.success, true, `Expected tilted photo OMR to succeed, got error: ${omrTilted.error}`);
  assert.ok(omrTilted.notes.length >= 10, `Expected >=10 notes on tilted photo, got ${omrTilted.notes.length}`);
  assert.notEqual(omrTilted.deskewAngleDeg, 0, 'Expected non-zero auto-deskew angle on tilted photo');
  console.log(`  [PASS] Auto-deskew OMR (3° tilt): detected ${omrTilted.notes.length} notes, deskewAngle=${omrTilted.deskewAngleDeg}°`);

  // Empty score with played notes should preserve extraNotes for recovery
  const played = [
    { midi: 60, name: 'C4', startSec: 0.2, endSec: 0.6, durationSec: 0.4, confidence: 0.9 },
    { midi: 64, name: 'E4', startSec: 0.7, endSec: 1.1, durationSec: 0.4, confidence: 0.9 },
  ];
  const emptyEval = evaluatePerformance([], played, { targetTempo: 100, timeSig: [4, 4] });
  assert.equal(emptyEval.extraNotes.length, 2, 'Expected empty-score eval to preserve played notes');
  assert.equal(emptyEval.verdictStatus, 'partial');
  assert.ok(emptyEval.verdict.includes('Heard 2 piano notes'));
  console.log(`  [PASS] Empty-score recovery: verdict="${emptyEval.verdict}"`);
}

console.log('\nALL TESTS PASSED!');
