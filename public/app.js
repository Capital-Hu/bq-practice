import { chances, draw } from './draw.js';
import { englishOnly, storyKeys } from './stories.js';
import { toWav } from './wav.js';

const TARGET_SECONDS = 90; // the clock turns red after this
const FOLLOW_UP_SECONDS = 60; // same, for follow-up questions
const SKIP_RECENT = 5;     // a drawn topic can't come back for this many draws
const MIN_WORDS = 15;      // shorter recordings are not sent for feedback automatically
const MIN_FOLLOW_UP_WORDS = 5;
const $ = (id) => document.getElementById(id);

const state = {
  topics: [], stories: {}, takes: [],
  view: 'practice',
  current: null,        // { topic, question, parent }; parent is a take id when this is a follow-up question
  thread: null,         // id of the main answer whose follow-ups come next
  show: { question: false, topic: false }, // hidden until asked for, as in a real interview
  recent: [],           // topic ids already drawn, newest last
  showStory: false,
  showTakes: false,     // the list of recordings under a question
  openTakes: new Set(), // take ids that are expanded
  phase: 'idle',        // idle | starting | recording | saving
  unsaved: null,        // { blob, seconds, topic, question, parent } when an upload failed
  busy: new Map(),      // take id -> 'running' | error message, for transcripts
  reviewing: new Map(), // same, for AI feedback
  editing: null,        // { key, title, original, text } while a story is being edited
  autoReview: localStorage.getItem('autoReview') !== 'off',
};
let recorder = null;

/** Tiny element builder. Strings become text nodes, so nothing is ever parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

async function api(path, options) {
  const res = await fetch(`/api/${path}`, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const when = (iso) => new Date(iso).toLocaleString('en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const topicOf = (id) => state.topics.find((t) => t.id === id);
const takesOf = (id) => state.takes.filter((t) => t.topic === id && !t.parent);
const followUpsOf = (id) => state.takes.filter((t) => t.parent === id).reverse(); // oldest first
/** Follow-up questions the AI asked about an answer that have no recording yet. */
function pendingFollowUps(id) {
  const answered = new Set(followUpsOf(id).map((t) => t.question));
  return (state.takes.find((t) => t.id === id)?.review?.followUps ?? []).filter((q) => !answered.has(q));
}
const wordsIn = (take) => (take.segments ?? []).map((s) => s.text).join(' ').split(/\s+/).filter(Boolean).length;
const locked = () => state.phase !== 'idle' || state.unsaved !== null;

// ---- Question audio ----

// macOS also lists sound-effect voices, which are no use for an interview.
const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Fred|Good News|Jester|Junior|Kathy|Organ|Ralph|Superstar|Trinoids|Whisper|Wobble|Zarvox)$/;
const voices = () => speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en') && v.localService && !NOVELTY.test(v.name));

/** The volume slider's position, 5 to 100. */
const volume = () => Number(localStorage.getItem('volume')) || 100;

/** Read the question aloud with the chosen voice, or the first good built-in one. */
function speak() {
  if (locked() || !state.current) return;
  speechSynthesis.cancel();
  const list = voices();
  const said = new SpeechSynthesisUtterance(state.current.question);
  said.lang = 'en-US';
  said.volume = (volume() / 100) ** 2; // squared, so the slider sounds even to the ear
  said.voice = list.find((v) => v.name === localStorage.getItem('voice'))
    ?? list.find((v) => /premium|enhanced/i.test(v.name)) ?? list.find((v) => v.name.startsWith('Samantha')) ?? null;
  said.onerror = (e) => { if (!['canceled', 'interrupted'].includes(e.error)) toast('Could not play the question. Click “Show question” to read it.'); };
  speechSynthesis.speak(said);
}

/** Speech can't change volume midway, so letting go of the slider plays the question again. */
function volumeSlider() {
  return h('label', { class: 'muted volume' }, 'Volume ',
    h('input', { type: 'range', min: 5, max: 100, step: 5, value: volume(),
      oninput: (e) => localStorage.setItem('volume', e.target.value), onchange: speak }));
}

