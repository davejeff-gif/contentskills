#!/usr/bin/env node
// Start a project from recorded footage (a talking head):
//   node pipeline/footage.mjs <project> <video file> [words.json] [--theme <theme>] [--style profile|<name>]
// (no style unless asked: a style that sets colours must match the theme, see styleProblems in check.mjs)
// Copies the video in as 1080x1920, finds the face through it, and — if there is no storyboard
// yet — writes a starter one with the theme's base treatment so a video can be made straight away.
// Word timings: pass a words.json ({words: [{text, start, end}]}); without one the clip is transcribed
// locally (pipeline/transcribe.py). For a raw recording, tighten it first: npm run cut (pipeline/cut.mjs).
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {themePath} from '../library/_shared/themes.js';
import {root} from './check.mjs';
import {effectsPython} from './tools.mjs';
import {DEFAULT_THEME} from './timeline.js';
import {projectLanguage, transcribe} from './cut.mjs';

const SUBJECT_SAMPLE_STEP = .5;      // seconds between the entries of a fixed subject track

/** "x,y,w,h" as fractions of the frame (the area to keep clear in a clip with no face), or an Error. */
export function parseSubject(text) {
  const box = String(text ?? '').split(',').map(Number);
  if (box.length !== 4 || box.some(v => !Number.isFinite(v) || v < 0 || v > 1)) throw Error(`--subject wants four numbers from 0 to 1, "x,y,w,h" (got "${text}").`);
  const [x, y, w, h] = box;
  if (w <= 0 || h <= 0 || x + w > 1 || y + h > 1) throw Error(`--subject ${text} is empty or runs off the frame.`);
  return {x, y, w, h};
}

/** faces.json for a clip with no face: the subject box (record art, a product) held still for the whole clip, so
 *  graphics, zooms and the quality check keep it clear exactly as they would a face. `age` 0: it is always really there. */
export function subjectTrack(subject, duration, fps = 30) {
  const steps = Math.max(1, Math.ceil(duration / SUBJECT_SAMPLE_STEP));
  const track = Array.from({length: steps + 1}, (_, i) => [+Math.min(duration, i * SUBJECT_SAMPLE_STEP).toFixed(3), subject.x, subject.y, subject.w, subject.h, 0]);
  return {duration: +duration.toFixed(3), fps, width: 1080, height: 1920, track, bounds: {...subject}, subject: true};
}

