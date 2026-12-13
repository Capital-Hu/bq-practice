// Shared by the page, the server and the tests.

const HAN = /\p{Script=Han}/u;

/** Keys of the prepared stories for a topic: the ones the user linked, plus one titled like the topic. */
export const storyKeys = (topic, stories) => [...new Set([...(topic.stories ?? []), topic.title])].filter((k) => stories[k]);

/** The story without any lines that contain Chinese study notes. */
export const englishOnly = (markdown) => markdown.split('\n').filter((line) => !HAN.test(line)).join('\n').trim();

const keyOf = (title) => title.match(/^(\d+[A-Z]?)\./)?.[1] ?? title;

/** Split one "## " section into its heading, leading Chinese notes, body and trailing separator. */
function parseSection(section) {
  const [heading, ...rest] = section.split('\n');
  const title = heading.slice(3).trim();
  const text = rest.join('\n');
  const tail = text.match(/\s*(?:\n---\s*)?$/)[0];
  const lines = text.slice(0, text.length - tail.length).split('\n');
  let n = 0;
  while (n < lines.length && (!lines[n].trim() || HAN.test(lines[n]))) n++;
  return { key: keyOf(title), title, notes: lines.slice(0, n).join('\n').trim(), markdown: lines.slice(n).join('\n').trim(), tail };
}

const sections = (text) => text.split(/^(?=## )/m);

/** { key: { title, markdown } }, keyed by "1A", "2", or the whole title when it has no number. */
export function parseStories(text) {
  return Object.fromEntries(sections(text).filter((s) => s.startsWith('## ')).map(parseSection)
    .map(({ key, title, markdown }) => [key, { title, markdown }]));
}

/** Replace a story's body, or append a new story. Everything else in the file is left exactly as it was. */
export function writeStory(text, { key, title, markdown }) {
  const body = markdown.trim().replace(/^## /gm, '### '); // a "## " line would start another story
  const parts = sections(text);
  const i = parts.findIndex((s) => s.startsWith('## ') && parseSection(s).key === key);
  if (i < 0) return `${text.trimEnd()}\n\n---\n\n## ${title}\n\n${body}\n`;
  const old = parseSection(parts[i]);
  parts[i] = `## ${old.title}\n\n${old.notes ? `${old.notes}\n\n` : ''}${body}${old.tail}`;
  return parts.join('');
}

/** Cut a story out, along with the separator that followed it (or led to it, if it was last). */
export function removeStory(text, key) {
  const parts = sections(text);
  const i = parts.findIndex((s) => s.startsWith('## ') && parseSection(s).key === key);
  if (i < 0) return text;
  const wasLast = i === parts.length - 1;
  parts.splice(i, 1);
  return wasLast ? `${parts.join('').replace(/\s*(\n---\s*)?$/, '')}\n` : parts.join('');
}
