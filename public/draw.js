// Shared by the page and the tests. No DOM here.

/** Chance of each topic on a single draw, in the 0-1 range. */
export function chances(topics) {
  const total = topics.reduce((sum, t) => sum + t.weight, 0);
  return new Map(topics.map((t) => [t.id, total ? t.weight / total : 0]));
}

/** Pick a topic in proportion to its weight, skipping `recent` ids, then a random wording. */
export function draw(topics, recent = [], random = Math.random) {
  const fresh = topics.filter((t) => t.weight > 0 && !recent.includes(t.id));
  const pool = fresh.length ? fresh : topics.filter((t) => t.weight > 0);
  if (!pool.length) return null;
  let r = random() * pool.reduce((sum, t) => sum + t.weight, 0);
  const topic = pool.find((t) => (r -= t.weight) < 0) ?? pool.at(-1);
  return { topic, question: topic.questions[Math.floor(random() * topic.questions.length)] };
}
