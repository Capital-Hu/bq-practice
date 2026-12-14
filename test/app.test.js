import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chances, draw } from '../public/draw.js';
import { englishOnly, parseStories, removeStory, storyKeys, writeStory } from '../public/stories.js';
import { buildMessages, parseFollowUps, parseReview, requestReview } from '../review.js';
import { correct, createApp, parseRange } from '../server.js';

const { topics } = JSON.parse(await readFile(new URL('../questions.json', import.meta.url)));
let app, base, dataDir, storiesFile, asked;
const STORIES = '# T\n\n## 3A. Cache bug\n\n**用于：** Failure\n**主线：** 甲\n\n**S.** x\n\n---\n\n## 4. Late launch\n\nG\n';

function wav(seconds = 1, rate = 48000) {
  const n = seconds * rate, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.sin(i / 20) * 8000, 44 + i * 2);
  return b;
}
const post = (q, body, headers) => fetch(`${base}/api/takes?${q}`, { method: 'POST', body, headers });

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'bq-'));
  storiesFile = path.join(dataDir, 'stories.md');
  await writeFile(storiesFile, STORIES);
  await writeFile(path.join(dataDir, 'story-links.json'), '{"failure":["3A","4"]}');
  app = createApp({
    dataDir, storiesFile,
    transcriber: async () => [{ start: 0, end: 1, text: 'Hello.' }],
    reviewer: async (input) => { asked = input; return { verdict: 'ok', redFlags: [], model: 'fake' }; },
  });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => app.close());

test('question bank is well formed', () => {
  assert.equal(new Set(topics.map((t) => t.id)).size, topics.length);
  for (const t of topics) assert.ok(t.weight > 0 && t.questions.length && ['reported', 'estimate'].includes(t.basis), t.id);
});

test('draws follow the weights', () => {
  const n = 200_000, seen = {};
  for (let i = 0; i < n; i++) { const id = draw(topics).topic.id; seen[id] = (seen[id] ?? 0) + 1; }
  for (const [id, p] of chances(topics)) assert.ok(Math.abs(seen[id] / n - p) < 0.005, id);
});

test('recent topics are skipped until nothing else is left', () => {
  const two = [{ id: 'a', weight: 99, questions: ['A'] }, { id: 'b', weight: 1, questions: ['B'] }];
  for (let i = 0; i < 50; i++) assert.equal(draw(two, ['a']).topic.id, 'b');
  assert.ok(draw(two, ['a', 'b']));
});

test('stories are split by heading', () => {
  const s = parseStories('# T\n\n## Self-introduction\n\nhi\n\n---\n\n## 1A. Big one\n\n**S.** x\n');
  assert.deepEqual(s['Self-introduction'], { title: 'Self-introduction', markdown: 'hi' });
  assert.equal(s['1A'].markdown, '**S.** x');
});

test('corrections replace whole words only', () => {
  const rules = '# note => x\nRediz => Redis\nJS => JavaScript\n\nbroken';
  assert.equal(correct('I used rediz with js, then adjusted more.', rules), 'I used Redis with JavaScript, then adjusted more.');
});

test('ranges', () => {
  assert.equal(parseRange(undefined, 10), null);
  assert.deepEqual(parseRange('bytes=2-', 10), { start: 2, end: 9 });
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), false);
});

test('record, transcribe, play, delete', async () => {
  const res = await post('topic=failure&question=Why%3F&seconds=1', wav(1, 16000));
  const take = await res.json();
  assert.equal(res.status, 200);
  assert.equal(take.question, 'Why?');
  assert.match(take.audio, /\.m4a$/);

  const done = await (await fetch(`${base}/api/takes/${take.id}/transcribe`, { method: 'POST' })).json();
  assert.equal(done.segments[0].text, 'Hello.');
  assert.equal((await (await fetch(`${base}/api/takes`)).json())[0].segments[0].text, 'Hello.');

  const reviewed = await (await fetch(`${base}/api/takes/${take.id}/review`, { method: 'POST' })).json();
  assert.equal(reviewed.review.verdict, 'ok');
  assert.equal(asked.transcript, 'Hello.');
  assert.deepEqual(asked.stories.map((s) => s.markdown), ['**S.** x', 'G']); // no Chinese notes
  const again = await (await fetch(`${base}/api/takes/${take.id}/transcribe`, { method: 'POST' })).json();
  assert.equal(again.review, null);

  const part = await fetch(`${base}/api/takes/${take.id}/audio`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);

  await fetch(`${base}/api/takes/${take.id}`, { method: 'DELETE' });
  assert.deepEqual(await (await fetch(`${base}/api/takes`)).json(), []);
  assert.equal((await readdir(path.join(dataDir, 'trash'))).length, 2);
});

test('follow-up answers belong to a main answer', async () => {
  const call = async (p, method = 'POST') => (await fetch(`${base}/api/takes/${p}`, { method })).json();
  const main = await (await post('topic=failure&question=Main%3F', wav())).json();
  await call(`${main.id}/transcribe`);
  const answer = async (question) => {
    const take = await (await post(new URLSearchParams({ parent: main.id, question }), wav())).json();
    await call(`${take.id}/transcribe`);
    return call(`${take.id}/review`);
  };
  const first = await answer('How?');
  assert.deepEqual([first.parent, first.topic], [main.id, 'failure']);
  assert.deepEqual(asked.thread, [{ question: 'Main?', transcript: 'Hello.' }]);
  await answer('And then?');
  assert.deepEqual(asked.thread.map((t) => t.question), ['Main?', 'How?']);
  await call(`${main.id}/review`);
  assert.equal(asked.thread, undefined);

  assert.equal((await post(`parent=${first.id}&question=x`, wav())).status, 400);
  assert.equal((await post(`parent=${main.id}`, wav())).status, 400);
  await call(main.id, 'DELETE'); // takes its follow-ups along
  assert.deepEqual(await (await fetch(`${base}/api/takes`)).json(), []);
});

