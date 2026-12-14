// Asks DeepSeek to review one answer. Only text is sent, never audio.

const URL_ = 'https://api.deepseek.com/chat/completions';

const RED_FLAGS = `RED FLAGS are things that could make an interviewer reject the candidate. Report every real one, and only real ones; an empty list is fine. Look for:
- Facts or numbers that contradict the prepared story, an earlier answer, or each other. Compare every number, date and duration. A contradiction always belongs in red_flags, never in improvements
- Blaming or speaking badly about other people; making excuses; not owning a mistake
- Never saying what the candidate personally did (only "we")
- Not answering the question that was asked
- Harm to users, security, privacy or production that the candidate seems careless about
- Revealing confidential details of an employer
- A failure or feedback story with no learning, or a "failure" that is not one
- Claims that sound exaggerated or fall apart under one follow-up question`;

const RULES = `- The transcript comes from speech recognition. It mishears words ("row" as "rope") and drops "um". Never criticise punctuation, spelling, or a word that is probably misheard. If a number looks wrong because it may be misheard, say so.
- The prepared story is the source of truth for facts. The answer does not need to match its wording, and one good story is enough.
- "quote" must be copied exactly from the transcript, at most 20 words, or "" when the problem is something missing.
- Never invent facts. In better_answer use only facts from the transcripts and prepared stories, and write [add: ...] where something is missing.
- Write in simple spoken English only. Never use Chinese.`;

const MAIN = `You coach a candidate for Amazon software engineer behavioral interviews (Leadership Principles, STAR format). Review one spoken answer honestly and specifically. A weak answer must be called weak.

You get the question, the answer's length, an automatic transcript, and the candidate's own prepared stories if there are any.

${RED_FLAGS}
IMPROVEMENTS are everything else worth fixing, most important first, at most 5: unclear situation, missing STAR part, no result or number, too much background, hard-to-follow structure, length or pace, wording an interviewer would misunderstand.
Rules:
${RULES}
- A good answer takes about 60-120 seconds. A normal pace is 120-160 words per minute.

Reply with one json object in exactly this shape:
{"verdict": "one or two sentences: would this answer pass, and the main reason",
 "red_flags": [{"quote": "", "problem": "why this hurts", "fix": "what to say instead"}],
 "improvements": [{"quote": "", "problem": "", "fix": ""}],
 "strengths": ["at most 3, short"],
 "missed": ["important points from the prepared story that were left out, at most 4"],
 "better_answer": "a full improved answer the candidate can say aloud in about 90 seconds, keeping their own style"}`;

// Written in a separate request that never sees the prepared stories, because an interviewer hasn't either.
const ASK = `You are an Amazon interviewer in a software engineer behavioral interview. You asked a question and heard the candidate's answer. Write the 3 follow-up questions you would most likely ask next.
- Each one digs into something specific the candidate said or left vague: their own part, how they decided, alternatives and trade-offs, how a number was measured, other people's reactions, or what they would do differently.
- They will be read aloud, so make each one short (at most 30 words), natural, and a single question.
- Never ask what was already clearly answered.
- The answer is an automatic transcript. If a name or word looks misheard, ask about it in general terms instead of repeating it.
- Write in simple spoken English only. Never use Chinese.

Reply with one json object in exactly this shape: {"follow_ups": ["", "", ""]}`;

const FOLLOW_UP = `You coach a candidate for Amazon software engineer behavioral interviews. The candidate has answered a main question, and the interviewer then asked a follow-up. Review only the answer to the follow-up, honestly and briefly. The earlier answers are context.

${RED_FLAGS}
IMPROVEMENTS are the one or two other changes that matter most.

Rules:
${RULES}
- A good follow-up answer is direct: the answer first, then one concrete detail, in about 15-60 seconds. It does not need the STAR format, and repeating the main story is a weakness. A new detail is not a contradiction just because it was not mentioned earlier.

Reply with one json object in exactly this shape:
{"verdict": "one sentence: does this satisfy the interviewer, and why",
 "red_flags": [{"quote": "", "problem": "why this hurts", "fix": "what to say instead"}],
 "improvements": [{"quote": "", "problem": "", "fix": ""}],
 "better_answer": "an improved answer of 2 to 4 sentences, keeping their own style"}`;

