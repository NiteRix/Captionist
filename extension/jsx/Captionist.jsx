/*
 * Captionist - automatic subtitles for Adobe Premiere Pro.
 * Host-side (ExtendScript) half.
 *
 * Reads the sequence so the panel knows what audio to transcribe, and puts the
 * finished subtitles back. Everything public returns a JSON string, because
 * that is all CSInterface.evalScript can carry.
 */

// @include "common/json2.jsx"

$.captionist = (function () {

    var TICKS_PER_SECOND = 254016000000;

    var log = [];
    function note(msg) { log.push(String(msg)); }

    function reply(obj) {
        obj.log = log;
        var s;
        try { s = JSON.stringify(obj); }
        catch (e) { s = '{"ok":false,"error":"Could not serialise result: ' + e + '"}'; }
        log = [];
        return s;
    }

    function fail(msg, extra) {
        var o = extra || {};
        o.ok = false;
        o.error = String(msg);
        return reply(o);
    }

    /* ---------------------------------------------------------------- time */

    function timeToSec(t) {
        if (t === undefined || t === null) { return 0; }
        try {
            if (t.ticks !== undefined && t.ticks !== null) {
                var n = Number(t.ticks);
                if (!isNaN(n)) { return n / TICKS_PER_SECOND; }
            }
        } catch (e) {}
        try {
            var s = parseFloat(t.seconds);
            if (!isNaN(s)) { return s; }
        } catch (e2) {}
        var direct = Number(t);
        return isNaN(direct) ? 0 : direct / TICKS_PER_SECOND;
    }

    function safeCall(obj, name) {
        try { if (obj && typeof obj[name] === 'function') { return obj[name](); } } catch (e) {}
        return null;
    }

    function activeSequence() {
        try { return app.project.activeSequence; } catch (e) { return null; }
    }

    function sequenceFps(seq) {
        try {
            var tb = Number(seq.timebase);
            if (tb > 0) { return TICKS_PER_SECOND / tb; }
        } catch (e) {}
        return 30;
    }

    /* ---------------------------------------------------------------- ping */

    function ping() {
        var seq = activeSequence();
        return reply({
            ok: true,
            app: String(app.version),
            hasSequence: !!seq,
            sequenceName: seq ? String(seq.name) : '',
            scriptVersion: '0.3.1'
        });
    }

    /* -------------------------------------------------------- sequence info */

    function describeClip(clip, trackIndex, clipIndex) {
        var rec = {
            track: trackIndex,
            index: clipIndex,
            name: '',
            start: timeToSec(clip.start),
            end: timeToSec(clip.end),
            inPoint: timeToSec(clip.inPoint),
            outPoint: timeToSec(clip.outPoint),
            speed: 1,
            disabled: false,
            mediaPath: ''
        };
        try { rec.name = String(clip.name); } catch (e) {}
        try { rec.disabled = (clip.disabled === true); } catch (e1) {}

        var sp = safeCall(clip, 'getSpeed');
        var spn = Number(sp);
        if (!isNaN(spn) && spn > 0) { rec.speed = spn; }

        try {
            var pi = clip.projectItem;
            if (pi) {
                var p = pi.getMediaPath();
                rec.mediaPath = p ? String(p) : '';
            }
        } catch (e2) {}
        return rec;
    }

    /** The Sequence a nested clip stands for, or null for anything else. */
    function sequenceOf(projectItem) {
        try {
            if (!projectItem || typeof projectItem.isSequence !== 'function' || !projectItem.isSequence()) {
                return null;
            }
            var all = app.project.sequences;
            var n = (all.numSequences !== undefined) ? all.numSequences : all.length;
            for (var i = 0; i < n; i++) {
                try {
                    if (all[i].projectItem && all[i].projectItem.nodeId === projectItem.nodeId) { return all[i]; }
                } catch (e) {}
            }
        } catch (e2) {}
        return null;
    }

    /**
     * A nested sequence has no file of its own, so its audio would be
     * skipped and a timeline whose dialogue lives in a nest would come back
     * with "no speech". Instead, the nest's own audio clips are mapped onto
     * this timeline - through the nest clip's position, its in-point inside
     * the nest and its speed - and nests inside nests are followed too.
     *
     * outer: the nest clip as describeClip() sees it, in parent time.
     */
    function expandNest(seq, outer, depth, out) {
        var lo = outer.inPoint, hi = outer.inPoint + (outer.end - outer.start) * outer.speed;
        var nt = 0, t, c;
        try { nt = seq.audioTracks.numTracks; } catch (e) { nt = 0; }
        for (t = 0; t < nt; t++) {
            var track = seq.audioTracks[t];
            if (safeCall(track, 'isMuted') === true) { continue; }
            var cn = 0;
            try { cn = track.clips.numItems; } catch (e1) { cn = 0; }
            for (c = 0; c < cn; c++) {
                var clip = track.clips[c];
                if (!clip) { continue; }
                var d = describeClip(clip, outer.track, outer.index);
                var a = Math.max(d.start, lo), b = Math.min(d.end, hi);
                if (b <= a) { continue; }
                var m = {
                    track: outer.track,
                    index: outer.index,
                    name: outer.name + ' > ' + d.name,
                    start: outer.start + (a - lo) / outer.speed,
                    end: outer.start + (b - lo) / outer.speed,
                    inPoint: d.inPoint + (a - d.start) * d.speed,
                    outPoint: d.inPoint + (b - d.start) * d.speed,
                    speed: d.speed * outer.speed,
                    disabled: d.disabled || outer.disabled,
                    mediaPath: d.mediaPath,
                    nested: depth
                };
                if (!m.mediaPath) {
                    var inner = depth < 6 ? sequenceOf(clip.projectItem) : null;
                    if (inner) { expandNest(inner, m, depth + 1, out); continue; }
                }
                out.push(m);
            }
        }
    }

    function getSequenceInfo() {
        var seq = activeSequence();
        if (!seq) {
            return fail('No sequence is open. Open a sequence in Premiere and try again.');
        }

        var info = {
            ok: true,
            name: String(seq.name),
            sequenceID: '',
            fps: sequenceFps(seq),
            duration: 0,
            audioTracks: [],
            videoTrackCount: 0,
            frameWidth: 1920,
            frameHeight: 1080,
            warnings: []
        };

        try { info.sequenceID = String(seq.sequenceID); } catch (e) {}
        try { info.videoTrackCount = seq.videoTracks.numTracks; } catch (e1) {}
        try {
            var st = seq.getSettings();
            info.frameWidth = Number(st.videoFrameWidth) || 1920;
            info.frameHeight = Number(st.videoFrameHeight) || 1080;
        } catch (eF) {
            info.frameWidth = 1920;
            info.frameHeight = 1080;
        }
        try {
            var endRaw = seq.end;
            var endSec = (endRaw && endRaw.ticks !== undefined)
                ? timeToSec(endRaw) : Number(endRaw) / TICKS_PER_SECOND;
            if (!isNaN(endSec) && endSec > 0) { info.duration = endSec; }
        } catch (e2) {}

        var n = 0;
        try { n = seq.audioTracks.numTracks; } catch (e3) { n = 0; }
        var total = 0, withMedia = 0, nests = 0, t, c;

        for (t = 0; t < n; t++) {
            var track = seq.audioTracks[t];
            var rec = { index: t, name: '', muted: false, clips: [] };
            try { rec.name = String(track.name); } catch (e4) {}
            try { rec.muted = (safeCall(track, 'isMuted') === true); } catch (e5) {}

            var cn = 0;
            try { cn = track.clips.numItems; } catch (e6) { cn = 0; }
            for (c = 0; c < cn; c++) {
                try {
                    var clip = track.clips[c];
                    if (!clip) { continue; }
                    var d = describeClip(clip, t, c);
                    var nest = d.mediaPath ? null : sequenceOf(clip.projectItem);
                    var parts = [d];
                    if (nest) {
                        parts = [];
                        expandNest(nest, d, 1, parts);
                        nests++;
                        note('Nested sequence "' + d.name + '": ' + parts.length + ' audio clip(s) inside.');
                    }
                    for (var p = 0; p < parts.length; p++) {
                        rec.clips.push(parts[p]);
                        total++;
                        if (parts[p].mediaPath) { withMedia++; }
                    }
                } catch (e7) {
                    note('Skipped audio clip ' + t + '/' + c + ': ' + e7);
                }
            }
            info.audioTracks.push(rec);
        }

        if (total === 0) {
            info.warnings.push('This sequence has no audio clips, so there is nothing to transcribe.');
        } else if (withMedia === 0) {
            info.warnings.push('None of the audio clips resolve to a file on disk (merged clips ' +
                               'or offline media).');
        } else if (withMedia < total) {
            info.warnings.push((total - withMedia) + ' of ' + total +
                               ' audio clips have no file on disk and were skipped.');
        }

        if (!info.duration || info.duration <= 0) {
            var maxEnd = 0, i, j;
            for (i = 0; i < info.audioTracks.length; i++) {
                for (j = 0; j < info.audioTracks[i].clips.length; j++) {
                    if (info.audioTracks[i].clips[j].end > maxEnd) {
                        maxEnd = info.audioTracks[i].clips[j].end;
                    }
                }
            }
            info.duration = maxEnd;
        }

        return reply(info);
    }

    /* ------------------------------------------------------- bringing it in */

    function findOrCreateBin(name) {
        var root = app.project.rootItem, i, child;
        for (i = 0; i < root.children.numItems; i++) {
            child = root.children[i];
            try {
                if (child.type === ProjectItemType.BIN && String(child.name) === name) { return child; }
            } catch (e) {}
        }
        try { return root.createBin(name); }
        catch (e2) { note('Could not create bin "' + name + '": ' + e2); return null; }
    }

    function projectItemCount() {
        try { return app.project.rootItem.children.numItems; } catch (e) { return -1; }
    }

    /**
     * Brings the subtitle file into the project, and attaches it as a caption
     * track when Premiere allows it.
     *
     * Importing always works; the caption track does not exist on every
     * version, so its absence is reported rather than treated as a failure -
     * the file is on disk either way and can be dragged in by hand.
     */
    function importSubtitles(optsJson) {
        var opts;
        try { opts = JSON.parse(optsJson); }
        catch (e) { return fail('Could not read the options sent by the panel: ' + e); }

        if (!opts.path) { return fail('No subtitle file was given.'); }

        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }

        var before = projectItemCount();
        var imported = false;
        try { imported = app.project.importFiles([opts.path], true, null, false); }
        catch (e1) { return fail('Premiere would not import the subtitle file: ' + e1); }

        if (!imported && projectItemCount() === before) {
            return fail('Premiere reported that it could not import the subtitle file.');
        }

        /* find what just arrived */
        var item = null;
        try {
            var root = app.project.rootItem;
            var wanted = String(opts.path).replace(/^.*[\\\/]/, '');
            for (var i = root.children.numItems - 1; i >= 0; i--) {
                var child = root.children[i];
                try {
                    if (String(child.name) === wanted) { item = child; break; }
                } catch (e2) {}
            }
        } catch (e3) {}

        if (item && opts.binName) {
            var bin = findOrCreateBin(opts.binName);
            if (bin) {
                try { item.moveBin(bin); } catch (e4) { note('Could not move into the bin: ' + e4); }
            }
        }

        var attached = false;
        var attachError = '';
        if (item && opts.attach !== false) {
            try {
                if (typeof seq.createCaptionTrack === 'function') {
                    // (projectItem, startAtTime in seconds, [captionFormat]).
                    // The format is optional and defaults to Subtitle; passing
                    // a boolean here, as this once did, is not a format.
                    seq.createCaptionTrack(item, 0);
                    attached = true;
                } else {
                    attachError = 'This version of Premiere has no scriptable caption track.';
                }
            } catch (e5) {
                attachError = String(e5);
            }
        }

        if (!attached && attachError) { note('Caption track not created: ' + attachError); }

        return reply({
            ok: true,
            imported: true,
            attached: attached,
            attachError: attachError,
            bin: opts.binName || ''
        });
    }

    /* ------------------------------------------------------------- the pop */

    /*
     * Premiere's caption tracks cannot be animated, and there is no scripting
     * API that turns captions into graphics (Adobe has said so). So the pop
     * works on what Premiere's own "Upgrade Caption to Graphic" produces: one
     * text graphic per caption, on a video track. A 2-3 frame scale keyframe
     * on each graphic's Motion is the pop.
     *
     * The keyframes are the hard part. The reference never says what clock a
     * keyframe time is on, and keys on the wrong clock land outside the clip
     * and do nothing - or worse. So the panel drives these functions as an
     * experiment: write keys on one caption, export real frames through
     * Premiere's renderer, measure how big the text actually came out, and
     * only then pop the rest. These functions do the Premiere half of that;
     * pop.js does the measuring.
     */

    function secToTime(sec) {
        var t = new Time();
        try { t.ticks = String(Math.round(sec * TICKS_PER_SECOND)); }
        catch (e) { t.seconds = sec; }
        return t;
    }

    function timeToTicks(t) {
        try {
            if (t && t.ticks !== undefined && t.ticks !== null) {
                var n = Number(t.ticks);
                if (!isNaN(n)) { return n; }
            }
        } catch (e) {}
        return Math.round(timeToSec(t) * TICKS_PER_SECOND);
    }

    function ticksPerFrame(seq) {
        try { var tb = Number(seq.timebase); if (tb > 0) { return tb; } } catch (e) {}
        return Math.round(TICKS_PER_SECOND / 30);
    }

    function clipCount(track) {
        try { return track.clips.numItems; } catch (e) { return 0; }
    }

    function mediaPathOfClip(clip) {
        try { var p = clip.projectItem.getMediaPath(); return p ? String(p) : ''; }
        catch (e) { return ''; }
    }

    /** Finds a component on a track item by any of several names. */
    function componentNamed(clip, names) {
        var n = 0;
        try { n = clip.components.numItems; } catch (e) { return null; }
        for (var i = 0; i < n; i++) {
            try {
                var comp = clip.components[i];
                var name = String(comp.displayName);
                for (var j = 0; j < names.length; j++) {
                    if (name === names[j]) { return comp; }
                }
            } catch (e1) {}
        }
        return null;
    }

    function propertyNamed(component, names) {
        if (!component) { return null; }
        var n = 0;
        try { n = component.properties.numItems; } catch (e) { return null; }
        for (var i = 0; i < n; i++) {
            try {
                var prop = component.properties[i];
                var name = String(prop.displayName);
                for (var j = 0; j < names.length; j++) {
                    if (name === names[j]) { return prop; }
                }
            } catch (e1) {}
        }
        return null;
    }

    /*
     * Motion is localised, so matching on the English name alone would quietly
     * do nothing on a non-English Premiere. Falling back to its usual place in
     * the component list is crude but beats silence.
     */
    function motionComponent(clip) {
        var c = componentNamed(clip, ['Motion', 'Bewegung', 'Mouvement', 'Movimiento', 'Movimento']);
        if (c) { return c; }
        try { return clip.components[1]; } catch (e) { return null; }
    }

    function motionProp(clip, which) {
        var m = motionComponent(clip);
        if (which === 'scale') { return propertyNamed(m, ['Scale', 'Skalierung', 'Échelle', 'Escala', 'Scala']); }
        if (which === 'anchor') {
            return propertyNamed(m, ['Anchor Point', 'Ankerpunkt', 'Point d’ancrage', 'Point d\'ancrage',
                                     'Punto de anclaje', 'Punto di ancoraggio']);
        }
        return propertyNamed(m, ['Position', 'Posizione', 'Posición']);
    }

    /** The clip a target describes, found again by track and start. */
    function targetClip(seq, target) {
        var track = null;
        try { track = seq.videoTracks[target.track]; } catch (e) { return null; }
        var tpf = ticksPerFrame(seq), want = Number(target.start), n = clipCount(track), i, c;
        for (i = 0; i < n; i++) {
            try {
                c = track.clips[i];
                if (Math.abs(timeToTicks(c.start) - want) < tpf / 2) { return c; }
            } catch (e1) {}
        }
        return null;
    }

    function describeTarget(clip, trackIndex) {
        return {
            track: trackIndex,
            start: String(timeToTicks(clip.start)),
            end: String(timeToTicks(clip.end)),
            inPoint: String(timeToTicks(clip.inPoint))
        };
    }

    /**
     * Which clips to pop: the selected video clips if there are any, otherwise
     * text graphics that start AND end where a caption does.
     *
     * Matching both ends matters. Upgraded captions keep their caption's exact
     * span, while a title, adjustment layer or nested sequence that merely
     * happens to start at 0:00 does not end where a caption ends.
     *
     * opts = { cues: [[startSec, endSec]] }   (cueStarts: [sec] still accepted)
     */
    function popTargets(optsJson) {
        var opts = {};
        try { opts = JSON.parse(optsJson || '{}'); } catch (e) {}
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }

        var tpf = ticksPerFrame(seq);
        var tracks = 0, t, i, c, n;
        try { tracks = seq.videoTracks.numTracks; } catch (e1) {}

        var selected = [];
        for (t = 0; t < tracks; t++) {
            n = clipCount(seq.videoTracks[t]);
            for (i = 0; i < n; i++) {
                try {
                    c = seq.videoTracks[t].clips[i];
                    // Footage has a file behind it; caption graphics do not.
                    // A selection that sweeps up the picture must not pop it.
                    if (c.isSelected && c.isSelected() && !mediaPathOfClip(c)) { selected.push(describeTarget(c, t)); }
                } catch (e2) {}
            }
        }

        var targets = selected, source = 'selection';
        if (!targets.length) {
            // Graphics have no file behind them; footage does. Of the tracks
            // holding graphics that start where captions start, take the one
            // with the most - upgraded captions all land on one track.
            var spans = opts.cues || [];
            if (!spans.length && opts.cueStarts) {
                for (i = 0; i < opts.cueStarts.length; i++) { spans.push([opts.cueStarts[i], null]); }
            }
            var slack = tpf * 2;
            var best = [], found;
            for (t = 0; t < tracks; t++) {
                found = [];
                n = clipCount(seq.videoTracks[t]);
                for (i = 0; i < n; i++) {
                    try {
                        c = seq.videoTracks[t].clips[i];
                        if (mediaPathOfClip(c)) { continue; }
                        var s = timeToTicks(c.start), e = timeToTicks(c.end);
                        for (var k = 0; k < spans.length; k++) {
                            if (Math.abs(spans[k][0] * TICKS_PER_SECOND - s) > slack) { continue; }
                            if (spans[k][1] !== null && Math.abs(spans[k][1] * TICKS_PER_SECOND - e) > slack) { continue; }
                            found.push(describeTarget(c, t));
                            break;
                        }
                    } catch (e3) {}
                }
                if (found.length > best.length) { best = found; }
            }
            targets = best;
            source = 'matched';
        }

        var width = 1920, height = 1080;
        try { width = Number(seq.frameSizeHorizontal) || width; } catch (e4) {}
        try { height = Number(seq.frameSizeVertical) || height; } catch (e5) {}

        return reply({
            ok: true,
            targets: targets,
            source: source,
            ticksPerFrame: String(tpf),
            fps: sequenceFps(seq),
            width: width,
            height: height
        });
    }

    /*
     * Frame export, one call per frame, and nothing else in the same call.
     *
     * exportFramePNG may hand the render to a background thread and return
     * before the frame is written - Adobe does not say. Changing the timeline
     * while that render is in flight (moving the playhead to the next frame,
     * switching the caption back on) is exactly the kind of thing that can
     * take Premiere down. So each of these does one small thing, and the panel
     * waits for the exported file to be complete on disk before it asks for
     * anything else.
     */

    function qeSequence() {
        try { app.enableQE(); return qe.project.getActiveSequence(); } catch (e) { return null; }
    }

    /** opts = { target, hidden } - shows or hides the caption being checked. */
    function popShow(optsJson) {
        var opts;
        try { opts = JSON.parse(optsJson); } catch (e) { return fail('Bad options: ' + e); }
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }
        var clip = targetClip(seq, opts.target);
        if (!clip) { return fail('The caption being checked has moved or gone.'); }
        try { clip.disabled = !!opts.hidden; }
        catch (e1) { return fail('Could not ' + (opts.hidden ? 'hide' : 'show') + ' the caption: ' + e1); }
        return reply({ ok: true, hidden: !!opts.hidden });
    }

    /** opts = { time: ticks, path } - exports exactly one frame. */
    function popExport(optsJson) {
        var opts;
        try { opts = JSON.parse(optsJson); } catch (e) { return fail('Bad options: ' + e); }
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }
        var qeSeq = qeSequence();
        if (!qeSeq || typeof qeSeq.exportFramePNG !== 'function') {
            return fail('This Premiere cannot export frames from a script, so the pop cannot be checked.');
        }
        var tc = '', ok = false;
        try {
            seq.setPlayerPosition(String(opts.time));
            tc = String(qeSeq.CTI.timecode);
            ok = qeSeq.exportFramePNG(tc, opts.path) !== false;
        } catch (e1) { note('Frame export failed at ' + tc + ': ' + e1); }
        return reply({ ok: true, exported: ok, timecode: tc });
    }

    /** opts = { time: ticks | null } - reads the playhead, or puts it back. */
    function popPlayer(optsJson) {
        var opts = {};
        try { opts = JSON.parse(optsJson || '{}'); } catch (e) {}
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }
        try {
            if (opts.time !== undefined && opts.time !== null) { seq.setPlayerPosition(String(opts.time)); }
            return reply({ ok: true, time: String(timeToTicks(seq.getPlayerPosition())) });
        } catch (e1) { return reply({ ok: true, time: null }); }
    }

    /** Seconds on the chosen clock for the start of the clip. */
    function clockBase(clip, clock) {
        if (clock === 'media') { return timeToSec(clip.inPoint); }
        if (clock === 'sequence') { return timeToSec(clip.start); }
        if (clock === 'local3600') { return 3600; }
        return 0;
    }

    /** Moves the anchor to `center` without moving the picture at all. */
    function anchorAt(clip, center) {
        var anchor = motionProp(clip, 'anchor'), pos = motionProp(clip, 'position');
        if (!anchor || !pos) { return 'no anchor point to centre the pop on'; }
        try {
            if (anchor.isTimeVarying() || pos.isTimeVarying()) { return 'position is already animated, left alone'; }
            var a0 = anchor.getValue(), p0 = pos.getValue();
            anchor.setValue([center[0], center[1]], 1);
            pos.setValue([center[0] + (p0[0] - a0[0]), center[1] + (p0[1] - a0[1])], 1);
            return null;
        } catch (e) { return 'could not move the anchor: ' + e; }
    }

    /**
     * opts = { targets, clock, keys: [{ t: seconds from the clip's start, scale }], center: [x, y] | null }
     */
    function popKeys(optsJson) {
        var opts;
        try { opts = JSON.parse(optsJson); } catch (e) { return fail('Bad options: ' + e); }
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }

        var written = 0, failed = 0, firstError = '', i, k, clip, scale, base, t;
        for (i = 0; i < opts.targets.length; i++) {
            clip = targetClip(seq, opts.targets[i]);
            scale = clip ? motionProp(clip, 'scale') : null;
            if (!scale) { failed++; if (!firstError) { firstError = clip ? 'no Scale property' : 'clip not found'; } continue; }
            try {
                // Start from rest every time, so a retry never stacks keys.
                scale.setTimeVarying(false);
                scale.setValue(100, 1);
                if (opts.center) {
                    var why = anchorAt(clip, opts.center);
                    if (why && !firstError) { firstError = why; }
                }
                scale.setTimeVarying(true);
                base = clockBase(clip, opts.clock);
                for (k = 0; k < opts.keys.length; k++) {
                    t = secToTime(base + opts.keys[k].t);
                    try { scale.addKey(t); } catch (eA) {}
                    scale.setValueAtKey(t, opts.keys[k].scale, 1);
                }
                written++;
            } catch (e2) {
                failed++;
                if (!firstError) { firstError = String(e2); }
            }
        }
        return reply({ ok: true, written: written, failed: failed, firstError: firstError });
    }

    /** Takes the pop off again: scale back to 100, anchor back to the middle. */
    function popClear(optsJson) {
        var opts;
        try { opts = JSON.parse(optsJson); } catch (e) { return fail('Bad options: ' + e); }
        var seq = activeSequence();
        if (!seq) { return fail('No sequence is open.'); }
        var cleared = 0, i, clip, scale;
        for (i = 0; i < opts.targets.length; i++) {
            clip = targetClip(seq, opts.targets[i]);
            if (!clip) { continue; }
            scale = motionProp(clip, 'scale');
            try { scale.setTimeVarying(false); scale.setValue(100, 1); cleared++; } catch (e1) {}
            if (opts.recenter !== false) { anchorAt(clip, [0.5, 0.5]); }
        }
        return reply({ ok: true, cleared: cleared });
    }

    return {
        ping: ping,
        getSequenceInfo: getSequenceInfo,
        importSubtitles: importSubtitles,
        popTargets: popTargets,
        popShow: popShow,
        popExport: popExport,
        popPlayer: popPlayer,
        popKeys: popKeys,
        popClear: popClear
    };

}());