function voicePicker() {
  const list = voices();
  const chosen = localStorage.getItem('voice') ?? '';
  return list.length > 0 && h('label', { class: 'muted voice' }, 'Voice ',
    h('select', { onchange: (e) => { localStorage.setItem('voice', e.target.value); e.target.blur(); speak(); } },
      h('option', { value: '' }, 'Default'),
      list.map((v) => h('option', { value: v.name, selected: v.name === chosen }, v.name))));
}

// ---- Recording ----

async function startRecording() {
  if (locked()) return;
  speechSynthesis.cancel(); // keep the interviewer's voice out of the recording
  state.phase = 'starting';
  render();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    document.querySelectorAll('audio').forEach((a) => a.pause());

    const media = new MediaRecorder(stream);
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaStreamSource(stream).connect(analyser);
    const chunks = [];
    media.ondataavailable = (e) => chunks.push(e.data);
    media.onstop = () => finishRecording(chunks);
    stream.getAudioTracks()[0].onended = () => stopRecording(); // microphone unplugged
    media.start(1000);

    recorder = { media, stream, context, analyser, started: performance.now(), ...state.current };
    recorder.timer = setInterval(tick, 100);
    state.phase = 'recording';
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    state.phase = 'idle';
    toast(e.name === 'NotAllowedError' ? 'Microphone access is blocked. Allow it in the address bar and in System Settings › Privacy & Security › Microphone.'
      : e.name === 'NotFoundError' ? 'No microphone found.' : `Could not start recording: ${e.message}`);
  }
  render();
}

function tick() {
  const el = $('clock');
  if (!el || !recorder) return;
  const seconds = (performance.now() - recorder.started) / 1000;
  el.textContent = clock(seconds);
  el.classList.toggle('over', seconds > (recorder.parent ? FOLLOW_UP_SECONDS : TARGET_SECONDS));
  const samples = new Float32Array(recorder.analyser.fftSize);
  recorder.analyser.getFloatTimeDomainData(samples);
  const rms = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
  // Decibels, as on any recorder: -50 dB is empty and -10 dB is full. On a linear scale normal speech barely moves the bar.
  const percent = Math.round(Math.max(0, Math.min(1, (20 * Math.log10(rms) + 50) / 40)) * 100);
  $('level').setAttribute('aria-valuenow', percent);
  $('level').firstChild.style.width = `${percent}%`;
}

function stopRecording() {
  if (state.phase !== 'recording') return;
  state.phase = 'saving';
  clearInterval(recorder.timer);
  if (recorder.media.state !== 'inactive') recorder.media.stop();
  render();
}

async function finishRecording(chunks) {
  const { context, stream, media, topic, question, parent } = recorder;
  clearInterval(recorder.timer);
  state.phase = 'saving';
  stream.getTracks().forEach((t) => t.stop());
  try {
    // macOS can't read the browser's WebM, so hand the server plain WAV.
    const audio = await context.decodeAudioData(await new Blob(chunks, { type: media.mimeType }).arrayBuffer());
    state.unsaved = { blob: toWav(audio), seconds: audio.duration, topic, question, parent };
  } catch (e) {
    toast(`Could not process the recording: ${e.message}`);
  }
  context.close();
  recorder = null;
  await upload();
}

async function upload() {
  const { unsaved } = state;
  state.phase = 'saving';
  render();
  if (unsaved) {
    try {
      const q = new URLSearchParams({ topic: unsaved.topic.id, question: unsaved.question, seconds: unsaved.seconds.toFixed(1) });
      if (unsaved.parent) q.set('parent', unsaved.parent);
      const take = await api(`takes?${q}`, { method: 'POST', body: unsaved.blob });
      state.takes.unshift(take);
      state.unsaved = null;
      state.show = { question: true, topic: true }; // answered, so nothing left to spoil
      state.showTakes = true; // open the new take so its transcript and feedback are in view
      state.openTakes = new Set([take.id]);
      state.thread = take.parent ?? take.id;
      transcribe(take.id, true);
    } catch (e) {
      toast(`Could not save: ${e.message}. Your recording is still here, so you can try again.`);
    }
  }
  state.phase = 'idle';
  render();
}

// ---- Takes ----

