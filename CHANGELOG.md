# Changelog

## 0.3.2

**Captions follow the sentence.** Captions were filled word by word and cut
at any short pause, so a sentence could end up scattered - "close that I" |
"saw". Each stretch of speech is now cut as a whole: the fewest, fullest
captions that fit your limits, cut at full stops, then commas, then real
pauses, never stranding a single word, never ending a caption on a word like
"I", "the" or "to", and never splitting "no, no, no". A breath in the middle of
a sentence no longer splits it. On 8 minutes of real speech in Short form:
single stranded words 58 -> 33, captions ending on "I/the/to..." 121 -> 47.
Long form now keeps whole sentences together.

**The repeat counter is gone.** 0.3.1 merged a word said several times in a
row into one word with a count ("no x4"), joined with a no-break space. In the
sequence that read as words going missing and others coming out altered.
Every word now goes into the captions exactly as it was said, and nothing in
the shaping step rewrites a word.

## 0.3.1

**Nested sequences are heard.** Audio inside a nested sequence was skipped,
because a nest has no file of its own. A timeline whose dialogue lives in a
nest - with a noise bed or room tone as a plain clip - transcribed only the
noise and said "No speech was found". Nests are now opened up: their own audio
clips are placed on the timeline through the nest's position, trim and speed,
nests inside nests included. Muted tracks inside a nest stay muted.

**Noise reduction is gone.** Measured on real speech it made recognition
worse as often as better (wind 10 dB under the voice: 15.6% word errors
without it, 22.4% with it). The engine now hears the timeline as it is.
Pinning captions to the voice no longer needed it either: pauses are found by
measuring only the 100 Hz - 4 kHz band a voice lives in, which in noise pins
75% of caption starts within one frame of the voice, up from 65%.

**Fewer lost sentences.** Each piece goes to the engine with a quarter second
of silence either side - a piece starting abruptly inside noise was the usual
cause of the engine returning nothing. And speech that comes back with no
words is re-read when people talk in the background too, found as a long gap
between words that is mostly sound. Clean real speech: 4.7% word errors (was
5.2%). Voices 20 dB under the speaker: 29% (was 56%).

**Repeated words stay in.** "no no no" was cut down to one "no" by a rule
written for Whisper, which used to get stuck repeating itself. Parakeet does
not, so every repeat is kept. (0.3.1 also showed repeats once with a count;
0.3.2 removes that.)

**Updates keep the speech model.** The Setup.exe already skipped model files
that were installed and complete; this is now tested on every build by
installing the last release and then the new one, and failing if anything is
downloaded. The portable installers no longer delete the model when they
replace the panel.

## 0.3.0

A new speech engine, a small setup that fetches it, and captions that start
where the words start.

**Parakeet replaces Whisper, and Whisper is gone.** NVIDIA's Parakeet TDT
0.6B v3, run through sherpa-onnx. Whisper writes text first and works out the
timing afterwards, which is why Large v3 Turbo's captions drift; Parakeet
decides when each word happens as part of hearing it. It also punctuates and
capitalises, and does not make up sentences over silence. It covers English
and 24 other European languages and detects which by itself. There is no
model to choose any more: the Models tab, the model picker, the language list
and Translate to English are removed.

Why this model: the newest leaders on the Open ASR leaderboard (Nemotron 3.5
Transcribe, Qwen3-ASR) need a GPU server or a separate aligner for word
timing. Parakeet is the most accurate model that runs on an ordinary CPU in
Premiere and times words itself.

**The setup is small and downloads the model while installing.** About 640
MB, once, from a copy published with Captionist's releases (falling back to
the sherpa-onnx project's), with every file checked against a pinned SHA-256.
Updating or reinstalling does not fetch it again. If the setup cannot reach
the internet it still installs, and the panel offers **Download the speech
model** - resumable, checked the same way. The portable zip uses that button
too.

