# BQ Practice

Practice behavioral interview questions out loud. The app asks you a question, records your answer, transcribes it, and tells you what an interviewer would worry about.

It runs on your Mac. The question bank follows Amazon's Leadership Principles, and you can replace it with your own.

![A question is read aloud while its text and topic stay hidden](docs/practice.jpg)

## Features

- **Hear the question, as in a real interview.** The text and the topic stay hidden until you ask for them or finish answering. You can choose the voice and its volume.
- **Questions come up in realistic proportions.** There are 29 topics and 134 questions, drawn by weight.
- **Record and replay.** Every take is kept, so you can compare today's answer with last week's.
- **Offline transcription.** It uses the speech model built into macOS. Click a sentence to hear it.
- **Feedback with red flags (optional).** DeepSeek compares your answer with your prepared story and points out contradictions, blame, missing results and more, with a fix for each.
- **Follow-up questions, as a real interviewer would ask.** The AI asks three questions about what you just said. You hear each one, record your answer, and get short feedback. Follow-up answers are kept under the main answer.
- **Your prepared stories next to each question.** Write them in the app or in a Markdown file.

![Feedback on an answer, with red flags at the top](docs/feedback.jpg)

## Get started

You need:

- macOS 26 or later
- Node.js 20.12 or later
- Xcode Command Line Tools (`xcode-select --install`)

```bash
git clone https://github.com/Capital-Hu/bq-practice.git
cd bq-practice
npm start
```

Your browser opens http://localhost:4173. There is nothing to `npm install`. The first start takes a few seconds to build the transcriber, and the first transcription may download Apple's English speech model.

You can also double-click `start.command` in Finder.

### Use it as a Mac app

To get a regular app with its own window and Dock icon, run this once in the repo folder:

```bash
npm run app
```

It builds **BQ Practice.app** into `~/Applications`, so you can open it from Spotlight or Launchpad, or keep it in the Dock. The app starts the server when it opens and stops it when you quit. If `npm start` is already running, the app uses that server instead.

The app runs the code and your data from this folder, with the `node` you build it with. After you move the folder or switch Node versions, run `npm run app` again. The first time you record, macOS asks whether **BQ Practice** may use the microphone.

### Turn on AI feedback

Copy `.env.example` to `.env` and add a [DeepSeek API key](https://platform.deepseek.com). Everything else works without one.

### Add your stories

Click **Write one** under any question, or start from the example:

```bash
mkdir -p data && cp stories.example.md data/stories.md
```

Each `## ` heading starts a story. Use **Use another story…** to attach one story to several topics. Deleting a story removes it from the file; the version before every edit or deletion is in `data/story-backups/`.

## Shortcuts

| Key | Action |
|---|---|
| **N** | Next question |
| **P** | Play the question again |
| **R** | Start or stop recording |
| **F** | Next follow-up question, once the feedback is ready |

## Privacy

Recording and transcription happen on your Mac, and audio never leaves it. The server only accepts connections from your own computer.

AI feedback sends text to DeepSeek: the question, your transcript, its length, your prepared stories for that topic, and `BQ_PROFILE` if you set it. For a follow-up answer it also sends the main answer and the follow-ups before it. This happens after each recording of 15 words or more (5 for a follow-up). Untick **AI feedback after each recording** to send only when you click the button. Without an API key, nothing is sent.

Your personal files are in places git ignores:

| Path | Contents |
|---|---|
| `data/*.m4a`, `data/*.json` | Recordings, transcripts and feedback |
| `data/stories.md` | Your stories (or the file set in `BQ_STORIES`) |
| `data/story-links.json` | Which story goes with which topic |
| `data/corrections.txt` | Your own transcript corrections |
| `data/trash/`, `data/story-backups/` | Deleted recordings, and your story file before each edit |
| `.env` | API key and settings |

Git does not back these up, so keep your own copy of `data/`.

## Customize

- **Questions and weights:** edit `questions.json` and refresh the page.
- **Misheard words:** add lines such as `Rediz => Redis` to `corrections.txt`. Put names of people and companies in `data/corrections.txt`.
- **Feedback rules:** edit the prompt in `review.js`.

Lines that contain Chinese characters in a story are treated as study notes: they stay in the file but are not shown in the app or sent for feedback.

## How it works

| File | Role |
|---|---|
| `public/` | The page. Plain HTML, CSS and JavaScript, with no framework or build step |
| `server.js` | Local Node server: saves recordings, runs the transcriber, edits stories |
| `review.js` | DeepSeek prompt and request |
| `native/transcribe.swift` | Command-line tool around Apple's SpeechTranscriber |
| `native/app.swift`, `scripts/build-app.sh` | The Mac app: a window around the page that starts and stops the server |

Run the tests with `npm test`.

## Limits

- The transcriber often drops "um" and mishears some words. Listen to the recording to check for filler words.
- AI feedback varies from run to run and can be wrong. Treat it as a second opinion.
- The weights are not official. Those marked `reported` follow a [ranking of candidate reports](https://dglearning.substack.com/p/15-amazon-behavioral-questions-ranked), and those marked `estimate` are guesses.

This project is not affiliated with Amazon, Apple or DeepSeek.

## License

[MIT](LICENSE)