async function transcribe(id, isNew = false) {
  state.busy.set(id, 'running');
  refreshTake(id);
  try {
    const take = await api(`takes/${id}/transcribe`, { method: 'POST' });
    state.takes = state.takes.map((t) => (t.id === id ? take : t));
    state.busy.delete(id);
    state.reviewing.delete(id);
    if (isNew && state.autoReview && wordsIn(take) >= (take.parent ? MIN_FOLLOW_UP_WORDS : MIN_WORDS)) review(id);
  } catch (e) {
    state.busy.set(id, e.message);
  }
  refreshTake(id);
}

async function review(id) {
  state.reviewing.set(id, 'running');
  refreshTake(id);
  try {
    const take = await api(`takes/${id}/review`, { method: 'POST' });
    state.takes = state.takes.map((t) => (t.id === id ? take : t));
    state.reviewing.delete(id);
    const n = take.review.redFlags.length;
    if (n) toast(`${n} red flag${n > 1 ? 's' : ''} in “${take.question}”: ${take.review.redFlags[0].problem}`);
  } catch (e) {
    state.reviewing.set(id, e.message);
  }
  refreshTake(id);
}

async function remove(take) {
  if (locked()) return toast('Finish the current recording first.');
  const n = followUpsOf(take.id).length;
  if (!confirm(`Delete this recording${n ? ` and its ${n} follow-up answer${n > 1 ? 's' : ''}` : ''}? The files move to data/trash, so you can still get them back.`)) return;
  try {
    await api(`takes/${take.id}`, { method: 'DELETE' });
    state.takes = state.takes.filter((t) => t.id !== take.id && t.parent !== take.id);
    if (state.thread === take.id) state.thread = null;
    if (state.current?.parent === take.id) state.current = { topic: state.current.topic, question: take.question };
    document.querySelector(`[data-take="${take.id}"]`)?.remove();
    if (state.phase === 'idle') render();
  } catch (e) { toast(`Could not delete: ${e.message}`); }
}

/** Swap only the text part, so a playing recording isn't interrupted. */
function refreshTake(id) {
  const take = state.takes.find((t) => t.id === id);
  if (!take) return;
  $('follow')?.replaceWith(followUpControl());
  const parent = take.parent && state.takes.find((t) => t.id === take.parent);
  if (parent) document.querySelector(`[data-take="${parent.id}"] .status`)?.replaceWith(takeStatus(parent));
  const card = document.querySelector(`[data-take="${id}"]`);
  if (!card) return;
  // A main answer's card also holds its follow-up cards, but its own parts come first.
  card.querySelector('.text').replaceWith(takeText(take, card.querySelector('audio')));
  card.querySelector('.status').replaceWith(takeStatus(take));
  if (!take.parent) card.querySelector('.pending').replaceWith(pendingList(take));
}

function takeText(take, audio) {
  const busy = state.busy.get(take.id);
  const again = (label) => h('button', { class: 'link', onclick: () => transcribe(take.id) }, label);
  if (busy === 'running') return h('div', { class: 'text muted' }, 'Transcribing…');
  if (busy) return h('div', { class: 'text' }, h('p', { class: 'muted' }, busy), again('Try again'));
  if (!take.segments) return h('div', { class: 'text' }, again('Transcribe'));
  if (!take.segments.length) return h('div', { class: 'text' }, h('p', { class: 'muted' }, 'No speech recognized.'), again('Transcribe again'));

  const text = take.segments.map((s) => s.text).join(' ');
  const words = text.split(/\s+/).length;
  const spans = take.segments.map((s) => h('span', {
    title: `Play from ${clock(s.start)}`,
    onclick: () => { audio.currentTime = s.start; audio.play(); },
  }, s.text));
  audio.ontimeupdate = () => spans.forEach((el, i) => {
    const { start, end } = take.segments[i];
    el.classList.toggle('now', !audio.paused && audio.currentTime >= start && audio.currentTime < end);
  });
  const playQuote = (quote) => {
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '');
    const start = norm(quote).slice(0, 25);
    const i = take.segments.findIndex((s) => norm(s.text).includes(start));
    return quote && i >= 0 ? () => spans[i].click() : null;
  };
  return h('div', { class: 'text' },
    redFlags(take, playQuote),
    h('p', { class: 'transcript', lang: 'en' }, spans.flatMap((s) => [s, ' '])),
    h('footer', { class: 'row muted' },
      `${words} words · ${Math.round(words / (take.seconds / 60 || 1))} per minute`,
      h('button', { class: 'link', onclick: async () => {
        try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Could not copy'); }
      } }, 'Copy text'),
      again('Transcribe again')),
    feedback(take, playQuote));
}

