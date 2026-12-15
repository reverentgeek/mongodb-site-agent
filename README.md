# mongodb-site-agent

An open-source agent for a personal or company website. Visitors ask questions about the site and its GitHub projects, and get short answers with links to the sources. With its optional tools, the agent can also send the site's owner a message, or run an "avatar quest" that unlocks a discount code for visitors who answer questions about the site.

## How it works

- **MongoDB Atlas automated embedding** turns the stored text and each question into vectors with a Voyage model that MongoDB hosts. There's no embedding code and no Voyage API key.
- **Ingestion** reads the site through its [`llms.txt`](https://llmstxt.org/) and a GitHub account through the GitHub API. It splits everything into chunks and writes the ones that changed to a `chunks` collection.
- **The ask function** is a web-standard `(Request) => Response` handler, ready for a Netlify Function. It finds candidates with `$vectorSearch`, or with hybrid search (`$rankFusion` of `$vectorSearch` and full-text `$search`) so names the embedding model doesn't know still match, reranks the candidates with Atlas native reranking (`$rerank`) or, on a free cluster, the Atlas Rerank API, skips the LLM when nothing on the site matches well enough, and has Claude Haiku 5.5 answer from the matching chunks, streamed.

- **LangGraph.js** runs the agent as a small graph. A MongoDB checkpointer saves each conversation (its recent turns, a quest's progress, a message waiting for "yes") between requests, and `interrupt()` pauses the graph until the visitor confirms a message.
- **The chat widget** is a panel in plain browser JavaScript that streams the answers, with their sources, into speech bubbles.

```text
site llms.txt + GitHub API -> ingest.js -> MongoDB `chunks` (Atlas embeds `text`)
question -> /api/ask -> guards -> $vectorSearch (+ $search) -> rerank -> score gate -> Claude (+ tools) -> answer + source links
"yes" to a message draft -> /api/ask -> resume the paused graph -> send (no search, no LLM call)
```

## Status

Work in progress. Done so far:

- [x] Atlas vector index definition (`atlas/index.json`)
- [x] Ingestion: site pages from `llms.txt`, GitHub READMEs, a projects overview, and generated summaries for repositories with thin READMEs
- [x] A GitHub README audit (`scripts/audit-repos.js`)
- [x] The ask function (`src/ask.js`, with `examples/netlify/ask.js`)
- [x] A first tuning run of the cutoff with and without reranking (`scripts/tune.js`)
- [x] Hybrid search (`$rankFusion` of vector and full-text search) and a keyword eval (`scripts/eval-keywords.js`)
- [x] The chat widget (`widget/`)
- [x] Memory with LangGraph.js and a MongoDB checkpointer, and two tools: the avatar quest and sending a message (`src/agent.js`, `src/tools.js`)
- [ ] Tuning with real logged questions

## Setup

You need Node.js 24 or newer and a MongoDB Atlas cluster. The quickest way to get a cluster is below. Automated embedding works on every tier, including the free M0, but M0 without a payment method allows only 3 vector queries a minute, and a dedicated cluster (M10 and up) needs storage auto-scaling turned on, or creating the index fails. Use a database of its own (for example `site-agent`): the agent creates `chunks`, `questions` and `rate_limits` collections there, `checkpoints` and `checkpoint_writes` for conversations, and `messages` and `rewards` if you turn on the tools. Native reranking (the `$rerank` stage) needs MongoDB 9.0 or later, with Native Reranking turned on in Project Settings, and `rerank-3` needs a dedicated cluster. Free clusters run MongoDB 8.0, so on one, rerank through the Atlas Rerank API instead: create a model API key in Atlas, set it as `RERANK_API_KEY` and the endpoint listed with it as `RERANK_API_ENDPOINT`, and pass `createApiReranker()` to the handler (the Netlify example does this when the variable is set). The API serves the same models, `rerank-3` included, with nearly the same scores.

### Quick start with an Ephemeral cluster

An Atlas Ephemeral cluster is a free M0 cluster you create with one request, with no Atlas account (Public Preview; see [MongoDB's docs](https://www.mongodb.com/docs/atlas/tutorial/create-ephemeral-cluster/)):

```sh
curl -sS -X POST 'https://cloud.mongodb.com/api/atlas/v2/unauth/ephemeralClusters:create' \
  -H 'Accept: application/vnd.atlas.preview+json' \
  -H 'Content-Type: application/json' \
  -d '{"clusterName": "SiteAgent"}'
```

Save two values from the response right away: `connectionString` (your `MONGODB_URI`; this is the only time Atlas shows its password) and `claimUrl`. The cluster runs MongoDB 8.0, accepts connections from any IP address, and is paused after 48 hours and deleted after 7 days unless you claim it. Check its status until it says `ACTIVE`:

```sh
curl -sS 'https://cloud.mongodb.com/api/atlas/v2/unauth/ephemeralClusters/<clusterId>' \
  -H 'Accept: application/vnd.atlas.preview+json'
```

Then install, create the indexes, and ingest (below). Before the 48 hours are up, open the `claimUrl` in a browser and sign in to Atlas to keep the cluster. Claiming puts it in a new project of its own. Then add a payment method to the organization (without one, vector queries are limited to 3 a minute), create a model API key for the Rerank API, and create a database user with `readWrite` on the agent's database only for the deployed function.

```sh
pnpm install
cp .env.example .env   # then fill it in
```

| Variable | What it's for |
| --- | --- |
| `SITE_URL` | The site to index. It needs an `llms.txt`. |
| `GITHUB_USER` | The GitHub account whose public repositories to index |
| `OWNER_NAME` | Your name, for each chunk's label ("Page on Pat's website: ..."). Questions name you, and pages written in the first person don't, so without it those pages lose to ones that say your name |
| `GITHUB_TOKEN` | Optional, but without one GitHub allows only 60 requests an hour. `gh auth token` works. |
| `MONGODB_URI` | The Atlas connection string |
| `MONGODB_DB` | Database name (default `site_agent`). Give the agent a database of its own. |
| `ANTHROPIC_API_KEY` | For the repository summaries and the answers |
| `TURNSTILE_SECRET` | Cloudflare Turnstile secret key; when set, every question needs a valid token |
| `IP_HASH_SALT` | Any random string, used to hash visitors' IP addresses |
| `AGENT_ENABLED` | `true` to turn the assistant on (the Netlify example's kill switch) |

### Create the search indexes

`pnpm run create-index` creates the `chunks` collection and two search indexes, then waits until both can be queried: a Vector Search index named `chunks_auto` from [`atlas/index.json`](atlas/index.json), and a full-text Atlas Search index named `chunks_text` from [`atlas/text-index.json`](atlas/text-index.json), for hybrid search. It only creates what's missing. The index embeds the `text` field with `voyage-4` and allows filtering on `kind`:

```json
{
	"fields": [
		{ "type": "autoEmbed", "modality": "text", "path": "text", "model": "voyage-4" },
		{ "type": "filter", "path": "kind" }
	]
}
```

Atlas embeds documents in the background as they're written. It re-embeds a document only when its `text` changes.

The full-text index analyzes `text` and `title` with Lucene's English analyzer, so "sketchnote" also matches "sketchnotes":

```json
{
	"mappings": {
		"dynamic": false,
		"fields": {
			"text": { "type": "string", "analyzer": "lucene.english" },
			"title": { "type": "string", "analyzer": "lucene.english" }
		}
	}
}
```

A free cluster allows 3 search indexes; these are 2. `$rankFusion` needs MongoDB 8.0 or later, which every Atlas tier runs.

## Ingestion

```sh
node --env-file=.env scripts/ingest.js --dry-run --out chunks.json   # look first: no database, no Claude calls
node --env-file=.env scripts/ingest.js                               # write to MongoDB
node --env-file=.env scripts/ingest.js --only github                 # one source
```

What it does:

1. **Site:** reads `llms.txt`, fetches each page's Markdown copy, and splits it at headings into chunks of about 300 to 800 tokens. Long code samples are dropped, and images are replaced by their alt text (a gallery becomes one line). A heading with no text of its own goes with the section after it, and each chunk is labeled with its page, its heading path ("Featured Talks > Talk name") and, with `OWNER_NAME`, your name.
2. **GitHub:** skips forks. Each README becomes chunks, with the repository's description in front. The profile README (`user/user`) is included.
3. **Projects overview:** one line per repository, grouped by language, so the agent can answer "What has this person built?" Vector search returns only the closest few chunks, so a question about everything needs a chunk that lists everything.
4. **Summaries:** a repository whose README is missing or under 500 bytes gets a short summary from Claude Haiku 5.5, written from its description, file list, manifest and main source file. Summaries are marked `generated: true` and reused until the repository is pushed to again (or the prompt's `SUMMARY_VERSION` changes).
5. **Writes only what changed:** each chunk has a hash of its text. Unchanged chunks aren't written (so they aren't re-embedded), and chunks for removed pages are deleted. A page that returns 404 or 410 is treated as removed; any other error stops the run, and a source that returns nothing is skipped, so a deploy hiccup can't delete pages that still exist.

A chunk looks like this:

```json
{
	"_id": "https://example.com/some-post/#2",
	"source": "site",
	"kind": "post",
	"url": "https://example.com/some-post/",
	"title": "Some Post",
	"section": "Setting up the project",
	"text": "Blog post by Pat: Some Post. Section: Setting up the project.\n\n## Setting up the project\n\n...",
	"hash": "sha256:...",
	"updatedAt": "2026-12-08T17:02:11.000Z"
}
```

`kind` is `post`, `page`, `archive` (the `Optional` section of `llms.txt`), `repo`, `projects` or `profile`.

## The ask function

`createAskHandler()` in [`src/ask.js`](src/ask.js) returns a `(request, { ip }) => Response` function. [`examples/netlify/ask.js`](examples/netlify/ask.js) wraps it as a Netlify Function at `/api/ask`, with Netlify's per-minute rate limit.

Install it in your site from GitHub (it isn't on npm), pinned to a release tag:

```sh
pnpm add github:reverentgeek/mongodb-site-agent#v0.7.0
```

```js
import { createApiReranker, createAskHandler } from "mongodb-site-agent";
```

The package is the handler and search code in `src/` and the chat widget in `widget/`. Ingestion, the index script, and tuning run from a clone of this repo.

For each `POST { question, sessionId, token }` it:

1. Checks the kill switch, the input (up to 500 characters), the Cloudflare Turnstile token (when `TURNSTILE_SECRET` is set) and a daily limit per salted IP hash.
2. Loads the conversation from the LangGraph checkpointer, so follow-ups like "How do I run it?" work. The search uses the previous question too. If the conversation is paused waiting for a "yes" or "no" to a message draft, a "yes" or "no" resumes it and nothing else happens.
3. Answers small talk from code, with no search and no LLM call: a greeting ("hi", "Who are you?", or "What can you do?"), a thank-you, "Do you speak Spanish?", and, if you gave it jokes, a request for one ("Tell me a joke"). Only whole messages count ("Hi, do you draw dogs?" is a question), and never the reply to "What would you like to say?" or to a waiting draft. See [Replies with some personality](#replies-with-some-personality).
4. Finds 20 candidates with `$vectorSearch`, or with hybrid search when `searchOptions.textIndex` is set, reranks them with `rerank-3` (in the pipeline, or through the API when a reranker is passed), and keeps the best 8 that score at least 0.55.
5. If nothing clears the cutoff, it answers with a fixed "I can only answer questions about..." reply, with no LLM call. With tools on, a few exceptions, decided by code: a quest answer ("B" matches no page; code grades it, with no search and no LLM call), a question that names the quest ("Start the quest again") or comes right after one ended ("try again"), and a question that clears the same cutoff against the tools' descriptions ("Do you have a coupon code?").
6. Otherwise it streams Claude Haiku 5.5's answer as newline-delimited JSON: a `sources` event, `text` events, then `done` (or `error`). Claude can call the tools along the way.
7. Logs the question, top score, timing, token usage and any tools called to `questions`. Questions from the widget's test mode (and from `scripts/ask.js`) are marked `test: true`, and so are the messages and rewards they lead to. Conversations expire a day after their last message, and logs, messages, rewards and rate-limit counters after 90 days, through TTL indexes (`pnpm run create-index` creates them).

Try it without Netlify (Turnstile is skipped):

```sh
node --env-file=.env scripts/ask.js "What is this site about?"
node --env-file=.env scripts/ask.js --session <uuid> "Tell me more"
```

To choose the cutoff, run the test questions in `test/questions.json` and compare scores:

```sh
pnpm run tune -- --rerank   # or --api, to rerank through the API with RERANK_API_KEY
pnpm run tune -- --api --hybrid
```

### Hybrid search

Vector search finds pages by meaning, but an embedding model can miss a name it has never seen: on this repo's test set, "Udemy" and "Sketchnote School" never reached the reranker, "GDevCon" came in 16th, and "Zola" matched Zendesk projects. Hybrid search adds a full-text search for the question's words and merges the two lists with `$rankFusion` (reciprocal rank fusion, equal weights), then reranks as before. Turn it on with the `chunks_text` index and:

```js
createAskHandler( { /* ... */ searchOptions: { textIndex: "chunks_text" } } );
```

`scripts/eval-keywords.js` measures it with the questions in `test/keyword-questions.json`, each with one right page. On this site, with 20 candidates and `rerank-3`:

| | Vector search | Hybrid search |
|---|---|---|
| 32 project-name and topic questions | right page found for 32, first for 30 | the same |
| 21 rare-word questions (a name on one page, outside its title) | found for 19, first for 17 | found for 21, first for 19 |

It adds about 30 to 75 ms a question. A keyword weight of 0.5 was no better than vector search alone, and 2 no better than 1. The off-topic gap narrowed a little (an injection prompt that matches a page by keyword scored 0.497, under the 0.55 cutoff), so run `tune --hybrid` after turning it on.

```sh
pnpm run eval -- --api            # vector search
pnpm run eval -- --api --hybrid   # hybrid search
```

### Replies with some personality

Give the assistant a name with `site.assistantName` (`site: { siteName, siteUrl, owner, assistantName: "DoodleBot" }`). The system prompt tells Claude its name, and that it isn't you, and the default greeting says it.

The replies code writes (off topic, small talk, and the daily limit) are plain unless you pass `replies`. Each one is text, or a list to pick from at random, so a visitor who asks twice doesn't get the same line:

```js
createAskHandler( {
	/* ... */
	replies: {
		offTopic: [ "Hmm, I've read everything on this site, and that's not in there.", "Great question! Wrong website, though." ],
		help: "Try asking about a post, a talk, or one of the projects.",
		greeting: "Hi there! I've read everything on this site, so ask away.",
		thanks: [ "You're welcome!", "Anytime!" ],
		asides: [ { match: /\bbacon\b/i, reply: "Too much bacon? I don't understand the question." } ],
		decline: [ /^what's the capital of peru/i ],
		jokes: [ { setup: "Why wouldn't the leopard play hide-and-seek?", punchline: "Because he was always spotted." } ],
		jokeIntro: "Here's one of my favorites:",
		offTopicJokeIntro: "But since you came all this way, here's a joke:",
		consolation: "Here's a joke to make up for it:",
		jokesUrl: "https://example.com/jokes/",
		jokesLink: "More jokes",
		dailyLimit: "I've answered so many questions today that I need a nap. Come back tomorrow?"
	}
} );
```

With `jokes`, an off-topic question gets one (between the first line and the help line), "Tell me a joke" gets one with no search and no LLM call, and so does a wrong quest answer, before how to play again. Without `jokes`, a joke request is searched for like any question. The help line ends with what else the agent can do, from the tools that are on. A reply code writes keeps a waiting draft or an open quest question, with its reminder, just like an answer. Give the quest its own line for a win with `cheer` in its options (`cheer: "All 3 right! You know this site better than I do."`).

**Languages.** Claude answers in the language of the question, and search finds the right pages for a question in another language. "Do you speak Spanish?" or "¿Hablas español?" matches no page, though, so code answers it, in Spanish, French, German, Portuguese or Italian, and in English for other languages. Set `language` to write your own reply.

**Asides.** `asides` gives a question that matches nothing on your site its own first line, in place of an `offTopic` one. `match` is a regular expression. It's checked only after the score cutoff, so "Does Pat like bacon?" still gets an answer if a page has one.

**Questions your own pages quote.** If you write a post that says "ask my agent the capital of Peru," that question now matches your post, clears the cutoff, and reaches the LLM. List questions like that in `decline`, and code answers them with the off-topic reply, with no search and no LLM call. After you publish a page about your agent, run `pnpm run tune --api --hybrid`: it lists the off-topic questions that get past the cutoff. (It tests search alone, so questions in `decline` are still listed.)

Off-topic replies get the shrug drawing in the widget, and small talk gets the usual one. The daily limit's error has `code: "daily-limit"`, so the widget can tell it from a host's per-minute 429.

## Tools: the avatar quest and messages

Both tools are off unless you pass them. The rule for both: **code decides, never the model.** Claude chooses when to call a tool. The tool reads the visitor's own words, checks the saved state and the limits, and writes the parts that must be exact (the questions, the result, the code, the draft) straight to the visitor. When a tool has shown everything, the turn ends without another model call. A visitor who talks Claude into calling a tool still has to answer the question right, or type "yes" themselves.

```js
import { createAskHandler, netlifyFormDelivery } from "mongodb-site-agent";

createAskHandler( {
	/* ... */
	tools: {
		quest: {
			questions: [ { question: "How soon is an avatar usually ready?", choices: [ "48 hours", "2 weeks" ], answer: 0 }, /* ... */ ],
			code: process.env.AVATAR_QUEST_CODE, // keep the code out of your repo
			reward: "50% off a hand-drawn avatar",
			howToUse: "Enter it at checkout on the [avatars page](https://example.com/avatars/)."
		},
		message: { deliver: netlifyFormDelivery( { path: "/contact/thanks/" } ) }
	}
} );
```

**The avatar quest** asks 3 multiple-choice questions, picked at random from yours, and all 3 right shows the code. It's open book: the visitor can ask the agent anything while it's on, including questions that help with a quest question, and the open question is shown again after each answer. Code grades a reply that's a letter, or exactly the words of one choice, with no model call; anything else, like "Is it 48 hours?", is answered as a question. The right answers never go to the model. A wrong answer ends the quest, and "start the quest again" (or "try again" right after) starts a new one with new questions, without the model choosing to: code routes it to `start_avatar_quest`. A visitor can start 3 quests a day (by hashed IP, so a new session doesn't reset it). The code is one you create in your store (with a usage limit and an end date), so a shared code costs only what you allow.

**Messages** start when a question clearly asks to send one: it scores at least 0.7 against the message tool's description (`routeScore`), and then Claude has to call `send_message` (a forced `tool_choice`). With the visitor's words, Claude drafts them; without, the tool asks "What would you like to say?" and drafts the visitor's next reply word for word, with any email address as the reply-to. Left to itself, Claude would sometimes ask in its own words and then answer the reply ("Do you draw dogs?") instead of drafting it. Drafts are shown to the visitor exactly as they'll be sent, and sent only when the visitor replies "yes". The graph pauses with LangGraph's `interrupt()` between the two requests. "no" cancels the draft, but it's kept for one more turn, which skips the score gate, so "wait, send it after all" brings it back. A reply with an email address ("Did you forget my email? It's sam@example.com") adds it as the reply-to, in code, and shows the draft again. Anything else is answered like any question (off-topic ones still get the canned reply), the draft keeps waiting, and the answer ends with a reminder; Claude sees the waiting draft, so "actually, say I loved the demo" revises it with `send_message`. Each message is saved to the `messages` collection before `deliver` is called, so a failed delivery loses nothing. A visitor can send 3 messages a day (cancelled drafts don't count).

**Netlify Forms delivery.** `netlifyFormDelivery()` posts the message to a Netlify Form, which emails it to you, with the visitor's email (if they gave one) as the Reply-To. Netlify only accepts forms it found in your built HTML, so add a hidden one to a static page and pass that page's path (and leave out `siteUrl`, so a deploy preview posts to its own site):

```html
<form name="agent-message" data-netlify="true" netlify-honeypot="bot-field" hidden>
  <input name="message"><input name="email"><input name="session"><input name="bot-field">
  <input type="hidden" name="subject" data-remove-prefix>
</form>
```

Pass `subject` (`netlifyFormDelivery( { path, subject: "Site agent message" } )`) to give the notification email its own subject line. It overrides the one set in the Netlify UI, which may cover every form on the site.

Turn on form detection in Netlify (Forms, then Enable form detection) and set up a notification email. Netlify's docs show browser posts to any path on the site; a post from a function isn't documented, so send a test message after you deploy, and check Netlify's spam list if it doesn't show up. Forms are unlimited on Netlify's credit-based plans; on a legacy Free or Starter plan, a site gets 100 submissions a month across all its forms. Any other delivery works the same way: `deliver` is just `async ( { message, replyTo, sessionId, origin } ) => {}`.

Try the tools from the command line with `--tools` (questions from `examples/quest-questions.json`, messages saved but not delivered):

```sh
node --env-file=.env scripts/ask.js --tools --hybrid --session <uuid> "Can I play the avatar quest?"
```

## The chat widget

[`widget/agent.js`](widget/agent.js) is the chat panel: plain browser JavaScript with no framework and no build step. It opens beside a button you supply, sends each question to the ask function, and streams the answer into a speech bubble, with the source links under it. Answers are rendered from a small Markdown subset straight into DOM nodes, never as HTML, and only `http` and `https` links become links. The conversation lasts as long as the browser tab, so it survives moving between pages. Its styles are in [`widget/agent.css`](widget/agent.css).

```js
import { createSiteAgent } from "mongodb-site-agent/widget";
import "mongodb-site-agent/widget/agent.css"; // with a bundler; or link the file

const launcher = document.querySelector( "#ask" );
const agent = createSiteAgent( {
	launcher,
	subtitle: "From my posts and projects",
	suggestions: [ "What do you write about?", "What are your favorite projects?" ]
} );
launcher.addEventListener( "click", agent.toggle );
```

`createSiteAgent()` builds the panel (hidden) and returns `{ open, close, toggle, panel }`. The options:

| Option | Default | What it does |
|---|---|---|
| `launcher` | none | The button that opens the panel. It gets `aria-expanded` and an `is-open` class, and focus returns to it when the panel closes. |
| `endpoint` | `"/api/ask"` | Where questions go. |
| `turnstileSiteKey` | `""` | A Cloudflare Turnstile site key. With one, the panel loads Turnstile and sends a token with each question. |
| `title`, `subtitle` | `"Ask about this site"`, none | The header text. |
| `headerImage` | none | A round image (a logo, a sticker, a face) on the header's top edge. |
| `greeting`, `suggestionsLabel`, `suggestions` | a short greeting, `"Try one of these, or ask your own:"`, none | The first message, and buttons that ask a question in one click. |
| `note` | a reminder to check the links | Small print under the input. Say how long you keep questions here. |
| `placeholder` | `"Ask a question"` | The input's placeholder. |
| `art` | none | Your drawings as SVG markup: `ok`, `thinking`, `shrug`, `thinkingText`, and `thinkingDots`, plus `searching` (shown until the response starts, while the site is searched) and `working` (while a tool runs, from the server's `status` event) if you have them. With them, each answer gets a figure beside it, like a comic strip. Without them, the panel shows "Thinking…" and "…" instead. |
| `errors` | English messages | Replacements for the error messages, keyed by HTTP status (`404`, or `429` for a host's per-minute limit), the server's error code (`daily-limit`), `failed`, or `verify`. The server's own message is used for a code with no replacement. |
| `testParam`, `testNote` | `"agent-test"`, a short notice | Test mode, for you: open any page with `?agent-test` once, and this browser's questions are logged with `test: true` until you open one with `?agent-test=off`. The notice is added to the small print while it's on. Set `testParam` to `null` to turn test mode off. See [Leaving your own tests out](#leaving-your-own-tests-out). |
| `storageKey`, `maxLength`, `container` | `"site-agent"`, `500`, `document.body` | Where the conversation is saved, the longest question, and where the panel goes. |

Theme it with the custom properties at the top of `agent.css` (`--agent-ink`, `--agent-blue`, and the rest), and `--agent-font` for the font. [`examples/widget/index.html`](examples/widget/index.html) is a page with a plain button. Serve the repo (for example, `python3 -m http.server`) and open `/examples/widget/` to try it.

### Leaving your own tests out

Your own questions would skew what you learn from the log. Open any page of your site with `?agent-test` (`https://example.com/?agent-test`), then open the panel once: from then on, that browser sends `test: true` with each question, the small print says test mode is on, and the server logs each question with `test: true`. It's kept in localStorage, so it lasts across visits and networks. Do it once on each browser and device you test from, and open a page with `?agent-test=off` to stop. Questions from `scripts/ask.js` are always marked.

Leave them out of a usage report with `{ test: { $ne: true } }`:

```js
db.questions.aggregate( [ { $match: { test: { $ne: true } } }, { $group: { _id: "$reason", count: { $sum: 1 } } } ] );
```

Anyone can turn test mode on, but all it does is mark their own questions, so the worst case is a visitor missing from your report. Rate limits and everything else work the same.

To keep pages light, load the script and CSS on the first click instead of on every page. reverentgeek.com does that: its sticker button imports both from a small bundle the first time someone clicks it.

## Audit your GitHub repositories first

Better READMEs make better answers than generated summaries do. This lists the public, non-fork, non-archived repositories with a missing or thin README, no description, or no topics:

```sh
GITHUB_TOKEN=$(gh auth token) node scripts/audit-repos.js your-github-user
```

## Development

```sh
pnpm test
pnpm run lint
```

## License

[MIT](LICENSE)
