# Captionist

Automatic subtitles for Adobe Premiere Pro, transcribed on your own machine.

No account. No sign-in. No upload. No per-minute billing. No model to pick:
the setup installs the speech engine — NVIDIA's **Parakeet TDT 0.6B v3** —
and downloads its model for you. Your audio never leaves your computer.

Captions start where the words start. Parakeet times each word as it
recognises it rather than guessing afterwards, and Captionist then pins every
caption edge that sits next to a pause onto the exact 10 ms where the voice
begins or ends.

Two shapes of caption: **short form**, a few words at a time for vertical
video, and **long form**, normal readable subtitles. Both adjustable. Captions
go in as real, editable text, and can pop in over two or three frames.

Sibling to [Silencer](https://github.com/NiteRix/Silencer), which cuts the
silence out of a timeline. They install separately and neither needs the other.

---

## Install

### Windows

1. Download `Captionist-x.y.z-Setup.exe` from the
   [Releases page](https://github.com/NiteRix/Captionist/releases) and run it.
2. Restart Premiere Pro.
3. `Window > Extensions > Captionist`.
4. **Transcribe sequence.**

The setup itself is small. While installing, it downloads the speech model
(about 640 MB, once), checks every file against a pinned SHA-256, and puts it
in place; updating or reinstalling does not download it again. If you install
offline, the panel shows **Download the speech model** the first time you open
it. No admin rights, no UAC prompt — it installs into your own user folder.

### macOS

1. Download the portable zip, unpack it, double-click **`Install-Mac.command`**.
   If macOS blocks it, right-click the file and choose **Open**.
2. `brew install ffmpeg` — the speech engine is bundled, ffmpeg is not yet.
3. Restart Premiere Pro, open Captionist and press **Download the speech
   model** (about 640 MB, once).

---

## Speech engine

**Parakeet TDT 0.6B v3** (NVIDIA, CC-BY-4.0), run through
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). It punctuates and
capitalises, does not invent sentences over silence the way Whisper can, and
detects the language by itself among: English, German, French, Spanish,
Italian, Portuguese, Dutch, Polish, Russian, Ukrainian, Swedish, Danish,
Finnish, Czech, Slovak, Slovenian, Croatian, Romanian, Hungarian, Bulgarian,
Greek, Estonian, Latvian, Lithuanian and Maltese.

Why this model: as of late 2026 the most accurate open models on the Open ASR
leaderboard — Nemotron 3.5 Transcribe, Qwen3-ASR — need a GPU server, or a
second model to work out word timing. Parakeet is the most accurate one that
runs on an ordinary CPU inside Premiere *and* times every word itself, which
is what captions live or die by.

It is the only engine. There is no model to choose and no Models tab.

---

## Use

1. Open the sequence.
2. Pick a caption style.
3. **Transcribe sequence.**
4. Adjust the shape if you want — the preview updates instantly, without
   re-running the model.
5. Fix anything the model misheard: click a caption in the preview and type.
6. **Add captions to sequence**, or **Save .srt** to take elsewhere.
7. Optional: make them pop in — see below.

### Correcting the transcript

Click any caption in the preview and edit it in place. Enter commits, Escape
puts the line back, Tab moves to the next caption so a whole pass can be done
from the keyboard. Corrected captions are marked, and **Revert edits** puts
every one of them back.

Captions stay editable in Premiere too, but fixing them here is one pass
instead of hunting through the timeline.

Correcting spelling keeps the original word timings exactly. Adding or
removing words redistributes the caption's own span across the new words in
proportion to their length, so the caption still starts and ends where it did
and nothing after it moves. Re-shaping (changing a slider or the style) rebuilds
captions from the transcript and cannot carry corrections across, so it asks
first.

### Short form vs long form

| | Short form | Long form |
|---|---|---|
| Words per caption | 3 | 12 |
| Characters per line | 16 | 42 |
| Lines | 1 | 2 |
| Time on screen | 0.3–1.2 s | 1.0–6.0 s |
| Break after a pause of | 0.25 s | 0.40 s |

Picking a style resets the sliders to its numbers; changing any slider
afterwards is yours to keep. Re-shaping never re-runs the model, so it is
instant.

---

## How it works

**Audio.** Every source file on the audio tracks is decoded once, only across
the span the timeline actually uses, then painted into a single 16 kHz mono
stream honouring in-points, clip speed and overlap. **Nested sequences are
opened up:** their own audio clips are placed on your timeline through the
nest's position, trim and speed, nests inside nests included, so dialogue that
lives in a nest is heard. Muted tracks inside a nest stay muted. The engine gets one
continuous take, and every timestamp that comes back is already a timeline
timestamp.

**Transcription.** The timeline is cut into pieces of 8–25 seconds, always in
the middle of a pause and never through a word, and handed to the engine a few
minutes at a time so the progress bar moves and memory stays flat however long
the video is. Each piece's word times are shifted back onto the timeline.

**Timing.** Parakeet is a transducer: it decides when each piece of a word
happens as part of recognising it, in 80 ms steps, so its timing is native
rather than reconstructed afterwards. That is good to about two frames. The
moments people notice — a caption appearing, a caption leaving — almost
always sit next to a pause, and a pause can be located in the audio to 10 ms.
So **Pin captions to the voice** (Accuracy, on by default) moves each word
edge that borders at least 40 ms of real silence onto the exact point the
voice rises or falls. It only ever shortens a word across silence, so a gap
inside a phrase — the closure before a hard consonant — cannot drag a caption
late, and "silence" is judged against the few seconds around each word, so a
noisy shot between quiet ones still has its pauses found.

Measured on real speech — 160 sentences from 16 speakers (the TIMIT sample,
every word's start and end hand-labelled), joined into one 8-minute timeline
and run through Captionist's own pipeline. A caption edge is a word with a
pause before it (starts) or after it (ends):

| | Caption starts within 1 frame | within 2 frames | Caption ends within 1 frame |
|---|---|---|---|
| Parakeet alone, clean | 8% | 23% | 28% |
| **Pinned, clean** | **85%** | **93%** | 50% |
| Parakeet alone, with fan, hum and hiss 10 dB under the voice | 9% | 23% | 30% |
| **Pinned, same noise** | **75%** | **91%** | 36% |

Word error rate on the same audio: 4.7% clean, 8.1% with the noise. Ends
look worse than they are: hand labels put the end of a word like "had" after
its silent closure and tiny release, up to a fifth of a second past the last
audible sound, while a caption should go when the sound does — and holds
0.16 s after it anyway. `scripts/eval-real-speech.mjs` reruns all of this,
and CI runs it on every build with the real Windows engine.

Pauses are found by measuring only the band a voice lives in (100 Hz – 4 kHz),
so fan rumble, hum and hiss do not hide them. That is for measuring only; the
engine always hears the real audio.

**Nothing goes missing.** The engine sometimes returns nothing for a whole
sentence. Two things deal with that. Every piece is handed over with a
quarter second of silence either side — a piece that starts abruptly inside
noise is the usual trigger. And after the first pass, speech that came back
with no words is read again on its own: stretches of sound bordered by quiet,
and, when people are talking in the background and nothing is ever quiet,
long gaps between words that are mostly sound. With voices 20 dB under the
speaker that recovers about a third of the words (word errors 56% → 29%).

Mid-phrase word times are left to the engine.

**Repeats.** Every word that was said goes into the captions as it was
said — "no, no, no" stays three words. Nothing is merged or rewritten.

**Shaping.** Each stretch of speech between long silences is cut into
captions as a whole, not filled up word by word. Of every way to cut it that
fits the limits, Captionist takes the one with the fewest, fullest captions,
cut where speech cuts - a full stop, then a comma, then a pause - and
penalises a single stranded word, a caption ending on a word that leans into
the next ("close that I | saw" becomes "close that | I saw."), and splitting
a repeated word ("no, no, no" stays together). A pause where the sentence
carries on counts for much less than punctuation, so a breath does not split
a sentence. Frame snapping keeps Premiere from seeing a part-frame boundary.

**Noise.** The engine hears your timeline exactly as it is. Earlier
versions ran a noise-reduction pass first; measured on real speech it made
recognition worse as often as better (wind at 10 dB: 15.6% word errors without
it, 22.4% with it), so it is gone. Parakeet copes with steady noise on its own.
Other people talking over the speaker is the hard case: under background
voices the engine sometimes returns nothing for a whole stretch, so those
stretches are re-read — see below.

**Insertion.** Captions go into the sequence as a native caption track: real
text, editable and styled in Premiere like any other captions. **Save .srt**
writes the same captions to a file instead.

### Making them pop

Premiere cannot animate a caption track, and its scripting API has no way to
turn captions into graphics. So the pop takes one step in Premiere:

1. **Add captions to sequence.**
2. Select the captions and choose **Graphics and Titles › Upgrade Caption to
   Graphic**. Premiere turns each one into an editable text graphic.
3. Press **Pop captions** in Captionist.

Each caption then scales in over the length you set — 2.5 frames by default:
70% on its first frame, a touch past full size, then settled at 100%. It
scales around the caption's own centre, so a caption at the bottom of the
frame grows in place rather than jumping upwards. **Remove pop** takes it off
again.

**How it knows the pop works.** Keyframes are where every earlier attempt at
animated captions went wrong: the scripting reference never says what clock a
keyframe time is measured on, and keys on the wrong clock either do nothing or
hold a caption at the wrong size for its whole life. So Captionist does not
guess. On one caption it exports real frames through Premiere's own renderer,
with and without the caption, and measures the difference. It tries each
candidate clock with an unmistakable test — the caption held at 40%, then 100%
— and keeps the clock under which the exported frames really show that. Only
then does it pop every caption, and it checks the result frame by frame,
showing you what it asked for against what Premiere rendered.

If Premiere stores the keyframes but does not render them on any clock —
which has been reported for some versions — every caption is put back as it
was and the panel says so. Nothing is left half-done.

**Premiere 26** will not export frames from a script, so the check cannot run
there. The pop is still applied, on the clock Premiere keeps keyframes on, and
marked **unchecked**: play the first caption to see it, and press **Remove
pop** if it did not work.

---

## Requirements

- Premiere Pro 2019 (13.0) or newer.
- Windows 10+ or macOS 10.14+.
- About 700 MB of disk, and a one-time 640 MB download while installing.
- CPU only — no GPU needed, and none is used. Parakeet runs at roughly 6×
  realtime on four ordinary CPU cores: about ten seconds per minute of video.

## Not yet

- **A pop without the Upgrade step.** That needs an API Premiere does not
  have yet.
- **ffmpeg on macOS.** Homebrew for now; the speech engine is bundled.
- **Speaker labels.**

## Building

```bash
node scripts/check-syntax.mjs   # parse everything, check the manifest
node scripts/test.mjs           # word parsing and caption shaping
scripts/sync-common.sh          # report drift against Silencer's shared files

scripts/fetch-engine.sh windows engine-out    # sherpa-onnx + Parakeet, checksummed
node scripts/smoke-engine.mjs engine-out engine-out-test   # run it through the panel's code
scripts/build-ffmpeg.sh windows ffmpeg-out/ffmpeg.exe   # needs mingw-w64
```

CI publishes the four model files once, as the `model-parakeet-tdt-0.6b-v3`
release of this repository, which is where the setup downloads them from (the
sherpa-onnx project's copy is the fallback). It then installs the built setup
silently on a Windows runner, checks every downloaded file's hash, and
transcribes the model's test clips with the copy it installed.

## Shared code

`extension/js/common/`, `extension/jsx/common/` and `scripts/build-ffmpeg.sh`
are vendored from [Silencer](https://github.com/NiteRix/Silencer) rather than
shared through a submodule. Each file carries a header naming its origin, and
`scripts/sync-common.sh` reports when upstream has moved on. CI runs it as an
advisory check — divergence is sometimes correct.

## Licence

Captionist is MIT — see [LICENSE](LICENSE).

It bundles [ffmpeg](https://ffmpeg.org) (LGPL v2.1) and
[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0), and downloads
NVIDIA's [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)
model, licensed under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/).
