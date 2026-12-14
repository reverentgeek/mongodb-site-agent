// Replies that code writes, with no search and no LLM call: the off-topic reply, a greeting,
// a "you're welcome", "do you speak Spanish?", and jokes. A site can give them some personality: several openers to
// rotate through, its own jokes, its own wording. Without options, they're plain.

const pick = ( list, random ) => list[Math.floor( random() * list.length )];
const asList = value => ( value === undefined ? [] : Array.isArray( value ) ? value : [ value ] );
// Phones type curly apostrophes ("What’s your name?")
const plain = question => String( question ).trim().replace( /[‘’]/g, "'" );
// search(), not test(), which remembers its place in a pattern with the g flag
const matches = ( pattern, text ) => pattern instanceof RegExp && text.search( pattern ) >= 0;

// Whole messages only: "Hi, do you draw dogs?" is a question, so it's searched for
const GREETING = /^(?:hi|hello|hey|heya|hiya|howdy|yo|greetings|hola|bonjour|salut|hallo|guten tag|ol[áa]|ciao|good (?:morning|afternoon|evening|day))(?:,?\s+(?:there|all|everyone|friend|folks|[\p{L}'-]+))?[\s!.,?\p{Extended_Pictographic}️]*$/iu;
// "Who are you?", "What's your name?" and "What can you do?" get the greeting, which says what it can do
const WHO = /^(?:(?:and\s+)?who\s+(?:are|r)\s+(?:you|u)|what(?:'s|\s+is)\s+your\s+name|what\s+are\s+you|do\s+you\s+have\s+a\s+name|what\s+(?:can|could)\s+(?:you|u)\s+(?:do|help(?:\s+me)?\s+with)(?:\s+for\s+me)?|how\s+can\s+(?:you|u)\s+help(?:\s+me)?|help)[\s!.?]*$/iu;
// "Do you speak Spanish?" and "¿Hablas español?": the agent answers in the language of the
// question, but no page says so. Only "you": "Does Pat speak Spanish?" is about the owner.
const LANGUAGES = "spanish|french|german|portuguese|italian|dutch|polish|swedish|norwegian|danish|finnish|czech|greek|turkish|russian|ukrainian|arabic|hebrew|hindi|bengali|urdu|chinese|mandarin|cantonese|japanese|korean|vietnamese|thai|indonesian|espa[ñn]ol|fran[çc]ais|deutsch|portugu[êe]s|italiano";
const SPEAK = new RegExp( `^(?:hi,?\\s+|hello,?\\s+)?(?:do|can|could|will)\\s+(?:you|u)\\s+(?:speak|talk|understand|(?:answer|reply|respond|chat|talk)(?:\\s+(?:to\\s+)?me)?\\s+in)\\s+(?:${ LANGUAGES })(?:,?\\s+please)?[\\s!.?]*$`, "iu" );
// The same question asked in the language, and a reply in it. Any other language gets `language`.
const SPOKEN = [
	{ ask: /^[¿\s]*(?:t[úu]\s+|usted\s+|se\s+)?hablas?\s+(?:usted\s+)?(?:espa[ñn]ol|castellano)[\s!.?]*$/iu, name: /spanish|espa[ñn]ol/iu, reply: "¡Sí! Hazme tu pregunta en español y te respondo en español." },
	{ ask: /^(?:(?:est-ce que\s+)?(?:vous\s+parlez|tu\s+parles)|parlez[\s-]vous|parles[\s-]tu)\s+fran[çc]ais[\s!.?]*$/iu, name: /french|fran[çc]ais/iu, reply: "Oui ! Posez votre question en français et je répondrai en français." },
	{ ask: /^(?:sprechen\s+sie|sprichst\s+du)\s+deutsch[\s!.?]*$/iu, name: /german|deutsch/iu, reply: "Ja! Stell deine Frage auf Deutsch, und ich antworte auf Deutsch." },
	{ ask: /^(?:voc[êe]\s+)?falas?\s+portugu[êe]s[\s!.?]*$/iu, name: /portugu[eê]se?s?/iu, reply: "Sim! Faça sua pergunta em português e eu respondo em português." },
	{ ask: /^(?:tu\s+|lei\s+)?(?:parli|parla)\s+italiano[\s!.?]*$/iu, name: /italian/iu, reply: "Sì! Fammi la tua domanda in italiano e ti rispondo in italiano." }
];
const THANKS = /^(?:(?:ok(?:ay)?|cool|great|awesome|perfect|nice),?\s+)?(?:thanks|thank you|thx|ty|cheers|much appreciated)(?:\s+(?:so much|a lot|very much|again))?(?:,?\s+[\p{L}'-]+)?[\s!.,\p{Extended_Pictographic}️]*$/iu;
const JOKE = [
	// "Tell me a joke", "Can you tell me another dad joke, please?", "Give me your best pun"
	/^(?:please\s+)?(?:(?:can|could|will|would)\s+you\s+)?(?:tell|give|share|hit)\s+me\s+(?:a|an|another|one more|your best|a good|a funny)\s+(?:(?:good|funny|bad)\s+)?(?:dad\s+)?(?:joke|pun)(?:,?\s+please)?[\s!.?\p{Extended_Pictographic}️]*$/iu,
	// "Know any jokes?", "Got any dad jokes?", "Another joke!", "Make me laugh", "Joke please"
	/^(?:(?:do\s+you\s+)?(?:know|have|got)\s+any\s+(?:(?:good|funny)\s+)?(?:dad\s+)?(?:jokes|puns)|(?:another|one more)\s+(?:dad\s+)?(?:joke|pun)|make me (?:laugh|smile|groan)|(?:a\s+)?(?:dad\s+)?joke,?\s+please|(?:dad\s+)?jokes?)[\s!.?\p{Extended_Pictographic}️]*$/iu
];

/** "greeting", "thanks", "joke", "language" or null: what kind of small talk a whole message is. */
export function smallTalk( question ) {
	const text = plain( question );
	if ( JOKE.some( r => r.test( text ) ) ) return "joke";
	if ( GREETING.test( text ) || WHO.test( text ) ) return "greeting";
	if ( THANKS.test( text ) ) return "thanks";
	if ( SPEAK.test( text ) || SPOKEN.some( s => s.ask.test( text ) ) ) return "language";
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
 * - `asides`: `[ { match, reply } ]`, a first line for an off-topic question that matches the
 *   `match` pattern, in place of an `offTopic` one. Only for a question that matches nothing
 *   on the site, so /bacon/i doesn't get in the way of a post about bacon.
 * - `decline`: patterns for questions that always get the off-topic reply, with no search and
 *   no LLM call. For examples your own pages mention: a post that says "ask it the capital of
 *   Peru" makes that question match the post.
 * - `greeting`: the reply to "hi", "Who are you?" or "What can you do?" (the help line and
 *   the tools are added to it)
 * - `language`: the reply to "Do you speak Japanese?". Spanish, French, German, Portuguese and
 *   Italian have their own, in the language, unless you set this.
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
		language: asList( options.language ?? "Yes! Ask your question in that language, and I'll answer in it." ),
		thanks: asList( options.thanks ?? "You're welcome!" ),
		jokeIntro: asList( options.jokeIntro ?? "Here's one:" ),
		offTopicJokeIntro: asList( options.offTopicJokeIntro ?? "Here's a joke instead:" ),
		consolation: asList( options.consolation ?? "Here's a joke to make up for it:" )
	};
	const asides = asList( options.asides ).filter( a => a?.match && a?.reply );
	const decline = asList( options.decline );
	const opener = ( question ) => {
		const aside = asides.find( a => matches( a.match, plain( question ) ) );
		return pick( aside ? asList( aside.reply ) : lines.offTopic, random );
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
		offTopic: ( question = "" ) => [ opener( question ), jokes.length && joke( lines.offTopicJokeIntro ), pick( lines.help, random ) + also ].filter( Boolean ).join( jokes.length ? "\n\n" : " " ),
		greeting: () => `${ pick( lines.greeting, random ) } ${ pick( lines.help, random ) }${ also }`,
		thanks: () => pick( lines.thanks, random ),
		language: ( question = "" ) => {
			const own = options.language === undefined && SPOKEN.find( s => s.ask.test( plain( question ) ) || s.name.test( plain( question ) ) );
			return own ? own.reply : pick( lines.language, random );
		},
		/** True for a question the site always declines. */
		declines: question => decline.some( d => matches( d, plain( question ) ) ),
		joke: () => joke( lines.jokeIntro ),
		/** A joke after a wrong quest answer, or "" without jokes. */
		consolation: () => ( jokes.length ? joke( lines.consolation ) : "" )
	};
}