**Captions are pinned to the voice.** Every word edge next to a pause - where
captions appear and disappear - is moved onto the exact 10 ms the voice starts
or stops. Measured on real speech (160 sentences, 16 speakers, hand-labelled
word times): caption starts within one frame of the real onset went from 15%
to 86%, and with fan, hum and hiss under the voice from 11% to 65%. Edges are only ever moved across real silence, judged against
the few seconds around each word, so a gap inside a phrase cannot pull a
caption late and a noisy shot between quiet ones still has its pauses found.
On by default: Accuracy > Pin captions to the voice.

**No missing sentences.** The engine now and then returns nothing for a
whole sentence in the middle of a piece - caught by the Windows release check,
then seen on real speech too (21 words in an 8-minute test). Any stretch with
clear speech but no words is now decoded again on its own; on that test the
word error rate drops from 6.7% to 5.2%. Pieces are also shorter, 8-25 s.

**Long videos.** Pieces are cut in the middle of pauses and decoded a few
minutes at a time, so memory stays flat and the progress bar moves.

**macOS** gets the speech engine bundled too; only ffmpeg still comes from
Homebrew.

**Vocabulary** now only rewrites (`wrong -> right`); plain terms were hints
for Whisper and do nothing for Parakeet.

Also fixed: the speech meter returned no levels at sample rates where 10 ms is
an odd number of samples (the panel always uses 16 kHz, so it never hit this).

How it was checked: the real engine is run on test clips through the panel's
own code on Windows and macOS; on Windows it is also measured on the real
speech above and fails the build below a floor; and the built setup is
installed silently on a Windows runner, its downloaded model hash-checked, and
used to transcribe.

## 0.2.1

Fixes the pop on Premiere 26, from a real log.

**It picked the wrong clip.** The pop matched caption graphics on start time
alone, so a 35-second clip with no file behind it — a title, a nested
sequence — that happened to start at 0:00 was taken for "the caption
graphic". A graphic now counts only if it starts *and* ends where a caption
does, which is exactly what Premiere's Upgrade Caption to Graphic produces.
With nothing upgraded yet, it says to run that step instead of grabbing
something else.

**Premiere 26 will not export frames.** `exportFramePNG` throws "Unknown error
exception" in Premiere 26.0.1, so the render check cannot run there. 0.2.0
refused to pop at all in that case. Now the pop is applied on the clock
Premiere keeps keyframes on — the clip's media time — and marked
**unchecked**: the panel asks you to play the first caption, and **Remove
pop** takes it off if it did not work. Where frame export works, the full
render check runs exactly as before.

**One frame at a time.** Premiere may render an exported frame after the
export call returns. 0.2.0 fired several exports back to back and switched
the caption on and off around them, which changes the timeline under a render
that may still be running. Now each frame is exported on its own, the panel
waits until the file is complete before touching anything else, and the
caption and playhead are always put back, even if something fails. Frame
paths are built with Windows' own separator.

A new test runs the pop against a stand-in Premiere that renders 30 ms after
the export call returns: 0.2.0 had two renders in flight at once and changed
the timeline under them five times; 0.2.1 never does either. 70 tests pass.

## 0.2.0

Captions are real text now, Captionist listens past the background noise,
and captions can pop in over two or three frames, checked against
Premiere's own render.

### Captions go in as text, not pictures

The PNG route is gone completely: no more rendered images, no font scanner,
no look presets, no dissolves. Captions go into the sequence as a native
caption track — real text you can edit, restyle and spell-check in Premiere.
**Add captions to sequence** is now the main button. **Save .srt** is
unchanged.

### Focus on the voice

Before Whisper hears the timeline, the audio is cleaned up for speech.
Rumble, handling noise and mains hum below 80 Hz are filtered off, along with
hiss above 7.6 kHz. The steady background — fans, air conditioning, room tone
— is measured from the quietest parts of the timeline and turned down by up
to 15 dB wherever it outweighs the voice. The voice itself passes through.

Measured on real speech with fan rumble, hum and hiss added:

| Noise added | Noise in the pauses | Voice kept |
|---|---|---|
| Heavy (5 dB SNR) | −14.8 dB | 98.8% |
| Moderate (10 dB) | −14.4 dB | 99.5% |
| Light (20 dB) | −11.8 dB | 99.9% |

Clean audio comes back unchanged. It costs about twelve seconds per hour of
audio. The speech detector behind the hallucination guard now works on the
cleaned audio too, where the gap between voice and room is wider. Switch it
off with **Focus on the voice** in Accuracy.

### The pop

Each caption scales in over 2.5 frames by default (adjustable from 2 to 4):
70% on its first frame, a touch past full size, then settled. It grows around
the caption's own centre, so a caption at the bottom of the frame doesn't
jump upwards.

Premiere can't animate a caption track, and no script can turn captions into
graphics — Adobe has confirmed there is no captions API. So there is one step
in Premiere: select the captions and choose **Graphics and Titles › Upgrade
Caption to Graphic**, then press **Pop captions**.

**It is checked, not assumed.** Keyframes are where every earlier version of
animated captions went wrong: the reference never says what clock a keyframe
time is on, and keys on the wrong clock leave a caption invisible or stuck at
the wrong size. So the pop starts with an experiment on one caption. It
exports real frames through Premiere's renderer, with and without the caption,
and measures the caption from the difference. It tries each candidate clock
with a test animation — 40%, then 100% — and keeps the clock under which the
exported frames really show it. Then it pops every caption and checks the
result frame by frame, with a table in the panel showing what was asked for
against what Premiere rendered.

If Premiere stores the keyframes but doesn't render them on any clock — which
has been reported for some versions — every caption is put back exactly as it
was and the panel says so. **Remove pop** takes the pop off at any time.

### How this was tested

- `scripts/fake-premiere.mjs` is a stand-in for Premiere that really renders
  frames, with Motion scale, position and anchor applied as keyframed, and a
  hidden keyframe clock the pop has to discover from the pixels alone. The
  pop finds and verifies it under all four candidate clocks, gives up
  cleanly when keyframes never render, leaves footage untouched, and handles
  Premiere 25.3's `name.png.png` frame filenames.
- The panel itself was driven in Chromium with its pop calls routed into the
  real `Captionist.jsx` against that fake. Pressing **Pop captions** produced
  the verified table in the screenshots, and the renderer independently
  showed the first caption at 70%, 94%, 103%, 100%.
- 64 tests pass.

This has not been run inside a real Premiere — that can't be done from where
it was built. The pop's own check is the safeguard: it reports exactly what it
measured, and never leaves a pop in place that it could not confirm.

## 0.1.4

### Fades no longer run into each other

The dissolve renders, but two captions could end up on screen together,
blended, for too long. Two causes, one of them introduced in 0.1.2.

- **Captions were touching.** 0.1.2 added gap bridging, which closes a gap of
  a few frames so two captions do not flicker apart. That is right for cut
  captions and exactly wrong for dissolved ones: a Cross Dissolve at a shared
  edit point *is* a cross fade between the two clips, so both captions are on
  screen, blended into each other. It only fades from nothing when there is
  nothing on the other side of the cut. Placed captions are now pulled apart
  far enough for each fade to have empty timeline to work against.

  The spacing is applied to the placed clips, not to the cues — so the
  preview, the .srt and any corrections you typed keep the real speech timing,
  and changing the fade length never rebuilds your captions.

- **Premiere was using its own transition length.** When the call shape it
  accepted carried no duration, it fell back to its default — a full second.
  On a two second caption that is most of the caption spent mid-fade. Each
  transition is now measured after it is added and trimmed to the length asked
  for, and the log says when that happened.

- **Fade length is adjustable.** New slider in Look and motion, default
  0.10 s. A longer fade needs a slightly longer gap between captions, which is
  the trade being made.

A caption is never shortened below 0.24 s to make room — a gap is not worth
losing the caption for.

## 0.1.3

### Fades use Premiere's own Cross Dissolve