function durationOf(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {encoding: 'utf8'});
  const seconds = parseFloat(r.stdout);
  if (r.status !== 0 || !Number.isFinite(seconds) || seconds <= 0) throw Error(`Could not read the length of ${file}.`);
  return seconds;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) try {
  const args = process.argv.slice(2), themeFlag = args.indexOf('--theme');
  const theme = themeFlag >= 0 ? args.splice(themeFlag, 2)[1] : DEFAULT_THEME;
  const styleAt = args.indexOf('--style'), styleFlag = styleAt >= 0 ? args.splice(styleAt, 2)[1] : null;
  // --music: a clip with no face and no speech (a track card). The track plays as it is, nothing is transcribed or
  // captioned, and the --subject box (the record art) is kept clear the way a face would be.
  const musicFlag = args.indexOf('--music'), music = musicFlag >= 0; if (music) args.splice(musicFlag, 1);
  const subjectFlag = args.indexOf('--subject'), subject = subjectFlag >= 0 ? parseSubject(args.splice(subjectFlag, 2)[1]) : null;
  if (music && !subject) throw Error('--music needs --subject x,y,w,h: the part of the frame to keep clear (the record art), as fractions of the frame.');
  if (subject && !music) throw Error('--subject is only for --music clips; a talking head is found by face detection.');
  const uncutFlag = args.indexOf('--uncut'), uncut = uncutFlag >= 0 || music; if (uncutFlag >= 0) args.splice(uncutFlag, 1);
  const [project, video, words] = args;
  if (!/^[a-z0-9-]+$/.test(project || '') || !video) throw Error('Usage: node pipeline/footage.mjs <project> <video file> [words.json] [--theme <theme>] [--uncut] [--music --subject x,y,w,h]');
  // The clean-up cut (silences, fillers, false starts, -14 LUFS) comes first: footage takes its clean.mp4, never a raw take.
  // --uncut is only for clips that are already edited or too short to cut; it is recorded in the storyboard.
  const clean = join(root, 'projects', project, 'edit', 'clean.mp4');
  if (!uncut && resolve(video) !== clean) throw Error(`Cut the raw take first:\n  npm run cut ${project} ${video}\nthen: npm run footage ${project} projects/${project}/edit/clean.mp4 projects/${project}/edit/words.json\n(Only for a clip that is already edited or too short to cut: add --uncut.)`);
  const dir = join(root, 'projects', project); mkdirSync(dir, {recursive: true});
  const run = (command, args, what) => { if (spawnSync(command, args, {stdio: 'inherit'}).status !== 0) throw Error(what + ' failed.'); };
  // Fill a 9:16 frame: scale up to cover, crop the overflow. A Mac's video chip does it about four times as fast, and at
  // this quality its picture measures the same as libx264's at crf 17; where the chip cannot, libx264 does it as everywhere else.
  const fill = encoder => ['-v', 'error', '-y', '-i', resolve(video), '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30', ...encoder, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', join(dir, 'footage.mp4')];
  const onChip = process.platform === 'darwin' && spawnSync('ffmpeg', fill(['-c:v', 'h264_videotoolbox', '-q:v', '75']), {stdio: 'ignore'}).status === 0;
  if (!onChip) run('ffmpeg', fill(['-c:v', 'libx264', '-crf', '17']), 'Preparing the footage');
  if (music) writeFileSync(join(dir, 'faces.json'), JSON.stringify(subjectTrack(subject, durationOf(join(dir, 'footage.mp4')))));
  else run(effectsPython(), [join(root, 'pipeline/faces.py'), join(dir, 'footage.mp4'), join(dir, 'faces.json'), join(root, 'library/models/yunet/face_detection_yunet_2026may.onnx')], 'Face detection');
  const language = projectLanguage(project);
  if (music) writeFileSync(join(dir, 'words.json'), JSON.stringify({words: []}) + '\n');      // nothing is said: no captions
  else if (words) copyFileSync(resolve(words), join(dir, 'words.json'));
  else transcribe(join(dir, 'footage.mp4'), join(dir, 'words.json'), {language});      // locally, with faster-whisper
  const faces = JSON.parse(readFileSync(join(dir, 'faces.json'), 'utf8')), file = join(dir, 'storyboard.json');
  // How bright is the picture where the captions sit (a white top, a pale wall)? White letters with no box of their own
  // need a contrast of 3:1, which fails once the background's relative luminance passes 0.3. Measured twice a second on
  // the caption band, and kept in faces.json so `npm run check` can refuse an unreadable caption style before the make.
  const band = spawnSync('ffmpeg', ['-v', 'error', '-i', join(dir, 'footage.mp4'), '-vf', 'fps=2,crop=880:230:100:1440,scale=1:1,format=gray', '-f', 'rawvideo', '-'], {maxBuffer: 1 << 24}).stdout ?? Buffer.alloc(0);
  const luminance = [...band].map(g => { const v = g / 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; });
  faces.captionBand = {light: luminance.length ? +(luminance.filter(l => l > .3).length / luminance.length).toFixed(2) : 0, samples: luminance.length};
  writeFileSync(join(dir, 'faces.json'), JSON.stringify(faces));
  if (!existsSync(file)) {
    // A neutral starting point that exists in every theme: its first caption style and two text effects.
    const themeDir = join(root, 'library', themePath(theme));
    if (!existsSync(themeDir)) throw Error(`No such theme "${theme}".`);
    const styles = JSON.parse(readFileSync(join(themeDir, 'captions/catalog.json'), 'utf8')).items;
    const captions = (faces.captionBand.light > .15 && styles.find(i => i.backed) || styles[0]).id;      // bright behind the captions: start on a style with its own box
    const hasText = existsSync(join(themeDir, 'text/catalog.json'));
    // A music clip has no speech to plan beats around and no room for whooshes over the track: no plan, no automatic sounds.
    writeFileSync(file, JSON.stringify({
      title: project, theme, captions, ...(music ? {autoSounds: false} : {plan: 'plan.json'}),      // the visual plan comes first (AGENTS.md, "The visual plan"); check requires it
      ...(styleFlag ? {style: styleFlag} : {}),      // their own look, only when asked for: a style with colours belongs to one theme
      footage: {file: 'footage.mp4', duration: faces.duration, ...(music ? {music: true} : {})},
      zooms: [], effects: [], transitions: [],
      overlays: hasText && !music ? [{piece: 'text/corner-labels', start: 0, end: faces.duration}, {piece: 'text/keyword-slam', start: .3, end: Math.min(faces.duration, 2.3)}] : [],
    }, null, 2) + '\n');
    console.log(`Wrote a starter storyboard: projects/${project}/storyboard.json`);
  }
  if (uncut) {      // record the decision, so `npm run check` accepts a footage project without edit/edl.json
    const storyboard = JSON.parse(readFileSync(file, 'utf8'));
    storyboard.footage = {...storyboard.footage, uncut: true}; writeFileSync(file, JSON.stringify(storyboard, null, 2) + '\n');
  }
  console.log(`Ready. Preview: /pipeline/draft/?project=${project}   Make the video: npm run make ${project}`);
} catch (error) { console.error(error.message); process.exitCode = 1; }
