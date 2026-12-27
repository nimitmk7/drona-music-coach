/**
 * Tempo-Adaptive Score-to-Performance Alignment & Piano Evaluation Engine.
 */

import { midiToNoteName } from './musicTheory.js';

function median(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function clamp(val, lo, hi) {
  return Math.max(lo, Math.min(hi, val));
}

function scoreToGrade(score) {
  if (score >= 97) return 'A+';
  if (score >= 93) return 'A';
  if (score >= 90) return 'A-';
  if (score >= 87) return 'B+';
  if (score >= 83) return 'B';
  if (score >= 80) return 'B-';
  if (score >= 75) return 'C+';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

/**
 * Evaluate a piano audio performance against expected sheet music notes.
 */
export function evaluatePerformance(expectedNotes, playedNotes, options = {}) {
  const timeSig = options.timeSig || [4, 4];
  const targetTempo = options.targetTempo || 100;
  const strictness = options.strictness || 'standard'; // 'relaxed' | 'standard' | 'strict'

  const tolerances = {
    relaxed:  { ratio: 0.34, sec: 0.19 },
    standard: { ratio: 0.24, sec: 0.135 },
    strict:   { ratio: 0.15, sec: 0.085 },
  }[strictness] || { ratio: 0.24, sec: 0.135 };

  if (!expectedNotes || expectedNotes.length === 0) {
    const heard = playedNotes ? [...playedNotes].sort((a, b) => a.startSec - b.startSec || a.midi - b.midi) : [];
    const spb = 60 / targetTempo;
    const t0 = heard.length ? heard[0].startSec : 0;
    const extraNotes = heard.map((play) => {
      const approxBeat = Math.max(0, (play.startSec - t0) / spb);
      return {
        played: play,
        approxBeat: Number(approxBeat.toFixed(2)),
        measure: Math.floor(approxBeat / timeSig[0]) + 1,
      };
    });

    return {
      overallScore: 0,
      grade: '—',
      verdict: heard.length > 0
        ? `Heard ${heard.length} piano notes — no sheet music loaded to compare.`
        : 'No sheet music notes loaded.',
      verdictStatus: 'partial',
      metrics: { pitchAccuracy: 0, rhythmAccuracy: 0, completeness: 0, estimatedBpm: 0, targetTempo },
      counts: { totalExpected: 0, correct: 0, timing: 0, wrong: 0, missed: 0, extra: heard.length },
      alignedScore: [],
      extraNotes,
      feedback: heard.length > 0
        ? [
            `Your recording was analyzed and ${heard.length} piano notes were detected (${heard.slice(0, 12).map((n) => n.name).join(', ')}${heard.length > 12 ? ', ...' : ''}).`,
            'No reference notes were detected from the uploaded sheet photo. Go back to Step 1 to crop closer, use Song Link → Sheet, or tap "Turn Recording Into Sheet" above.',
          ]
        : ['Upload or select sheet music with clear staff lines before evaluating audio.'],
      secPerBeat: spb,
      t0,
    };
  }

  if (!playedNotes || playedNotes.length === 0) {
    return {
      overallScore: 0,
      grade: 'F',
      verdict: 'No piano notes detected in the audio recording.',
      verdictStatus: 'fail',
      metrics: { pitchAccuracy: 0, rhythmAccuracy: 0, completeness: 0, estimatedBpm: 0, targetTempo },
      counts: { totalExpected: expectedNotes.length, correct: 0, timing: 0, wrong: 0, missed: expectedNotes.length, extra: 0 },
      alignedScore: expectedNotes.map((exp, idx) => ({
        index: idx,
        expected: exp,
        played: null,
        status: 'missed',
        semitoneDiff: null,
        timingDeltaSec: 0,
        timingLabel: 'Missed',
      })),
      extraNotes: [],
      feedback: ['No pitched piano notes were detected. Make sure your keyboard/piano is audible and try recording again.'],
      secPerBeat: 60 / targetTempo,
      t0: 0,
    };
  }

  // Sort expected & played stably by time then pitch
  const expList = [...expectedNotes].sort((a, b) => a.startBeat - b.startBeat || a.midi - b.midi);
  const playList = [...playedNotes].sort((a, b) => a.startSec - b.startSec || a.midi - b.midi);

  const N = expList.length;
  const M = playList.length;

  // Needleman-Wunsch dynamic programming alignment
  const GAP_DEL = -1.5; // missed expected note
  const GAP_INS = -1.3; // extra played note

  const matchScore = (expMidi, playMidi) => {
    const diff = Math.abs(expMidi - playMidi);
    if (diff === 0) return 3.2;
    if (diff === 1) return -0.35; // accidental error (sharp/flat)
    if (diff === 2) return -0.85; // adjacent key slip
    if (diff <= 5) return -1.45;
    if (diff === 12) return -1.25; // wrong octave
    return -2.1;
  };

  const dp = Array.from({ length: N + 1 }, () => new Float64Array(M + 1));
  const trace = Array.from({ length: N + 1 }, () => new Uint8Array(M + 1));
  // trace: 1 = diag (match/sub), 2 = up (del/missed), 3 = left (ins/extra)

  for (let i = 1; i <= N; i++) {
    dp[i][0] = i * GAP_DEL;
    trace[i][0] = 2;
  }
  for (let j = 1; j <= M; j++) {
    dp[0][j] = j * GAP_INS;
    trace[0][j] = 3;
  }

  for (let i = 1; i <= N; i++) {
    for (let j = 1; j <= M; j++) {
      const diag = dp[i - 1][j - 1] + matchScore(expList[i - 1].midi, playList[j - 1].midi);
      const up = dp[i - 1][j] + GAP_DEL;
      const left = dp[i][j - 1] + GAP_INS;

      if (diag >= up && diag >= left) {
        dp[i][j] = diag;
        trace[i][j] = 1;
      } else if (up >= left) {
        dp[i][j] = up;
        trace[i][j] = 2;
      } else {
        dp[i][j] = left;
        trace[i][j] = 3;
      }
    }
  }

  // Backtrack alignment
  const pairs = []; // { expIdx, playIdx }
  let ci = N;
  let cj = M;
  while (ci > 0 || cj > 0) {
    const dir = trace[ci][cj];
    if (ci > 0 && cj > 0 && dir === 1) {
      pairs.push({ expIdx: ci - 1, playIdx: cj - 1 });
      ci--;
      cj--;
    } else if (ci > 0 && (cj === 0 || dir === 2)) {
      pairs.push({ expIdx: ci - 1, playIdx: -1 });
      ci--;
    } else {
      pairs.push({ expIdx: -1, playIdx: cj - 1 });
      cj--;
    }
  }
  pairs.reverse();

  // Robust Theil-Sen tempo estimation from matched pairs
  const exactMatched = pairs.filter(
    (p) => p.expIdx >= 0 && p.playIdx >= 0 && expList[p.expIdx].midi === playList[p.playIdx].midi
  );
  const tempoSource = exactMatched.length >= 2 ? exactMatched : pairs.filter((p) => p.expIdx >= 0 && p.playIdx >= 0);

  const slopes = [];
  for (let a = 0; a < tempoSource.length; a++) {
    for (let b = a + 1; b < Math.min(tempoSource.length, a + 8); b++) {
      const db = expList[tempoSource[b].expIdx].startBeat - expList[tempoSource[a].expIdx].startBeat;
      const dt = playList[tempoSource[b].playIdx].startSec - playList[tempoSource[a].playIdx].startSec;
      if (db >= 0.45 && dt > 0.08) {
        const spb = dt / db;
        if (spb >= 0.18 && spb <= 2.5) slopes.push(spb);
      }
    }
  }

  const secPerBeat = slopes.length > 0 ? median(slopes) : 60 / targetTempo;
  const estimatedBpm = Math.round(60 / secPerBeat);

  const intercepts = tempoSource.map((p) => playList[p.playIdx].startSec - expList[p.expIdx].startBeat * secPerBeat);
  const t0 = intercepts.length > 0 ? median(intercepts) : playList[0].startSec;

  // Evaluate each aligned score note & extra note
  const alignedScore = [];
  const extraNotes = [];
  let prevAlignedExp = null;
  let prevAlignedPlay = null;

  let correctCount = 0;
  let timingCount = 0;
  let wrongCount = 0;
  let missedCount = 0;

  for (const p of pairs) {
    if (p.expIdx >= 0 && p.playIdx >= 0) {
      const exp = expList[p.expIdx];
      const play = playList[p.playIdx];
      const semitoneDiff = play.midi - exp.midi;

      // Local IOI timing check (resistant to an isolated earlier pause!)
      let timingDeltaSec = 0;
      let timingOk = true;
      let timingLabel = 'In Time';

      if (prevAlignedExp !== null && prevAlignedPlay !== null) {
        const db = exp.startBeat - prevAlignedExp.startBeat;
        const dt = play.startSec - prevAlignedPlay.startSec;
        if (db > 0.05) {
          const expectedDt = db * secPerBeat;
          timingDeltaSec = dt - expectedDt;
          const ratioErr = Math.abs(dt / expectedDt - 1);
          if (Math.abs(timingDeltaSec) > tolerances.sec && ratioErr > tolerances.ratio) {
            timingOk = false;
            timingLabel = timingDeltaSec < 0
              ? `Rushed (${Math.round(Math.abs(timingDeltaSec) * 1000)}ms early)`
              : `Dragged (${Math.round(timingDeltaSec * 1000)}ms late)`;
          }
        }
      }

      let status = 'correct';
      if (semitoneDiff !== 0) {
        status = 'wrong';
        wrongCount++;
      } else if (!timingOk) {
        status = 'timing';
        timingCount++;
      } else {
        status = 'correct';
        correctCount++;
      }

      alignedScore.push({
        index: p.expIdx,
        expected: exp,
        played: play,
        status,
        semitoneDiff,
        timingDeltaSec: Number(timingDeltaSec.toFixed(3)),
        timingLabel: semitoneDiff !== 0 ? `Played ${play.name}` : timingLabel,
        expectedSec: Number((t0 + exp.startBeat * secPerBeat).toFixed(3)),
      });

      prevAlignedExp = exp;
      prevAlignedPlay = play;
    } else if (p.expIdx >= 0) {
      const exp = expList[p.expIdx];
      missedCount++;
      alignedScore.push({
        index: p.expIdx,
        expected: exp,
        played: null,
        status: 'missed',
        semitoneDiff: null,
        timingDeltaSec: 0,
        timingLabel: 'Missed',
        expectedSec: Number((t0 + exp.startBeat * secPerBeat).toFixed(3)),
      });
    } else if (p.playIdx >= 0) {
      const play = playList[p.playIdx];
      const approxBeat = Math.max(0, (play.startSec - t0) / secPerBeat);
      const measure = Math.floor(approxBeat / timeSig[0]) + 1;
      extraNotes.push({
        played: play,
        approxBeat: Number(approxBeat.toFixed(2)),
        measure,
      });
    }
  }

  const exactPitchCount = correctCount + timingCount;
  const pitchAccuracy = Math.round((exactPitchCount / N) * 100);
  const rhythmAccuracy = exactPitchCount > 0 ? Math.round((correctCount / exactPitchCount) * 100) : 0;
  const completeness = Math.round(((N - missedCount) / N) * 100);
  const extraPenalty = Math.min(22, (extraNotes.length / N) * 30);

  const overallScore = Math.round(
    clamp(pitchAccuracy * 0.58 + rhythmAccuracy * 0.27 + completeness * 0.15 - extraPenalty, 0, 100)
  );
  const grade = scoreToGrade(overallScore);

  let verdict = '';
  let verdictStatus = 'fail';
  if (overallScore >= 92 && wrongCount === 0 && missedCount === 0 && extraNotes.length === 0) {
    verdict = 'Played Properly! Spot-on pitch and steady rhythm.';
    verdictStatus = 'pass';
  } else if (overallScore >= 82 && wrongCount <= 1 && missedCount <= 1) {
    verdict = 'Played Properly — Good performance with minor imperfections.';
    verdictStatus = 'pass';
  } else if (overallScore >= 62) {
    verdict = 'Partially Accurate — Review the highlighted notes and timing below.';
    verdictStatus = 'partial';
  } else {
    verdict = 'Needs Practice — Several pitch or rhythm mismatches detected.';
    verdictStatus = 'fail';
  }

  // Generate concise, musician-friendly coaching bullets
  const feedback = [];

  for (const item of alignedScore) {
    if (item.status === 'wrong') {
      const dir = item.semitoneDiff > 0 ? `+${item.semitoneDiff}` : `${item.semitoneDiff}`;
      const hint =
        Math.abs(item.semitoneDiff) === 1
          ? ' (check sharp/flat accidental)'
          : Math.abs(item.semitoneDiff) === 12
          ? ' (wrong octave)'
          : '';
      feedback.push(
        `Measure ${item.expected.measure}, Beat ${item.expected.beatInMeasure}: Played ${item.played.name} instead of ${item.expected.name} (${dir} st${hint}).`
      );
    } else if (item.status === 'missed') {
      feedback.push(
        `Measure ${item.expected.measure}, Beat ${item.expected.beatInMeasure}: Missed ${item.expected.name}.`
      );
    } else if (item.status === 'timing') {
      feedback.push(
        `Measure ${item.expected.measure}, Beat ${item.expected.beatInMeasure} (${item.expected.name}): ${item.timingLabel}.`
      );
    }
  }

  for (const ex of extraNotes) {
    feedback.push(
      `Measure ${ex.measure}: Extra note ${ex.played.name} detected at ${ex.played.startSec.toFixed(2)}s.`
    );
  }

  if (feedback.length === 0) {
    feedback.push(
      `All ${N} notes matched with accurate pitch and consistent rhythm at ~${estimatedBpm} BPM.`
    );
  } else {
    const tempoDiffPct = Math.round(((estimatedBpm - targetTempo) / targetTempo) * 100);
    if (Math.abs(tempoDiffPct) >= 10) {
      feedback.push(
        `Tempo note: You played at ~${estimatedBpm} BPM (${tempoDiffPct > 0 ? `${tempoDiffPct}% faster` : `${Math.abs(tempoDiffPct)}% slower`} than the ${targetTempo} BPM reference).`
      );
    }
  }

  return {
    overallScore,
    grade,
    verdict,
    verdictStatus,
    metrics: {
      pitchAccuracy,
      rhythmAccuracy,
      completeness,
      estimatedBpm,
      targetTempo,
    },
    counts: {
      totalExpected: N,
      correct: correctCount,
      timing: timingCount,
      wrong: wrongCount,
      missed: missedCount,
      extra: extraNotes.length,
    },
    alignedScore,
    extraNotes,
    feedback: feedback.slice(0, 12),
    secPerBeat,
    t0,
  };
}