function points(items, playQuote) {
  return h('ul', { class: 'points' }, items.map(({ quote, problem, fix }) => {
    const play = playQuote(quote);
    return h('li', {},
      quote && (play ? h('button', { class: 'link quote', title: 'Play this part', onclick: play }, `“${quote}”`) : h('span', { class: 'quote' }, `“${quote}”`)),
      h('p', {}, problem),
      fix && h('p', {}, h('strong', {}, 'Fix: '), fix));
  }));
}

function redFlags(take, playQuote) {
  const flags = take.review?.redFlags;
  return flags?.length ? h('section', { class: 'flags' }, h('h3', {}, `Red flags (${flags.length})`), points(flags, playQuote)) : null;
}

function feedback(take, playQuote) {
  const status = state.reviewing.get(take.id);
  const ask = (label) => h('button', { onclick: () => review(take.id) }, label);
  if (status === 'running') return h('p', { class: 'feedback muted' }, 'Checking your answer…');
  if (status) return h('div', { class: 'feedback' }, h('p', { class: 'muted' }, status), ask('Try again'));
  const r = take.review;
  if (!r) return h('div', { class: 'feedback' }, ask(take.parent ? 'Get AI feedback' : 'Get AI feedback and follow-up questions'));
  const list = (title, items) => items.length > 0 && [h('h3', {}, title), h('ul', { class: 'points' }, items.map((x) => h('li', {}, x)))];
  return h('div', { class: 'feedback' },
    h('h3', {}, 'AI feedback'),
    h('p', {}, r.verdict),
    !r.redFlags.length && h('p', { class: 'muted' }, 'No red flags found.'),
    r.improvements.length > 0 && [h('h3', {}, 'What to improve'), points(r.improvements, playQuote)],
    list('Left out of your prepared story', r.missed),
    list('What worked', r.strengths),
    r.betterAnswer && h('details', {}, h('summary', {}, 'A stronger version'),
      r.betterAnswer.split(/\n+/).map((p) => h('p', { class: 'transcript' }, p))),
    h('footer', { class: 'row muted' }, r.model, h('button', { class: 'link', onclick: () => review(take.id) }, 'Review again')));
}

/** What a collapsed recording still needs to tell you. */
function takeStatus(take) {
  const followUps = followUpsOf(take.id);
  const flags = [take, ...followUps].reduce((n, t) => n + (t.review?.redFlags.length ?? 0), 0);
  const working = state.busy.get(take.id) === 'running' ? 'Transcribing…' : state.reviewing.get(take.id) === 'running' ? 'Checking…' : '';
  return h('span', { class: `status${!working && flags ? ' danger' : ''}` },
    working || (flags ? `${flags} red flag${flags > 1 ? 's' : ''}` : take.review ? 'No red flags' : ''),
    followUps.length > 0 && h('span', { class: 'count' }, ` · ${followUps.length} follow-up${followUps.length > 1 ? 's' : ''} answered`));
}

// ---- Follow-up questions ----

/** Ask a follow-up the way an interviewer would: aloud, with its text hidden. `visible` is for one already read. */
function followUp(parentId, question, visible = false) {
  const parent = state.takes.find((t) => t.id === parentId);
  const topic = parent && topicOf(parent.topic);
  if (!topic || locked() || !leaveEditor()) return;
  Object.assign(state, { current: { topic, question, parent: parentId }, thread: parentId, show: { question: visible, topic: true },
    showStory: false, showTakes: true, openTakes: new Set(), view: 'practice' });
  render();
  scrollTo(0, 0);
  speak();
}

