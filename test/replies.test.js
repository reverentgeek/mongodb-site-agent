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

	it( "say the assistant's name in the default greeting, when it has one", () => {
		assert.match( cannedReplies( { ...site, assistantName: "DoodleBot" }, [], {}, first ).greeting(), /^Hi! I'm DoodleBot, an AI assistant\. I can answer/ );
	} );

	it( "ignore jokes without a setup and a punchline", () => {
		assert.equal( cannedReplies( site, [], { jokes: [ { setup: "Why?" }, null ] } ).hasJokes, false );
	} );
} );
