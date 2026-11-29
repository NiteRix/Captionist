# Screenshots

Renders of the real panel — `extension/index.html` with its actual CSS and all
of its scripts — driven by `scripts/make-screenshots.mjs`. Only the CEP bridge
is stubbed.

The caption previews are genuine output. The harness feeds word timings to the
real `chunker.js` and then hands the result to the panel through
`window.__panel`, so what you see is the panel's own rendering rather than the
harness drawing a lookalike. The same 37 words produce 5 long-form cues and 16
short-form cues; that difference is the whole feature, so it is worth seeing it
come from the actual code.

| File | State |
|---|---|
| `1-long-form.png` | The built-in engine picked, long form captions, normal subtitle rhythm |
| `2-short-form.png` | Short form, a few words at a time |
| `3-review.png` | Correcting the transcript in place before the captions go in |
| `4-pop.png`, `4-pop-card.png` | The pop, run and verified |
| `5-accuracy.png` | Vocabulary, voice focus, pinning captions to the voice, hallucination guard, doubtful-word flag |
| `6-model-missing.png`, `7-model-download.png` | A copy installed offline: the panel offers the model download, then fetches it |

`3-review.png` is a real edit session: the harness types a correction through
the panel's own edit path (`Their was` → `There was`), which is why that row
carries the edited marker while `hole` is still underlined as doubtful.

`4-pop.png` goes further than the others. Pressing **Pop captions** runs the
real `pop.js` in the panel, whose host calls go into the real `Captionist.jsx`
running against `scripts/fake-premiere.mjs` — a stand-in for Premiere that
genuinely renders frames, with Motion's scale, position and anchor applied as
keyframed. The table is the panel finding the keyframe clock and checking the
pop frame by frame on those exported frames. It is the same path the pop takes
in Premiere, with the fake in Premiere's place.

Transcription itself is not exercised here — that needs whisper-cli and a
downloaded model, neither of which belongs in a screenshot harness.