Keyframes were confirmed as the cause of captions that were placed,
selectable and invisible. A keyframe has to be written at a point on a clock,
and the reference never says which clock; a transition does not, because it
belongs to a clip edge. So the fade now goes through Premiere's own Cross
Dissolve and writes no opacity keyframes at all.

The other half of the difference is that this one can be checked.
`Track.transitions` is documented and readable, so a transition that did not
take is visible immediately — where `getKeys()` would happily report keyframes
that Premiere then declined to render.

- **Fade** needs no keyframes now. **Pop**, **Punch** and **Rise** keep them
  for the scale and position moves a transition cannot do, but hand their
  opacity to the dissolve.
- Adding a transition is not in the documented API, so it goes through QE,
  tries the call shapes that have existed across versions, and keeps whichever
  the track accepts — then counts the track's transitions to confirm.
- Fades are clamped to 80% of a caption's length, so a short one still sits
  still for a moment.
- If the dissolve cannot be added, it falls back to opacity keyframes and says
  so in the log rather than silently dropping the fade.
- **Fade with Premiere's own dissolve** in Look and motion turns it off.

Stills are the ideal case for this: a transition needs handles beyond the clip
edge, and a still image has unlimited ones.

## 0.1.2

### Still chasing: animated captions that are placed but invisible

0.1.1 fixed the time form `overwriteClip` is given, which was genuinely
wrong. It was not the whole story: the captions now land in the right place —
they can be selected on the timeline — and still render nothing, while the
same PNG dragged in by hand looks fine.

A clip that is present, selectable and invisible has a short list of causes.
This release addresses all three, and reports which one applied.

- **Keyframes on the wrong clock.** Every animation preset starts and ends at
  zero opacity. The scripting reference says a keyframe time is "when the
  keyframe should be added" and never says whether that is measured from the
  start of the sequence or the start of the clip. Get it wrong and every key
  falls outside the clip, the clip holds the nearest key's value, and that
  value is zero — present, selectable, invisible. The first caption is now a
  probe: its keys are written against the sequence clock and read back with
  `getKeys()`, and the clock whose keys Premiere keeps is the one used for the
  rest. The log says which won.
- **Never invisible as a failure mode.** If neither clock survives the check,
  the keyframes are removed and the property is put back to rest, so the
  captions are static and *visible* rather than animated and absent. The panel
  says so plainly instead of claiming success.
- **Captions under the picture.** The target track was the highest existing
  video track, whether or not it was free. If that track held footage,
  `overwriteClip` destroyed it; if the only free track was below the picture,
  the captions were placed perfectly and covered up. Captions now go on the
  highest *empty* video track, and a new one is added above when every track
  is occupied.
- **A track with its output switched off** renders nothing while its clips
  still select normally. That is now detected and switched back on.

If your timeline still has invisible captions from an earlier version, delete
them and insert again — or select them and use Remove Attributes to strip the
opacity keyframes.

## 0.1.1

### Fixed: animated captions landed at 00:00:00

**Add animated to sequence** rendered its PNGs and imported them, but they did
not appear where they belonged — dragging the same files in by hand worked.
Six calls into Premiere's scripting API were wrong, and the first of them
accounts for the symptom entirely.

- `Track.overwriteClip`'s time argument is documented as **ticks**, and it was
  being given seconds. A caption at 0.5 s became 0.5 ticks — about two
  billionths of a second — so every graphic was placed at the very start of the
  timeline, each one overwriting the last. Adobe's own example in the same
  reference passes seconds, so rather than guess, Captionist now places the
  clip, checks where it actually landed, and keeps whichever form works for the
  rest of the run.
- `ProjectItem.setInPoint`/`setOutPoint` also take ticks, despite the parameter
  being named `seconds`. Without this the stills kept Premiere's default
  duration instead of the caption's.
- `importFiles` was passed `null` for the destination bin, so the items landed
  wherever Premiere chose; the lookup that followed only searched the project
  root and could miss them. Imports now go straight into the target bin and the
  lookup walks the whole tree.