/** The unanswered follow-up after the current one, or undefined. */
function upcoming() {
  const waiting = state.thread ? pendingFollowUps(state.thread) : [];
  const q = waiting[(waiting.indexOf(state.current.question) + 1) % waiting.length];
  return q === state.current.question ? undefined : q;
}
function nextFollowUp() {
  const q = !locked() && upcoming();
  if (q) followUp(state.thread, q);
}

function followUpControl() {
  const preparing = state.thread && (state.reviewing.get(state.thread) === 'running'
    || (state.busy.get(state.thread) === 'running' && state.autoReview));
  return h('span', { id: 'follow' }, upcoming()
    ? h('button', { class: 'primary', onclick: nextFollowUp, disabled: locked() }, state.current.parent ? 'Next follow-up' : 'Follow-up question', h('kbd', {}, 'F'))
    : preparing && h('span', { class: 'muted' }, 'Preparing follow-up questions…'));
}

/** Back from a follow-up to the main question, with the whole exchange open. */
function backToMain() {
  if (locked() || !leaveEditor()) return;
  speechSynthesis.cancel();
  const { topic, parent } = state.current;
  const { question } = state.takes.find((t) => t.id === parent);
  Object.assign(state, { current: { topic, question }, show: { question: true, topic: true }, showTakes: true, openTakes: new Set([parent]) });
  render();
}

function pendingList(take) {
  const waiting = pendingFollowUps(take.id);
  return h('div', { class: 'pending' },
    waiting.length > 0 && h('h3', {}, 'Follow-up questions to answer'),
    waiting.map((q, i) => h('div', { class: 'row' },
      h('button', { onclick: () => followUp(take.id, q), disabled: locked() }, `Hear and answer ${i + 1}`),
      h('button', { class: 'link', onclick: (e) => e.currentTarget.replaceWith(h('span', {}, q)) }, 'Show text'))),
    // Feedback from before follow-ups existed
    take.review && !take.review.followUps && !state.reviewing.has(take.id)
      && h('button', { onclick: () => review(take.id) }, 'Get follow-up questions'));
}

function followUpSection(take) {
  const answered = followUpsOf(take.id);
  return h('div', { class: 'follow-ups' },
    answered.length > 0 && [h('h3', {}, 'Follow-up answers'), answered.map((t) => takeCard(t, true))],
    pendingList(take));
}

function takeCard(take, showQuestion) {
  const open = state.openTakes.has(take.id);
  const audio = h('audio', { controls: true, preload: open ? 'metadata' : 'none', src: `/api/takes/${take.id}/audio` });
  audio.onplay = () => document.querySelectorAll('audio').forEach((a) => a !== audio && a.pause());
  const topic = topicOf(take.topic);
  const ontoggle = (e) => {
    if (e.target !== e.currentTarget) return;
    state.openTakes[e.target.open ? 'add' : 'delete'](take.id);
    if (e.target.open) audio.preload = 'metadata';
    else e.target.querySelectorAll('audio').forEach((a) => a.pause());
  };
  return h('details', { class: 'card take', 'data-take': take.id, open, ontoggle },
    h('summary', {},
      h('span', { class: 'asked' }, take.question),
      h('span', { class: 'row muted' }, `${when(take.createdAt)} · ${clock(take.seconds)}`, takeStatus(take))),
    audio,
    h('div', { class: 'row spread' },
      showQuestion && topic
        ? h('button', { class: 'link', onclick: () => (take.parent ? followUp(take.parent, take.question, true) : choose(topic, take.question)), disabled: locked() },
          take.parent ? 'Answer again' : 'Practice this question')
        : h('span'),
      h('button', { class: 'link danger', onclick: () => remove(take) }, 'Delete')),
    takeText(take, audio),
    !take.parent && followUpSection(take));
}

// ---- Views ----

/** Ask before dropping story edits. True when it is fine to move on. */
function leaveEditor() {
  if (unsavedEdit() && !confirm('Discard your changes to this story?')) return false;
  state.editing = null;
  return true;
}
const unsavedEdit = () => state.editing !== null && state.editing.text.trim() !== (state.editing.original ?? '');