test('rejects bad input', async () => {
  assert.equal((await post('topic=nope', wav())).status, 400);
  assert.equal((await post('topic=failure', Buffer.from('x'))).status, 400);
  assert.equal((await post('topic=failure', wav(), { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await fetch(`${base}/api/takes/..%2F..%2Fpackage/audio`)).status, 404);
  assert.equal((await fetch(`${base}/server.js%00`)).status, 404);
});

test('writing a story leaves the rest of the file alone', () => {
  assert.equal(writeStory(STORIES, { key: '3A', title: '3A. Cache bug', markdown: parseStories(STORIES)['3A'].markdown }), STORIES);
  const edited = writeStory(STORIES, { key: '3A', title: '3A. Cache bug', markdown: 'new\n## sneaky' });
  assert.equal(edited, STORIES.replace('**S.** x', 'new\n### sneaky'));
  const added = writeStory(STORIES, { key: 'Why Amazon?', title: 'Why Amazon?', markdown: 'Because' });
  assert.ok(added.startsWith(STORIES.trimEnd()));
  assert.deepEqual(storyKeys({ title: 'Why Amazon?', stories: ['3A', '99'] }, parseStories(added)), ['3A', 'Why Amazon?']);
  assert.equal(englishOnly('a\n主线\nb'), 'a\nb');
});

test('story edits are saved, backed up, and never overwrite newer text', async () => {
  const put = (body) => fetch(`${base}/api/stories`, { method: 'PUT', body: JSON.stringify(body) });
  const story = { key: '4', title: '4. Late launch', original: 'G', markdown: 'G2' };
  assert.equal((await (await put(story)).json())['4'].markdown, 'G2');
  assert.equal(await readFile(storiesFile, 'utf8'), STORIES.replace('\nG\n', '\nG2\n'));
  assert.equal((await readdir(path.join(dataDir, 'story-backups'))).length, 1);
  assert.equal((await put(story)).status, 409);
  assert.equal((await put({ ...story, original: 'G2', markdown: ' ' })).status, 400);
});

test('review request and reply', async () => {
  const input = { topic: topics[0], question: 'Q?', seconds: 60, transcript: 'one two three', stories: [] };
  assert.match(buildMessages(input)[1].content, /60 seconds, 3 words, 3 words per minute/);
  const good = JSON.stringify({ verdict: 'Weak.', red_flags: [{ quote: 'one', problem: 'p', fix: 'f' }, {}], improvements: 'oops' });
  assert.deepEqual(parseReview('```json\n' + good + '\n```').redFlags, [{ quote: 'one', problem: 'p', fix: 'f' }]);

  assert.deepEqual(parseFollowUps('{"follow_ups":["A?"," A? ",3,"B?"]}'), ['A?', 'B?']);
  const [system, user] = buildMessages({ ...input, thread: [{ question: 'Main?', transcript: 'I did it.' }] });
  assert.match(system.content, /Review only the answer to the follow-up/);
  assert.match(user.content, /Interviewer: Main\?\nCandidate: I did it\.[^]*FOLLOW-UP QUESTION: Q\?/);

  const sent = [], replies = ['   ', good];
  const ok = async (url, { body }) => {
    const { messages } = JSON.parse(body);
    const asking = /You are an Amazon interviewer/.test(messages[0].content);
    if (asking) sent.push(messages[1].content);
    return Response.json({ choices: [{ message: { content: asking ? '{"follow_ups":["A?"]}' : replies.shift() } }] });
  };
  const result = await requestReview({ ...input, stories: [{ title: 'Secret', markdown: 'Secret' }] }, { key: 'k', fetch: ok });
  assert.deepEqual([result.verdict, result.followUps], ['Weak.', ['A?']]);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /Secret/); // an interviewer hasn't read the stories
  await assert.rejects(requestReview(input, { key: 'k', fetch: async () => new Response('', { status: 402 }) }), /out of credit/);
});

test('stories are linked to topics outside the question bank', async () => {
  const put = (body) => fetch(`${base}/api/links`, { method: 'PUT', body: JSON.stringify(body) });
  const updated = await (await put({ topic: 'proud', stories: ['4'] })).json();
  assert.deepEqual(updated.find((t) => t.id === 'proud').stories, ['4']);
  assert.deepEqual(updated.find((t) => t.id === 'failure').stories, ['3A', '4']);
  assert.equal((await put({ topic: 'nope', stories: [] })).status, 400);
  assert.ok(topics.every((t) => !('stories' in t)));
});

test('deleting a story leaves the others alone', async () => {
  assert.equal(removeStory(STORIES, '3A'), '# T\n\n## 4. Late launch\n\nG\n');
  assert.equal(removeStory(STORIES, '4'), STORIES.slice(0, STORIES.indexOf('\n\n---')) + '\n');
  assert.equal(removeStory(writeStory(STORIES, { key: 'New', title: 'New', markdown: 'x' }), 'New'), STORIES);
  assert.equal(removeStory(STORIES, 'nope'), STORIES);

  const del = (body) => fetch(`${base}/api/stories`, { method: 'DELETE', body: JSON.stringify(body) });
  assert.equal((await del({ key: '3A', original: 'old text' })).status, 409);
  assert.deepEqual(Object.keys(await (await del({ key: '3A', original: '**S.** x' })).json()), ['4']);
  const backups = await readdir(path.join(dataDir, 'story-backups'));
  assert.match(await readFile(path.join(dataDir, 'story-backups', backups.sort().at(-1)), 'utf8'), /Cache bug/);
});