/** `thread` is set for a follow-up: the questions and answers before it, starting with the main one. */
export function buildMessages({ topic, question, seconds, transcript, stories, profile, thread }) {
  const words = transcript.split(/\s+/).length;
  const prepared = stories.length
    ? stories.map((s) => `### ${s.title}\n${s.markdown}`).join('\n\n')
    : `None. The candidate has not prepared a story for this question.${thread ? '' : ' Leave "missed" empty.'}`;
  const before = thread
    ? `EARLIER IN THE INTERVIEW:\n${thread.map((t) => `Interviewer: ${t.question}\nCandidate: ${t.transcript}`).join('\n\n')}\n\n` : '';
  return [
    { role: 'system', content: thread ? FOLLOW_UP : MAIN },
    { role: 'user', content: `${profile ? `ABOUT THE CANDIDATE: ${profile}\n` : ''}${before}${thread ? 'FOLLOW-UP QUESTION' : 'QUESTION'}: ${question}\nTOPIC: ${topic.title} (${topic.lp})\nLENGTH: ${Math.round(seconds)} seconds, ${words} words, ${Math.round(words / (seconds / 60 || 1))} words per minute\n\nTRANSCRIPT:\n${transcript}\n\nPREPARED STORIES:\n${prepared}` },
  ];
}

const readJson = (content) => JSON.parse(content.replace(/^\s*```(?:json)?|```\s*$/g, ''));
const text = (x) => (typeof x === 'string' ? x.trim() : '');
const list = (x) => (Array.isArray(x) ? x : []);

export function parseFollowUps(content) {
  const questions = [...new Set(list(readJson(content).follow_ups).map(text).filter(Boolean))].slice(0, 3);
  if (!questions.length) throw new Error('no questions');
  return questions;
}

/** Turn the model's reply into a predictable shape. Throws when it isn't usable. */
export function parseReview(content) {
  const raw = readJson(content);
  const points = (x) => list(x).map((p) => ({ quote: text(p?.quote), problem: text(p?.problem), fix: text(p?.fix) })).filter((p) => p.problem);
  const review = {
    verdict: text(raw.verdict), redFlags: points(raw.red_flags), improvements: points(raw.improvements),
    strengths: list(raw.strengths).map(text).filter(Boolean), missed: list(raw.missed).map(text).filter(Boolean),
    betterAnswer: text(raw.better_answer),
  };
  if (!review.verdict) throw new Error('no verdict');
  return review;
}

const REASONS = {
  401: 'DeepSeek rejected the API key. Check DEEPSEEK_API_KEY.',
  402: 'Your DeepSeek account is out of credit.',
  429: 'DeepSeek is rate-limiting requests. Try again in a minute.',
};

/** Review an answer. A main answer also gets follow-up questions; if only those fail, the review is still returned. */
export async function requestReview(input, { model = 'deepseek-v4-pro', ...options }) {
  const { question, transcript, thread } = input;
  const followUps = thread ? undefined : complete([
    { role: 'system', content: ASK }, { role: 'user', content: `QUESTION: ${question}\n\nANSWER:\n${transcript}` },
  ], parseFollowUps, { model, ...options }).catch((e) => { console.warn('no follow-up questions:', e.message); });
  const review = await complete(buildMessages(input), parseReview, { model, ...options });
  return { ...review, followUps: await followUps, model };
}

async function complete(messages, parse, { key, model, fetch: send = fetch }) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await send(URL_, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        // JSON mode is only documented without thinking, so thinking is off.
        body: JSON.stringify({ model, messages, thinking: { type: 'disabled' }, response_format: { type: 'json_object' }, max_tokens: 8000 }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new Error(e.name === 'TimeoutError' ? 'DeepSeek took too long to answer. Try again.' : 'Could not reach DeepSeek. Check your connection.');
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(REASONS[res.status] ?? `DeepSeek error ${res.status}${body?.error?.message ? `: ${body.error.message}` : ''}`);
    }
    try {
      const reply = await res.json();
      return parse(reply.choices[0].message.content);
    } catch { // JSON mode occasionally returns blank content; one retry is usually enough
      if (attempt === 2) throw new Error('DeepSeek sent an unreadable reply. Try again.');
    }
  }
}