/** Open a question picked from a list. The user has already read it, so it starts visible. */
function choose(topic, question) {
  if (locked() || !leaveEditor()) return;
  speechSynthesis.cancel();
  Object.assign(state, { current: { topic, question }, thread: null, show: { question: true, topic: true }, showStory: false, showTakes: false, openTakes: new Set(), view: 'practice' });
  render();
  scrollTo(0, 0);
}

function next() {
  if (locked() || !leaveEditor()) return;
  const picked = draw(state.topics, state.recent);
  state.recent = [...state.recent, picked.topic.id].slice(-SKIP_RECENT);
  Object.assign(state, { current: picked, thread: null, show: { question: false, topic: false }, showStory: false, showTakes: false, openTakes: new Set(), view: 'practice' });
  render();
  scrollTo(0, 0);
}

/** Draw a new question and ask it aloud. Browsers only allow sound after a click or key press. */
function ask() {
  if (locked()) return;
  const before = state.current;
  next();
  if (state.current !== before) speak();
}

function story(key, topic) {
  const s = state.stories[key];
  if (!s) return null;
  if (state.editing?.key === key) return storyEditor();
  const inline = (line) => line.split(/(\*\*.+?\*\*|\*.+?\*)/).map((part, i) => (
    i % 2 === 0 ? part : part.startsWith('**') ? h('strong', {}, part.slice(2, -2)) : h('em', {}, part.slice(1, -1))));
  return h('article', { class: 'card story' },
    h('div', { class: 'row spread' }, h('h2', {}, s.title),
      h('span', { class: 'row' },
        topic.stories.includes(key) && h('button', { class: 'link', title: 'Stop using this story for this topic. The story itself is kept.',
          onclick: () => link(topic, topic.stories.filter((k) => k !== key)) }, 'Unlink'),
        h('button', { class: 'link', onclick: () => edit({ key, title: s.title, original: s.markdown, text: s.markdown }) }, 'Edit'),
        h('button', { class: 'link danger', onclick: () => deleteStory(key) }, 'Delete'))),
    englishOnly(s.markdown).split(/\n\s*\n/).filter((p) => p.replace(/[>\s]/g, '')).map((p) => h('p', {},
      p.split('\n').flatMap((line, i) => [i > 0 && h('br'), ...inline(line.replace(/^>\s?/, ''))]))));
}

function edit(editing) {
  if (!leaveEditor()) return;
  state.editing = editing;
  render();
  $('editor')?.focus();
}

function storyEditor() {
  const { title, original } = state.editing;
  return h('article', { class: 'card story' },
    h('h2', {}, title),
    h('textarea', { id: 'editor', rows: 18, 'aria-label': `Story: ${title}`, oninput: (e) => { state.editing.text = e.target.value; },
      placeholder: '**S.** \n\n**T.** \n\n**A.** \n\n**R.** ' }, state.editing.text),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: saveStory }, 'Save'),
      h('button', { onclick: () => { if (leaveEditor()) render(); } }, 'Cancel'),
      h('span', { class: 'muted' }, original === null ? 'Adds a new story to your story file.' : 'Updates your story file. The old version is backed up.')));
}

async function saveStory() {
  const { editing } = state;
  if (!editing.text.trim()) return toast('The story is empty.');
  try {
    const { key, title, original, text } = editing;
    state.stories = await api('stories', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, title, original, markdown: text }) });
    if (state.editing === editing) state.editing = null;
    state.showStory = true;
    if (state.phase === 'idle') render();
    toast('Story saved');
  } catch (e) { toast(`Could not save: ${e.message}`); }
}

async function deleteStory(key) {
  const { title, markdown } = state.stories[key];
  const used = state.topics.filter((t) => storyKeys(t, state.stories).includes(key)).length;
  if (!confirm(`Delete “${title}” from your story file? It is used for ${used} topic${used === 1 ? '' : 's'}. A copy of the file is kept in data/story-backups.`)) return;
  try {
    state.stories = await api('stories', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, original: markdown }) });
    if (state.phase === 'idle') render();
    toast('Story deleted');
  } catch (e) { toast(`Could not delete: ${e.message}`); }
}

