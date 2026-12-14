import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { englishOnly, parseStories, removeStory, storyKeys, writeStory } from './public/stories.js';
import { requestReview } from './review.js';

const run = promisify(execFile);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** Settings come from the shell or from .env, which is read again on each call so edits need no restart. */
const loadEnv = () => { try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env */ } };
const TRANSCRIBER = path.join(ROOT, 'bin', 'transcribe');
const MAX_BODY = 300 * 1024 * 1024; // ~50 min of 48 kHz mono WAV
const ID = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.m4a': 'audio/mp4', '.wav': 'audio/wav' };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** Parse a single "bytes=a-b" range. Returns null when absent, false when unsatisfiable. */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : false;
}

/** Apply "heard => meant" lines to a transcript, matching whole words in any case. */
export function correct(text, rules) {
  for (const line of rules.split('\n')) {
    const [heard, meant] = line.split('=>').map((x) => x.trim());
    if (line.startsWith('#') || !heard || !meant) continue;
    const pattern = heard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`(?<!\\w)${pattern}(?!\\w)`, 'gi'), () => meant);
  }
  return text;
}

async function readBody(req, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > max) throw new HttpError(413, 'Too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try { return JSON.parse(await readBody(req, 1024 * 1024)); }
  catch (e) { throw e.status ? e : new HttpError(400, 'Bad request'); }
}

async function review(input) {
  loadEnv();
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new HttpError(400, 'No DeepSeek key found. Add a line DEEPSEEK_API_KEY=... to the .env file in the app folder, then try again.');
  try { return await requestReview({ ...input, profile: process.env.BQ_PROFILE }, { key, model: process.env.DEEPSEEK_MODEL || undefined }); }
  catch (e) { throw new HttpError(502, e.message); }
}

async function transcribe(file) {
  if (!existsSync(TRANSCRIBER)) throw new Error('The transcriber is not built yet. Run: npm run build');
  const files = [path.join(ROOT, 'corrections.txt'), path.join(path.dirname(file), 'corrections.txt')];
  const corrections = (await Promise.all(files.map((f) => readFile(f, 'utf8').catch(() => '')))).join('\n');
  try {
    const { stdout } = await run(TRANSCRIBER, [file, '--install'], {
      maxBuffer: 1e8, timeout: 10 * 60_000,
    });
    return JSON.parse(stdout).segments.map((s) => ({ ...s, text: correct(s.text, corrections) }));
  } catch (e) {
    throw new Error(`Transcription failed: ${(e.stderr || e.message).trim()}`);
  }
}

