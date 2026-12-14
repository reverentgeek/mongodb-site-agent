import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { offTopicReply } from "../src/prompt.js";
import { cannedReplies, smallTalk } from "../src/replies.js";

const site = { siteName: "Example", siteUrl: "https://x.dev", owner: "Pat" };
const tools = [ { name: "message" }, { name: "quest" } ];
const jokes = [ { setup: "Why wouldn't the leopard play hide-and-seek?", punchline: "Because he was always spotted." } ];
const first = () => 0; // always the first of a list

describe( "small talk", () => {
	it( "knows a greeting, a thank-you and a joke request, as whole messages", () => {
		for ( const q of [ "hi", "Hello!", "hey there", "Hi Pat 👋", "Good morning", "howdy, friend" ] ) assert.equal( smallTalk( q ), "greeting", q );
		for ( const q of [ "Who are you?", "what's your name", "What is your name?", "What are you?", "Do you have a name?" ] ) assert.equal( smallTalk( q ), "greeting", q );
		for ( const q of [ "thanks", "Thank you so much!", "ok, thanks", "Thanks Pat 🙏", "cheers" ] ) assert.equal( smallTalk( q ), "thanks", q );
		for ( const q of [ "Tell me a joke", "Can you tell me another dad joke, please?", "Give me your best pun", "Know any jokes?", "Got any dad jokes?", "Another joke!", "make me laugh", "joke please", "Dad joke" ] ) assert.equal( smallTalk( q ), "joke", q );
	} );

	it( "knows what it can do, and which languages it speaks", () => {
		for ( const q of [ "What can you do?", "what can you do for me", "How can you help me?", "What can you help me with?", "help", "What’s your name?", "Hola", "Bonjour !" ] ) assert.equal( smallTalk( q ), "greeting", q );
		for ( const q of [ "Habla Espanol?", "¿Hablas español?", "Do you speak Spanish?", "Can you answer in French?", "Can you reply to me in German, please?", "Parlez-vous français ?", "Sprechen Sie Deutsch?", "Você fala português?", "Parli italiano?", "do you understand Japanese" ] ) assert.equal( smallTalk( q ), "language", q );
		for ( const q of [ "Does Pat speak Spanish?", "Do you speak at conferences?", "What can you do with inkleaf?", "What can you do about spam?", "Help me run inkleaf", "¿Quién es Pat?", "Do you know Polish?", "Translate this to French" ] ) assert.equal( smallTalk( q ), null, q );
	} );

	it( "leaves questions alone, even ones that start like small talk", () => {
		for ( const q of [ "What is your name for this project?", "Hi, do you draw dogs?", "Hello, what is inkleaf?", "Thanks, but how do I run it?", "Tell me about the dad jokes book", "Where can I buy the dad jokes book?", "What's your favorite joke?", "Who is Pat?", "yes", "B" ] ) assert.equal( smallTalk( q ), null, q );
	} );
} );

describe( "canned replies", () => {
	it( "are plain by default, and the off-topic reply hasn't changed", () => {
		const replies = cannedReplies( site, tools, {}, first );
		assert.equal( replies.offTopic(), offTopicReply( site, tools ) );
		assert.equal( replies.greeting(), "Hi! I can answer questions about Pat's website, writing, talks and GitHub projects. Try asking about a post, a talk or one of the projects. You can also ask me to send Pat a message or play the avatar quest." );
		assert.equal( replies.thanks(), "You're welcome!" );
		assert.equal( replies.hasJokes, false );
		assert.equal( replies.consolation(), "" );
		assert.equal( replies.dailyLimit, "That's the limit for today. Try again tomorrow." );
	} );

	it( "pick a line at random, and tell a joke off topic, with a link to more", () => {
		const options = { offTopic: [ "Not here.", "Wrong website." ], help: "Ask about a post.", jokes, jokesUrl: "https://x.dev/jokes/" };
		const last = () => 0.99;
		const reply = cannedReplies( site, [], options, last ).offTopic();
		assert.equal( reply, "Wrong website.\n\nHere's a joke instead:\n\n> Why wouldn't the leopard play hide-and-seek?\n>\n> **Because he was always spotted.**\n\n[More jokes](https://x.dev/jokes/)\n\nAsk about a post." );
		assert.match( cannedReplies( site, [], options, first ).offTopic(), /^Not here\./ );
		assert.match( cannedReplies( site, [], { jokes, jokeIntro: "From my book:" }, first ).joke(), /^From my book:\n\n> Why/ );
	} );

	it( "have an aside for an off-topic question, in place of the first line", () => {
		const options = { offTopic: "Not here.", help: "Ask about a post.", asides: [ { match: /\bbacon\b/gi, reply: [ "Never too much.", "More bacon." ] }, { match: /pizza/ } ] };
		const replies = cannedReplies( site, [], options, first );
		for ( let i = 0; i < 2; i++ ) assert.equal( replies.offTopic( "Too much bacon?" ), "Never too much. Ask about a post." ); // a g flag doesn't skip every other one
		assert.equal( replies.offTopic( "Best pizza?" ), "Not here. Ask about a post." );
	} );

	it( "know the questions a site always declines", () => {
		const replies = cannedReplies( site, [], { decline: [ /^what's the capital of peru/i ] } );
		assert.equal( replies.declines( "What’s the capital of Peru?" ), true );
		assert.equal( replies.declines( "What is inkleaf?" ), false );
		assert.equal( cannedReplies( site ).declines( "What's the capital of Peru?" ), false );
	} );

	it( "answer \"do you speak...\" in the language, when they can", () => {
		const replies = cannedReplies( site, [], {}, first );
		for ( const q of [ "Habla Espanol?", "Do you speak Spanish?" ] ) assert.match( replies.language( q ), /^¡Sí!/, q );
		assert.match( replies.language( "Can you answer in Portuguese?" ), /^Sim!/ );
		assert.match( replies.language( "Do you speak Japanese?" ), /^Yes!/ );
		assert.equal( cannedReplies( site, [], { language: "Yep." }, first ).language( "Habla Espanol?" ), "Yep." );
	} );

	it( "say the assistant's name in the default greeting, when it has one", () => {
		assert.match( cannedReplies( { ...site, assistantName: "DoodleBot" }, [], {}, first ).greeting(), /^Hi! I'm DoodleBot, an AI assistant\. I can answer/ );
	} );

	it( "ignore jokes without a setup and a punchline", () => {
		assert.equal( cannedReplies( site, [], { jokes: [ { setup: "Why?" }, null ] } ).hasJokes, false );
	} );
} );
