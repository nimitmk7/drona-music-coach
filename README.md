# Drona Music Coach (iPhone PWA)

Scan a photo of sheet music, play on your piano or keyboard, and get instant pitch, rhythm, timing, missed-note, and extra-note feedback right in **iPhone Safari** or **iPhone Chrome** — no App Store required.

## Install on iPhone (Add to Home Screen)
1. Open the hosted HTTPS URL in **Safari** (or **Chrome** on iOS 16.4+).
2. Tap **Share** (the square with the upward arrow).
3. Tap **Add to Home Screen** → **Add**.
4. Launch **Drona** full-screen from your Home Screen (works offline after first load).

## Features
- **Song Link & Audio → Sheet Music Generator** ([`src/transcriber.js`](./src/transcriber.js)): Paste a direct `.mp3`/`.wav`/`.m4a` link, YouTube/Spotify/Apple Music link, upload a song file, or listen to a song playing nearby to auto-detect BPM, Key Signature (Krumhansl-Schmuckler), Clef, and generate downloadable engraved sheet music ready to practice.
- **In-Browser Computer Vision OMR** ([`src/omr.js`](./src/omr.js)): Adaptive thresholding, 5-line staff & ledger-line detection/removal, filled & hollow notehead recognition, stem/beam classification, and clef/key-aware pitch mapping.
- **Real-Time & File Piano Audio DSP** ([`src/audioDsp.js`](./src/audioDsp.js)): 8192-point Radix-2 FFT with iterative harmonic matching pursuit (supports chords and repeated notes), zero-feedback iPhone microphone capture, and built-in piano synthesis.
- **Tempo-Adaptive Performance Grading** ([`src/evaluator.js`](./src/evaluator.js)): Needleman-Wunsch sequence alignment + Theil-Sen BPM estimation, annotated sheet music, piano roll alignment, and measure-by-measure practice notes.

## Run Tests Locally
```bash
node tests/run_tests.mjs
```
