// Replies that code writes, with no search and no LLM call: the off-topic reply, a greeting,
// a "you're welcome", and jokes. A site can give them some personality: several openers to
// rotate through, its own jokes, its own wording. Without options, they're plain.

const pick = ( list, random ) => list[Math.floor( random() * list.length )];
const asList = value => ( value === undefined ? [] : Array.isArray( value ) ? value : [ value ] );

// Whole messages only: "Hi, do you draw dogs?" is a question, so it's searched for
const GREETING = /^(?:hi|hello|hey|heya|hiya|howdy|yo|greetings|good (?:morning|afternoon|evening|day))(?:,?\s+(?:there|all|everyone|friend|folks|[\p{L}'-]+))?[\s!.,?\p{Extended_Pictographic}️]*$/iu;
// "Who are you?" and "What's your name?" get the greeting, which says what it can do
const WHO = /^(?:(?:and\s+)?who\s+(?:are|r)\s+(?:you|u)|what(?:'s|\s+is)\s+your\s+name|what\s+are\s+you|do\s+you\s+have\s+a\s+name)[\s!.?]*$/iu;
const THANKS = /^(?:(?:ok(?:ay)?|cool|great|awesome|perfect|nice),?\s+)?(?:thanks|thank you|thx|ty|cheers|much appreciated)(?:\s+(?:so much|a lot|very much|again))?(?:,?\s+[\p{L}'-]+)?[\s!.,\p{Extended_Pictographic}️]*$/iu;
const JOKE = [
	// "Tell me a joke", "Can you tell me another dad joke, please?", "Give me your best pun"
	/^(?:please\s+)?(?:(?:can|could|will|would)\s+you\s+)?(?:tell|give|share|hit)\s+me\s+(?:a|an|another|one more|your best|a good|a funny)\s+(?:(?:good|funny|bad)\s+)?(?:dad\s+)?(?:joke|pun)(?:,?\s+please)?[\s!.?\p{Extended_Pictographic}️]*$/iu,
	// "Know any jokes?", "Got any dad jokes?", "Another joke!", "Make me laugh", "Joke please"
	/^(?:(?:do\s+you\s+)?(?:know|have|got)\s+any\s+(?:(?:good|funny)\s+)?(?:dad\s+)?(?:jokes|puns)|(?:another|one more)\s+(?:dad\s+)?(?:joke|pun)|make me (?:laugh|smile|groan)|(?:a\s+)?(?:dad\s+)?joke,?\s+please|(?:dad\s+)?jokes?)[\s!.?\p{Extended_Pictographic}️]*$/iu
];

/** "greeting", "thanks", "joke" or null: what kind of small talk a whole message is. */
export function smallTalk( question ) {
	const text = String( question ).trim();
	if ( JOKE.some( r => r.test( text ) ) ) return "joke";
	if ( GREETING.test( text ) || WHO.test( text ) ) return "greeting";
	if ( THANKS.test( text ) ) return "thanks";
	return null;
}

/** What else visitors can ask for, from the tools that are on: " You can also ask me to ..." */
export function toolExtras( owner, toolsets = [] ) {
	const extras = [
		toolsets.some( t => t.name === "message" ) && `send ${ owner } a message`,
		toolsets.some( t => t.name === "quest" ) && "play the avatar quest"
	].filter( Boolean );
	return extras.length ? ` You can also ask me to ${ extras.join( " or " ) }.` : "";
}

/**
 * The replies, for createAskHandler()'s `replies` option. Every one is optional, and a list
 * means "pick one at random each time".
 * - `offTopic`: the first line for a question that matches nothing on the site
 * - `help`: what to ask instead, after it (the tools are added to the end)
 * - `greeting`: the reply to "hi", "Who are you?" or "What's your name?" (the help line and
 *   the tools are added to it)
 * - `thanks`: the reply to "thanks"
 * - `jokes`: `[ { setup, punchline } ]`. With jokes, an off-topic reply has one, and so does
 *   "Tell me a joke". Without them, a joke request is searched for like any question.
 * - `jokeIntro`: the line before a joke someone asked for, like "Here's one from my book:"
 * - `offTopicJokeIntro`: the line before a joke in an off-topic reply
 * - `jokesUrl` and `jokesLink`: a link after each joke, like "[More jokes](https://...)"
 * - `consolation`: the line before a joke after a wrong quest answer
 * - `dailyLimit`: the error for a visitor who reached the daily limit
 */
export function cannedReplies( { owner, assistantName }, toolsets = [], options = {}, random = Math.random ) {
	const also = toolExtras( owner, toolsets );
	const jokes = asList( options.jokes ).filter( j => j?.setup && j?.punchline );
	const lines = {
		offTopic: asList( options.offTopic ?? `I can only answer questions about ${ owner }'s website, writing, talks and GitHub projects, and I couldn't find anything here that matches.` ),
		help: asList( options.help ?? "Try asking about a post, a talk or one of the projects." ),
		greeting: asList( options.greeting ?? `Hi! ${ assistantName ? `I'm ${ assistantName }, an AI assistant. ` : "" }I can answer questions about ${ owner }'s website, writing, talks and GitHub projects.` ),
		thanks: asList( options.thanks ?? "You're welcome!" ),
		jokeIntro: asList( options.jokeIntro ?? "Here's one:" ),
		offTopicJokeIntro: asList( options.offTopicJokeIntro ?? "Here's a joke instead:" ),
		consolation: asList( options.consolation ?? "Here's a joke to make up for it:" )
	};
	const link = options.jokesUrl ? `\n\n[${ options.jokesLink ?? "More jokes" }](${ options.jokesUrl })` : "";
	const joke = ( intro ) => {
		const { setup, punchline } = pick( jokes, random );
		return `${ pick( intro, random ) }\n\n> ${ setup }\n>\n> **${ punchline }**${ link }`;
	};

	return {
		hasJokes: jokes.length > 0,
		dailyLimit: options.dailyLimit ?? "That's the limit for today. Try again tomorrow.",
		// Without jokes, one paragraph, like offTopicReply()
		offTopic: () => [ pick( lines.offTopic, random ), jokes.length && joke( lines.offTopicJokeIntro ), pick( lines.help, random ) + also ].filter( Boolean ).join( jokes.length ? "\n\n" : " " ),
		greeting: () => `${ pick( lines.greeting, random ) } ${ pick( lines.help, random ) }${ also }`,
		thanks: () => pick( lines.thanks, random ),
		joke: () => joke( lines.jokeIntro ),
		/** A joke after a wrong quest answer, or "" without jokes. */
		consolation: () => ( jokes.length ? joke( lines.consolation ) : "" )
	};
}