export function createApp({
  dataDir = path.join(ROOT, 'data'),
  storiesFile = path.join(dataDir, 'stories.md'),
  transcriber = transcribe,
  reviewer = review,
} = {}) {
  const inData = (name) => path.join(dataDir, name);
  // Which stories answer which topic is personal, so it lives in the data folder, not in questions.json.
  const loadLinks = async () => JSON.parse(await readFile(inData('story-links.json'), 'utf8').catch(() => '{}'));
  async function loadTopics() {
    const [{ topics }, links] = [JSON.parse(await readFile(path.join(ROOT, 'questions.json'), 'utf8')), await loadLinks()];
    return topics.map((t) => ({ ...t, stories: links[t.id] ?? [] }));
  }

  // Write-then-rename so a crash can't truncate a file.
  async function writeJson(name, value) {
    await mkdir(dataDir, { recursive: true });
    await writeFile(`${inData(name)}.tmp`, JSON.stringify(value, null, 2));
    await rename(`${inData(name)}.tmp`, inData(name));
    return value;
  }
  /** One JSON file per take, next to its audio. */
  const save = (take) => writeJson(`${take.id}.json`, take);
  async function load(id) {
    if (!ID.test(id)) throw new HttpError(404, 'Recording not found');
    try { return JSON.parse(await readFile(inData(`${id}.json`), 'utf8')); }
    catch (e) { throw e.code === 'ENOENT' ? new HttpError(404, 'Recording not found') : e; }
  }
  async function list() {
    const names = (await readdir(dataDir).catch(() => [])).filter((n) => ID.test(n.replace(/\.json$/, '')) && n.endsWith('.json'));
    const takes = await Promise.all(names.map((n) => load(n.slice(0, -5))));
    return takes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function create(req, url) {
    // An answer to a follow-up question belongs to the recording that prompted it.
    const parentId = url.searchParams.get('parent');
    const parent = parentId ? await load(parentId) : null;
    if (parent?.parent) throw new HttpError(400, 'A follow-up must belong to a main answer');
    const topic = (await loadTopics()).find((t) => t.id === (parent?.topic ?? url.searchParams.get('topic')));
    if (!topic) throw new HttpError(400, 'Unknown question');
    const question = url.searchParams.get('question') || (parent ? '' : topic.questions[0]);
    if (!question) throw new HttpError(400, 'Unknown question');
    const seconds = Number(url.searchParams.get('seconds')) || 0;

    const body = await readBody(req, MAX_BODY);
    if (body.length <= 44 || body.toString('latin1', 0, 4) !== 'RIFF') throw new HttpError(400, 'Recording is empty');

    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const id = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${randomBytes(2).toString('hex')}`;
    await mkdir(dataDir, { recursive: true });
    let audio = `${id}.wav`;
    await writeFile(inData(audio), body);
    try { // ~10x smaller; if it fails the WAV is still a good recording
      await run('afconvert', ['-f', 'm4af', '-d', 'aac', inData(audio), inData(`${id}.m4a`)]);
      await unlink(inData(audio));
      audio = `${id}.m4a`;
    } catch (e) { console.warn('kept WAV:', e.message); }
    return save({ id, ...(parent && { parent: parent.id }), topic: topic.id, question, seconds, createdAt: now.toISOString(), audio, segments: null });
  }

  const storyText = () => readFile(storiesFile, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });

  /** Change one story in the story file, after backing the file up. */
  async function changeStory(key, original, change) {
    const text = await storyText();
    // `original` is what the page showed (null for a new story). Never overwrite a newer edit made elsewhere.
    if ((parseStories(text)[key]?.markdown ?? null) !== original) throw new HttpError(409, 'This story changed in the file since you opened it. Copy your text, then reload the page.');
    if (text) {
      await mkdir(inData('story-backups'), { recursive: true });
      await copyFile(storiesFile, inData(`story-backups/${new Date().toISOString().replace(/:/g, '-')}.md`));
    }
    const updated = change(text || '# BQ stories\n');
    await mkdir(path.dirname(storiesFile), { recursive: true });
    await writeFile(storiesFile, updated);
    return parseStories(updated);
  }
  async function putStory(req) {
    const { key, title, original, markdown } = await readJson(req);
    if (![key, title, markdown].every((x) => typeof x === 'string' && x.trim()) || /\n/.test(title)) throw new HttpError(400, 'The story is empty');
    return changeStory(key, original, (text) => writeStory(text, { key, title, markdown }));
  }
  /** Links to the story are kept: they are ignored while it is gone and work again if it is restored. */
  async function deleteStory(req) {
    const { key, original } = await readJson(req);
    if (typeof original !== 'string') throw new HttpError(400, 'Bad request');
    return changeStory(key, original, (text) => removeStory(text, key));
  }

  /** Set which stories belong to a topic. */
  async function putLinks(req) {
    const { topic, stories } = await readJson(req);
    if (!(await loadTopics()).some((t) => t.id === topic) || !Array.isArray(stories) || !stories.every((s) => typeof s === 'string')) throw new HttpError(400, 'Bad request');
    await writeJson('story-links.json', { ...await loadLinks(), [topic]: stories });
    return loadTopics();
  }

  async function reviewTake(id) {
    const take = await load(id);
    if (!take.segments?.length) throw new HttpError(400, 'There is no transcript to review yet');
    const topic = (await loadTopics()).find((t) => t.id === take.topic);
    if (!topic) throw new HttpError(400, 'This topic is no longer in questions.json');
    const stories = parseStories(await storyText());
    const spoken = (t) => (t.segments ?? []).map((s) => s.text).join(' ');
    let thread;
    if (take.parent) { // the main answer, then the follow-ups answered before this one
      const earlier = (await list()).filter((t) => t.parent === take.parent && t.createdAt < take.createdAt && t.question !== take.question).reverse();
      thread = [await load(take.parent), ...earlier].filter(spoken).map((t) => ({ question: t.question, transcript: spoken(t) }));
    }
    const result = await reviewer({
      topic, question: take.question, seconds: take.seconds,
      transcript: spoken(take), thread,
      stories: storyKeys(topic, stories).map((k) => ({ title: stories[k].title, markdown: englishOnly(stories[k].markdown) })),
    });
    const latest = await load(id); // it may have been deleted or transcribed again meanwhile
    if (JSON.stringify(latest.segments) !== JSON.stringify(take.segments)) throw new HttpError(409, 'The transcript changed. Ask for feedback again.');
    return save({ ...latest, review: { ...result, createdAt: new Date().toISOString() } });
  }

  async function sendFile(req, res, file) {
    const { size } = await stat(file).catch(() => { throw new HttpError(404, 'File not found'); });
    const headers = { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    const range = parseRange(req.headers.range, size);
    if (range === false) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  async function api(req, res, url) {
    const [, , kind, id, action] = url.pathname.split('/');
    const route = `${req.method} ${kind}${id ? '/:id' : ''}${action ? `/${action}` : ''}`;
    switch (route) {
      case 'GET topics': return loadTopics();
      case 'GET stories': return parseStories(await storyText());
      case 'PUT stories': return putStory(req);
      case 'DELETE stories': return deleteStory(req);
      case 'PUT links': return putLinks(req);
      case 'GET takes': return list();
      case 'POST takes': return create(req, url);
      case 'GET takes/:id/audio': return void await sendFile(req, res, inData((await load(id)).audio));
      case 'POST takes/:id/transcribe': {
        const take = await load(id);
        const segments = await transcriber(inData(take.audio));
        // Reload: if it was deleted meanwhile, don't bring it back. Feedback on the old text no longer applies.
        return save({ ...await load(id), segments, review: null });
      }
      case 'POST takes/:id/review': return reviewTake(id);
      case 'DELETE takes/:id': { // recoverable: files move to data/trash
        const take = await load(id);
        const followUps = (await list()).filter((t) => t.parent === id);
        await mkdir(inData('trash'), { recursive: true });
        for (const t of [...followUps, take]) {
          for (const name of [`${t.id}.json`, t.audio]) await rename(inData(name), inData(`trash/${name}`));
        }
        return { ok: true };
      }
      default: throw new HttpError(404, 'not found');
    }
  }

  return http.createServer(async (req, res) => {
    try {
      // Only this page may talk to the server: blocks other websites and DNS rebinding.
      const { host = '', origin } = req.headers;
      if (!/^(localhost|127\.0\.0\.1):\d+$/.test(host) || (origin && origin !== `http://${host}`)) throw new HttpError(403, 'forbidden');
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname.startsWith('/api/')) {
        const result = await api(req, res, url);
        if (result !== undefined) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
        return;
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[\w-]+\.(html|js|css)$/.test(name)) throw new HttpError(404, 'not found');
      await sendFile(req, res, path.join(ROOT, 'public', name));
    } catch (e) {
      if (!e.status) console.error(e);
      if (res.headersSent) return res.destroy();
      res.writeHead(e.status ?? 500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(TRANSCRIBER)) {
    console.log('First start: building the transcriber...');
    await run('npm', ['run', 'build'], { cwd: ROOT }).catch((e) => console.error('Build failed. Recording still works, but transcription does not.\n' + e.stderr));
  }
  loadEnv();
  const stories = process.env.BQ_STORIES?.replace(/^~(?=\/)/, os.homedir());
  const port = Number(process.env.PORT) || 4173;
  const url = `http://localhost:${port}`;
  const open = () => process.argv.includes('--open') && execFile('open', [url]);
  createApp({ dataDir: process.env.BQ_DATA || undefined, storiesFile: stories || undefined })
    .on('error', (e) => {
      if (e.code !== 'EADDRINUSE') throw e;
      console.error(`Port ${port} is in use. The app may already be running at ${url}. To use another port: PORT=4200 npm start`);
      process.exit(1);
    })
    .listen(port, '127.0.0.1', () => { console.log(`BQ Practice: ${url}  (Ctrl+C to stop)`); open(); });
}