async function link(topic, keys) {
  try {
    state.topics = await api('links', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: topic.id, stories: keys }) });
    if (state.current) state.current = { ...state.current, topic: topicOf(state.current.topic.id) };
    if (state.phase === 'idle') render();
  } catch (e) { toast(`Could not save: ${e.message}`); }
}

/** One story often answers several topics, so let the user attach an existing one. */
function linkPicker(topic) {
  const others = Object.keys(state.stories).filter((k) => !storyKeys(topic, state.stories).includes(k))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })); // 1A, 1B, 2, ... 10
  return others.length > 0 && h('select', { 'aria-label': 'Use another story for this topic', onchange: (e) => link(topic, [...topic.stories, e.target.value]) },
    h('option', { value: '' }, 'Use another story…'),
    others.map((k) => h('option', { value: k }, state.stories[k].title)));
}

function storySection(topic) {
  const stories = storyKeys(topic, state.stories).map((key) => story(key, topic));
  if (stories.length) return h('section', {},
    h('details', { open: state.showStory, ontoggle: (e) => { state.showStory = e.target.open; } },
      h('summary', {}, stories.length > 1 ? `My prepared stories (${stories.length})` : 'My prepared story'), stories, linkPicker(topic)));
  if (state.editing?.key === topic.title) return h('section', {}, storyEditor());
  return h('section', {}, h('div', { class: 'card empty' },
    h('p', {}, 'You have not prepared a story for this topic.'),
    h('div', { class: 'row' },
      h('button', { onclick: () => edit({ key: topic.title, title: topic.title, original: null, text: '' }) }, 'Write one'),
      linkPicker(topic))));
}

function reveal(what) {
  state.show[what] = true;
  render();
}

function takesToggle(mine) {
  return h('button', { class: 'link toggle', 'aria-expanded': String(state.showTakes), 'aria-controls': 'takes', onclick: (e) => {
    state.showTakes = !state.showTakes;
    e.currentTarget.setAttribute('aria-expanded', String(state.showTakes));
    $('takes').hidden = !state.showTakes;
    if (!state.showTakes) $('takes').querySelectorAll('audio').forEach((a) => a.pause());
  } }, `Recordings of this question (${mine.length})`);
}

function practiceView() {
  const { topic, question, parent } = state.current;
  const { phase, show } = state;
  const mine = parent ? followUpsOf(parent).filter((t) => t.question === question).reverse() : takesOf(topic.id);

  const controls = phase === 'recording'
    ? [h('button', { class: 'record', id: 'record', onclick: stopRecording }, 'Stop', h('kbd', {}, 'R')),
       h('span', { class: 'clock', id: 'clock' }, '0:00'),
       // Not a <meter>: the Mac app's WebKit doesn't redraw one when its value changes.
       h('div', { class: 'level', role: 'meter', 'aria-label': 'Microphone level', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0, id: 'level' }, h('div'))]
    : state.unsaved && phase === 'idle'
      ? [h('button', { class: 'record', onclick: upload }, 'Save again'),
         h('button', { onclick: () => { if (confirm('Discard this unsaved recording?')) { state.unsaved = null; render(); } } }, 'Discard')]
      : [h('button', { class: 'record', id: 'record', onclick: startRecording, disabled: phase !== 'idle' },
          { idle: 'Record', starting: 'Opening microphone…', saving: 'Saving…' }[phase], phase === 'idle' && h('kbd', {}, 'R')),
         h('button', { onclick: speak, disabled: locked() }, 'Play question', h('kbd', {}, 'P')),
         followUpControl(),
         h('button', { onclick: ask, disabled: locked() }, 'Next question', h('kbd', {}, 'N'))];

  return [
    h('div', { class: 'card prompt' },
      h('div', { class: 'row spread' },
        show.topic ? h('p', { class: 'muted' }, `${topic.title} · ${topic.lp}`) : h('button', { class: 'link', onclick: () => reveal('topic') }, 'Show topic'),
        h('div', { class: 'row' }, volumeSlider(), voicePicker())),
      parent && h('p', { class: 'row' }, h('strong', {}, 'Follow-up question'),
        h('button', { class: 'link', onclick: backToMain, disabled: locked() }, 'Back to main question')),
      show.question ? h('h1', {}, question) : h('h1', { class: 'hidden-question' }, h('button', { class: 'link', onclick: () => reveal('question') }, 'Show question')),
      h('div', { class: 'row' }, controls)),
    // Stories and old answers would give the question away.
    show.question && storySection(topic),
    show.question && h('section', {},
      h('div', { class: 'row spread' }, parent ? h('h2', {}, `Your answers to this follow-up (${mine.length})`) : mine.length ? takesToggle(mine) : h('h2', {}, 'Recordings of this question (0)'),
        h('label', { class: 'muted' }, h('input', { type: 'checkbox', checked: state.autoReview, onchange: (e) => {
          state.autoReview = e.target.checked;
          localStorage.setItem('autoReview', state.autoReview ? 'on' : 'off');
        } }), ' AI feedback after each recording')),
      mine.length ? h('div', { id: 'takes', hidden: !parent && !state.showTakes }, mine.map((t) => takeCard(t))) : h('p', { class: 'card empty' }, 'No recordings yet. Your answer and its transcript will appear here.')),
  ];
}