- `Sequence.createCaptionTrack`'s third argument is a caption **format**, not a
  boolean.
- `setValueAtKey`'s `updateUI` is an Integer, not a Boolean, and `addKey` is
  documented to throw on non-colour properties — so `setValueAtKey` does the
  work and `addKey` is only a best-effort nudge. Keyframe support is checked
  first, and what Premiere actually stored is read back into the panel log.
- If the first few captions cannot be placed where they were asked to go,
  the run stops and says so, instead of stacking the whole set at the head of
  the timeline.

### Added: correct captions before committing them

Captions can be edited in place in the preview. This matters most for the
animated route, where the text is baked into a PNG — after that, a typo means
re-rendering the whole run.

- Click a caption and type. Enter commits, Escape restores, Tab moves to the
  next caption, so a correction pass is a keyboard job.
- A spelling fix keeps the original word timings exactly. Adding or removing
  words redistributes the caption's own span across the new words in proportion
  to their length, so the caption still starts and ends where it did and
  nothing after it moves.
- Typed line breaks are honoured; otherwise corrected text is re-wrapped, and
  is allowed extra lines rather than overflowing the ones the preset allows.
- Corrected captions are marked, counted, and can all be reverted at once.
  Re-shaping rebuilds captions from the transcript and cannot carry corrections
  across, so it asks before discarding them.

## 0.1.0

First release. Transcription end to end, subtitles out.

- Local transcription with whisper.cpp — nothing is uploaded, and the only
  network request is fetching the model you pick.
- Model manager: download, resume, remove, disk usage, or point at your own
  `.bin`. Models are kept outside the extension folder so updates cannot
  delete them.
- Timeline audio rendered to one continuous 16 kHz mono stream, honouring
  in-points, clip speed, overlap and muted tracks, decoding only the span the
  timeline actually uses.
- Word-level timing via `--dtw`, with tokens reassembled into words and
  out-of-order or missing timings repaired.
- Short form and long form caption shaping, with scored break points, widow
  control and frame snapping. Re-shaping is instant and never re-runs the model.
- SRT and VTT output, imported into the project and attached as a caption
  track where Premiere allows it.
- Progress, cancel and stall detection on every long-running step.
- ffmpeg and whisper-cli built into the Windows release; nothing is downloaded
  at install time.

### Animated captions

- Caption graphics drawn by the panel at the sequence's own resolution, in
  three looks: Clean, Punch and Boxed. Size, position, distance from edge,
  highlight colour and uppercase are adjustable, with a live preview.
- Five animation presets (none, fade, pop, punch, rise) applied as keyframes
  on Premiere's own Motion and Opacity properties rather than as a rendered
  frame sequence. An intensity slider scales how far each property departs
  from rest, and entrance/exit are capped at 80% of a caption's life so short
  captions still animate properly.
- Per-word highlighting: a multi-word caption becomes one graphic per word,
  each starting when that word is spoken.
- The caption-track and .srt routes are unchanged, for when editable text
  matters more than motion.

### Typography

- Full font control: every font installed on the machine, with the weights and
  italics it genuinely has. Choosing a family repopulates the style list from
  that family, so a weight the font does not ship can never be selected.
- The list starts with **Don't change**, which leaves the look preset's font
  alone.
- Letter spacing, line height, text colour, outline colour and thickness, and
  drop shadow are all exposed alongside the existing size, position and
  highlight controls.
- Fonts are found by reading the font files themselves, since a browser cannot
  enumerate system fonts: each file's `name` and `OS/2` tables are parsed for
  family, style, weight and italic, reading a few kilobytes rather than the
  whole file. Scanning is deferred until the section is opened and can be
  re-run from a button.
- Letter spacing is applied by hand rather than through `ctx.letterSpacing`,
  which is newer than the engine inside some Premiere versions. Doing it
  manually also keeps measurement and drawing in agreement, which is what
  centring and per-word highlighting depend on.
