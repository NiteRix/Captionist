# Captionist

Automatic subtitles for Adobe Premiere Pro, transcribed on your own machine.

No account. No sign-in. No upload. No per-minute billing. Your audio never
leaves your computer — the only network request Captionist ever makes is
fetching the speech model you asked for.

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
4. Open the **Models** tab and download a speech model.

No admin rights, no UAC prompt — it installs into your own user folder.

### macOS

1. Download the portable zip, unpack it, double-click **`Install-Mac.command`**.
   If macOS blocks it, right-click the file and choose **Open**.
2. `brew install ffmpeg whisper-cpp` — macOS binaries are not bundled yet.
3. Restart Premiere Pro, then pick a model in the **Models** tab.

---

## Models

Models are **not** bundled. They run from about 75 MB to 3 GB, and which one
suits you depends entirely on your machine and your patience, so Captionist
downloads the one you pick.

| Model | Roughly | Notes |
|---|---|---|
| Tiny | 75 MB | Fastest, rough. Fine for rough cuts. |
| Base | 142 MB | Quick and usable. |
| Small | 466 MB | Good accuracy, still fast. |
| **Large v3 Turbo** | 1.6 GB | **Best balance for most people.** |
| Large v3 Turbo (compressed) | ~550 MB | Nearly the same, much smaller. |
| Large v3 | 2.9 GB | Best accuracy, slowest. |

Sizes are approximate; the panel shows the real figure from the server before
downloading anything.

Models live in `%APPDATA%\Captionist\models` (macOS:
`~/Library/Application Support/Captionist/models`) — deliberately **outside**
the extension folder, because installing an update deletes that folder and
would otherwise throw away a multi-gigabyte download every time.

`.en` models are English-only and a little sharper on English than the
multilingual ones of the same size.

---

## Use

1. Open the sequence.
2. Pick a model and a caption style.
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
stream honouring in-points, clip speed and overlap. Whisper gets one
continuous take, which keeps its context across cuts and means every timestamp
it returns is already a timeline timestamp.

**Transcription.** whisper.cpp runs locally, with `--dtw` for proper
word-level timing. Segment-level timing is not enough when a caption holds
three words for under a second.

**Shaping.** Words become captions by greedy accumulation with *scored break
points* — a full stop beats a comma, which beats a long pause, which beats
simply running out of room. Plus widow control so a single short word is not
left stranded, and frame snapping so Premiere never sees a part-frame
boundary.

**Noise.** Before Whisper listens, the timeline audio is cleaned up for
speech. Anything below 80 Hz — rumble, handling noise, mains hum — is filtered
off, along with hiss above 7.6 kHz. Then the steady background is measured
from the quietest parts of the timeline and subtracted, frequency by
frequency, by up to 15 dB. Where the voice is far louder than the room it
passes through untouched. Measured on real speech with fan rumble, hum and
hiss added at a 10 dB signal-to-noise ratio, the noise in the pauses drops by
about 14 dB and the voice comes out 99.5% the same as it went in. Clean audio
comes back unchanged. It takes about twelve seconds per hour of audio.

Steady noise is what this removes. Music, crosstalk or a dog barking are not
steady, and are left to the hallucination guard. Switch it off with **Focus on
the voice** in Accuracy.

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
- A few GB of disk for whichever model you choose.
- CPU only — no GPU needed, and none is used.

Rough speeds on a modern CPU: tiny ~10–20× realtime, base ~7–12×,
small ~3–5×, large-v3-turbo ~3–5×, large-v3 ~0.5–1×.

## Not yet

- **A pop without the Upgrade step.** That needs an API Premiere does not
  have yet.
- **macOS binaries.** Homebrew for now.
- **Speaker labels.**

## Building

```bash
node scripts/check-syntax.mjs   # parse everything, check the manifest
node scripts/test.mjs           # word parsing and caption shaping
scripts/sync-common.sh          # report drift against Silencer's shared files

scripts/build-ffmpeg.sh windows ffmpeg-out/ffmpeg.exe   # needs mingw-w64
pwsh scripts/build-whisper.ps1 -Output whisper-out/whisper-cli.exe   # needs MSVC
```

whisper has to be built with MSVC on Windows rather than cross-compiled: ggml's
Windows thread-throttling code uses `THREAD_POWER_THROTTLING_STATE`, which
mingw-w64 v11 headers do not define.

## Shared code

`extension/js/common/`, `extension/jsx/common/` and `scripts/build-ffmpeg.sh`
are vendored from [Silencer](https://github.com/NiteRix/Silencer) rather than
shared through a submodule. Each file carries a header naming its origin, and
`scripts/sync-common.sh` reports when upstream has moved on. CI runs it as an
advisory check — divergence is sometimes correct.

## Licence

Captionist is MIT — see [LICENSE](LICENSE).

It bundles [ffmpeg](https://ffmpeg.org) (LGPL v2.1) and
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT); both ship their
licence and build recipe alongside the binary in `extension/bin/`. Whisper
models are MIT, published by OpenAI.