function bankView() {
  const p = chances(state.topics);
  const sorted = [...state.topics].sort((a, b) => b.weight - a.weight);
  return [h('p', { class: 'muted', style: 'margin-bottom:14px' },
      'The chance of drawing each topic is based on a ranking of candidate reports, not official Amazon data. Topics marked “est.” are estimates. You can change the weights in questions.json.'),
    h('div', { class: 'card' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Question'), h('th', { class: 'optional' }, 'Principle'), h('th', { class: 'num' }, 'Chance'), h('th', { class: 'num' }, 'Recorded'))),
      h('tbody', {}, sorted.map((t) => h('tr', {},
        h('td', {}, h('strong', {}, t.title),
          t.questions.map((q) => h('button', { class: 'link wording', onclick: () => choose(t, q), disabled: locked() }, q))),
        h('td', { class: 'muted optional' }, t.lp),
        h('td', { class: 'num' }, `${(p.get(t.id) * 100).toFixed(1)}%`, t.basis === 'estimate' && h('span', { class: 'muted' }, ' est.')),
        h('td', { class: 'num' }, String(takesOf(t.id).length)))))))];
}

function takesView() {
  const main = state.takes.filter((t) => !t.parent);
  return main.length ? main.map((t) => takeCard(t, true)) : [h('p', { class: 'card empty' }, 'No recordings yet.')];
}

function render() {
  for (const b of $('nav').children) {
    b.toggleAttribute('aria-current', b.dataset.view === state.view);
    b.disabled = locked();
  }
  const focused = document.activeElement?.id;
  document.querySelectorAll('audio').forEach((a) => a.pause()); // removed players would keep sounding
  $('main').replaceChildren(...{ practice: practiceView, bank: bankView, takes: takesView }[state.view]().filter(Boolean));
  if (focused) $(focused)?.focus();
}

// ---- Start ----

$('nav').addEventListener('click', (e) => {
  const { view } = e.target.dataset;
  if (view && !locked() && leaveEditor()) {
    speechSynthesis.cancel(); state.view = view; render(); }
});
addEventListener('keydown', (e) => {
  if (e.target.closest?.('textarea, select')) return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.repeat || state.view !== 'practice' || !state.current) return;
  if (e.key.toLowerCase() === 'r') state.phase === 'recording' ? stopRecording() : startRecording();
  if (e.key.toLowerCase() === 'n') ask();
  if (e.key.toLowerCase() === 'p') speak();
  if (e.key.toLowerCase() === 'f') nextFollowUp();
});
addEventListener('beforeunload', (e) => { if (locked() || unsavedEdit()) e.preventDefault(); });

try {
  [state.topics, state.stories, state.takes] = await Promise.all([api('topics'), api('stories'), api('takes')]);
  next();
  // Voices can load late. Only the picker needs them, so add it once they arrive.
  speechSynthesis.addEventListener('voiceschanged', () => {
    if (state.view === 'practice' && state.phase === 'idle' && !state.editing && !document.querySelector('.voice')) render();
  });
} catch (e) {
  $('main').replaceChildren(h('p', { class: 'card empty' }, `Could not load: ${e.message}`));
}
