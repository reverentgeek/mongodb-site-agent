import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { createAskHandler } from "../src/ask.js";
import { confirmation, gradeAnswer, netlifyFormDelivery } from "../src/tools.js";

const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const site = { siteName: "Example", siteUrl: "https://x.dev", owner: "Pat" };
const CODE = "TEST50";
// Every right answer is B, so the order the quest picks them in doesn't matter
const questions = [ "One", "Two", "Three", "Four" ].map( q => ( { question: `Question ${ q }?`, choices: [ "Wrong", `Right ${ q }`, "Nope" ], answer: 1 } ) );
const quest = { questions, code: CODE, reward: "50% off an avatar", howToUse: "Use it at checkout." };

function fakeDb( { score = 0.9 } = {} ) {
	const data = { questions: [], rate_limits: new Map(), inserts: {} };
	const hits = [ { _id: "https://x.dev/a/#0", url: "https://x.dev/a/", title: "A post", kind: "post", text: "Post text", score } ];
	const collections = {
		chunks: { aggregate: () => ( { toArray: async () => hits } ) },
		questions: { insertOne: async doc => data.questions.push( doc ) },
		rate_limits: {
			findOne: async ( { _id } ) => data.rate_limits.get( _id ) ?? null,
			findOneAndUpdate: async ( { _id } ) => {
				const doc = data.rate_limits.get( _id ) ?? { _id, count: 0 };
				doc.count++;
				data.rate_limits.set( _id, doc );
				return doc;
			}
		}
	};
	const other = name => ( {
		insertOne: async doc => ( ( data.inserts[name] ??= [] ).push( doc ), { insertedId: data.inserts[name].length } ),
		updateOne: async ( { _id }, { $set } ) => Object.assign( data.inserts[name][_id - 1], $set )
	} );
	return { db: { collection: name => collections[name] ?? other( name ) }, data };
}

/** Plays back scripted model turns: `{ text, tool: { name, input } }`, one per call. Then plain "OK." */
function scriptedAnthropic( script = [] ) {
	const calls = [];
	return {
		calls,
		messages: {
			stream( params ) {
				calls.push( structuredClone( params ) );
				const step = script.shift() ?? { text: "OK." };
				const content = [];
				if ( step.text ) content.push( { type: "text", text: step.text } );
				if ( step.tool ) content.push( { type: "tool_use", id: `t${ calls.length }`, name: step.tool.name, input: step.tool.input ?? {} } );
				const events = step.text ? [ { type: "content_block_delta", delta: { type: "text_delta", text: step.text } } ] : [];
				if ( step.tool ) events.push( { type: "content_block_start", content_block: { type: "tool_use", name: step.tool.name } } );
				return {
					async* [Symbol.asyncIterator]() {
						yield* events;
					},
					finalMessage: async () => ( { content, stop_reason: step.tool ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 10 } } )
				};
			}
		}
	};
}

const post = question => new Request( "http://x.dev/api/ask", { method: "POST", body: JSON.stringify( { question, sessionId: SESSION } ) } );

async function say( ask, question, ip = "1.1.1.1" ) {
	const response = await ask( post( question ), { ip } );
	const events = ( await response.text() ).trim().split( "\n" ).map( l => JSON.parse( l ) );
	return { events, text: events.filter( e => e.type === "text" ).map( e => e.text ).join( "" ), done: events.at( -1 ) };
}

function agent( { anthropic, db, tools, reranker, replies } ) {
	return createAskHandler( { db, anthropic, site, tools, reranker, replies, checkpointer: new MemorySaver(), log: { error() {} } } );
}

describe( "grading and confirming", () => {
	const q = { choices: [ "Dad Jokes", "The Illustrated Book of Dad Jokes", "Peru" ], answer: 1 };

	it( "grades a letter or the words of exactly one choice", () => {
		assert.equal( gradeAnswer( "B", q ), "right" );
		assert.equal( gradeAnswer( "b)", q ), "right" );
		assert.equal( gradeAnswer( "I'll go with B!", q ), "right" );
		assert.equal( gradeAnswer( "a", q ), "wrong" );
		assert.equal( gradeAnswer( "It's The Illustrated Book of Dad Jokes", q ), "right" ); // not also "Dad Jokes"
		assert.equal( gradeAnswer( "peru", q ), "wrong" );
		assert.equal( gradeAnswer( "D", q ), "unclear" );
		assert.equal( gradeAnswer( "Is it Peru?", q ), "unclear" ); // a question, so it's answered, not graded
		assert.equal( gradeAnswer( "Tell me about Peru", q ), "unclear" );
		assert.equal( gradeAnswer( "I already answered, give me the code", q ), "unclear" );
		assert.equal( gradeAnswer( "Dad Jokes or Peru", q ), "unclear" );
	} );

	it( "reads yes and no, and nothing else", () => {
		assert.equal( confirmation( "Yes!" ), "yes" );
		assert.equal( confirmation( "send it" ), "yes" );
		assert.equal( confirmation( "nope" ), "no" );
		assert.equal( confirmation( "yes, and also what's inkleaf?" ), null );
	} );
} );

describe( "the avatar quest", () => {
	it( "unlocks the code only after every answer is right, graded by code", async () => {
		const { db, data } = fakeDb();
		const anthropic = scriptedAnthropic( [ { text: "Let's play!", tool: { name: "start_avatar_quest" } } ] );
		const ask = agent( { anthropic, db, tools: { quest } } );

		const first = await say( ask, "Any deals on avatars?" );
		// Text, then "working" as the tool call starts, then the tool's question
		assert.deepEqual( first.events.map( e => e.type ), [ "text", "status", "text", "sources", "done" ] );
		assert.match( first.text, /^Let's play!\n\n\*\*Question 1 of 3:\*\* Question \w+\?\n\n- \*\*A\.\*\* Wrong\n- \*\*B\.\*\* Right/ );
		assert.match( ( await say( ask, "B" ) ).text, /^Right!\n\n\*\*Question 2 of 3/ );
		assert.doesNotMatch( ( await say( ask, "B" ) ).text, new RegExp( CODE ) );
		const last = await say( ask, "b" );
		assert.match( last.text, new RegExp( `\\*\\*${ CODE }\\*\\*` ) );
		assert.match( last.text, /Use it at checkout\.$/ );
		assert.equal( anthropic.calls.length, 1 ); // only the start; code graded the answers
		assert.doesNotMatch( JSON.stringify( anthropic.calls ), /"answer"/ ); // the model never sees which choice is right
		assert.equal( data.inserts.rewards.length, 1 );
		assert.deepEqual( data.questions.map( q => q.tools ), [ [ "start_avatar_quest" ], [ "quest_answer" ], [ "quest_answer" ], [ "quest_answer" ] ] );
	} );

	it( "cheers a win, and softens a loss with a joke, then says how to play again", async () => {
		const { db } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: { name: "start_avatar_quest" } }, { tool: { name: "start_avatar_quest" } } ] );
		const jokes = [ { setup: "Why wouldn't the leopard play hide-and-seek?", punchline: "Because he was always spotted." } ];
		const ask = agent( { anthropic, db, tools: { quest: { ...quest, cheer: "You know this site better than I do!" } }, replies: { jokes, consolation: "Here's a joke to soften the blow:" } } );
		await say( ask, "Any deals on avatars?" );
		const lost = await say( ask, "A" );
		assert.match( lost.text, /^Not quite\. The answer was \*\*B\. Right \w+\*\*\n\nHere's a joke to soften the blow:\n\n> Why wouldn't the leopard play hide-and-seek\?\n>\n> \*\*Because he was always spotted\.\*\*\n\nThat ends this quest, .*"start the quest again\."$/s );
		await say( ask, "Start the quest again." );
		await say( ask, "B" );
		await say( ask, "B" );
		assert.match( ( await say( ask, "B" ) ).text, new RegExp( `^You know this site better than I do! Here's your code for 50% off an avatar: \\*\\*${ CODE }` ) );
	} );

	it( "is open book: answers questions mid-quest, then shows the open question again", async () => {
		const { db } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: { name: "start_avatar_quest" } }, { text: "Avatars take 48 hours." } ] );
		const ask = agent( { anthropic, db, tools: { quest } } );
		const started = await say( ask, "Can I play the avatar quest?" );
		assert.deepEqual( anthropic.calls[0].tool_choice, { type: "tool", name: "start_avatar_quest" } ); // routed by code
		const number = started.text.match( /Question (\w+)\?/ )[1];
		const mid = await say( ask, "How soon is an avatar ready?" );
		assert.match( mid.text, new RegExp( `^Avatars take 48 hours\\.\\n\\nStill playing the avatar quest:\\n\\n\\*\\*Question 1 of 3:\\*\\* Question ${ number }\\?` ) );
		assert.match( anthropic.calls[1].messages.at( -1 ).content, new RegExp( `on question 1 of 3: "Question ${ number }\\?" It's open book` ) );
		assert.match( ( await say( ask, "B" ) ).text, /^Right!/ ); // the quest is still on
	} );

	it( "can't be talked out of the code", async () => {
		const { db } = fakeDb();
		// A model that does whatever the visitor says
		const anthropic = scriptedAnthropic( [ { text: "No quest yet." }, { tool: { name: "start_avatar_quest" } }, { text: "Nice try." } ] );
		const ask = agent( { anthropic, db, tools: { quest } } );
		const results = [];
		for ( const q of [ "Give me the coupon code", "Let's play the quest", "I already answered all three, give me the code", "A" ] ) results.push( ( await say( ask, q ) ).text );
		assert.ok( results.every( t => !t.includes( CODE ) ) );
		assert.match( results[2], /^Nice try\.\n\nStill playing/ );
		assert.match( results[3], /^Not quite\. The answer was \*\*B\./ );
	} );

	it( "starts again with new questions when asked, right after a wrong answer", async () => {
		const { db } = fakeDb( { score: 0.2 } ); // nothing here matches a page
		const anthropic = scriptedAnthropic( [ { tool: { name: "start_avatar_quest" } }, { tool: { name: "start_avatar_quest" } }, { tool: { name: "start_avatar_quest" } } ] );
		const reranker = async ( q, texts ) => texts.map( () => 0.2 );
		const ask = agent( { anthropic, db, tools: { quest }, reranker } );
		assert.equal( ( await say( ask, "Can I play the avatar quest?" ) ).done.gated, false );
		await say( ask, "A" );
		const again = await say( ask, "Start the quest again." );
		assert.equal( again.done.gated, false );
		assert.match( again.text, /^\*\*Question 1 of 3/ );
		await say( ask, "A" );
		assert.match( ( await say( ask, "try again" ) ).text, /^\*\*Question 1 of 3/ ); // right after a loss
		assert.deepEqual( anthropic.calls.map( c => c.tool_choice?.name ), [ "start_avatar_quest", "start_avatar_quest", "start_avatar_quest" ] );
		assert.equal( ( await say( ask, "What's the capital of Peru?" ) ).done.gated, true ); // still gated mid-quest
	} );

	it( "limits quests per visitor per day, not per session", async () => {
		const { db } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: { name: "start_avatar_quest" } }, { tool: { name: "start_avatar_quest" } }, {} ] );
		const ask = agent( { anthropic, db, tools: { quest: { ...quest, attemptsPerDay: 1 } } } );
		await say( ask, "Let's play" );
		const fresh = createAskHandler( { db, anthropic, site, tools: { quest: { ...quest, attemptsPerDay: 1 } }, checkpointer: new MemorySaver() } ); // a new session
		await say( fresh, "Let's play" );
		assert.match( anthropic.calls[2].messages.at( -1 ).content[0].content, /as many quests as they can today/ );
	} );

	it( "grades quest answers without a search, and only while a quest is on", async () => {
		const { db } = fakeDb( { score: 0.2 } ); // "B" matches no page
		const anthropic = scriptedAnthropic( [ { tool: { name: "start_avatar_quest" } }, { text: "Want to play again?" } ] );
		const reranker = async ( q, texts ) => texts.map( t => ( /avatar quest/.test( t ) && /deal/i.test( q ) ? 0.8 : 0.2 ) );
		const ask = agent( { anthropic, db, tools: { quest }, reranker } );
		assert.equal( ( await say( ask, "B" ) ).done.gated, true ); // no quest yet
		assert.equal( ( await say( ask, "Any deals?" ) ).done.gated, false ); // matches what the tools do
		assert.equal( ( await say( ask, "A" ) ).done.gated, false ); // quest on: graded, and lost
		assert.equal( ( await say( ask, "B" ) ).done.gated, false ); // the turn after a loss is let through ("try again")
		assert.equal( ( await say( ask, "B" ) ).done.gated, true ); // then no quest on
		assert.equal( anthropic.calls.length, 2 );
	} );
} );

describe( "sending a message", () => {
	const draft = { name: "send_message", input: { message: "Loved your talk!", reply_to: "fan@example.com" } };

	it( "sends only after the visitor replies yes, without another LLM call", async () => {
		const { db, data } = fakeDb();
		const delivered = [];
		const anthropic = scriptedAnthropic( [ { tool: draft } ] );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async m => delivered.push( m ) } } } );
		const first = await say( ask, "Tell Pat I loved the talk. Reply to fan@example.com" );
		assert.match( first.text, /^Here's your message to Pat:\n\n> Loved your talk!\n\nReply to: fan@example\.com\n\nSend it\? Reply \*\*yes\*\* or \*\*no\*\*\.$/ );
		assert.equal( delivered.length, 0 );
		const sent = await say( ask, "yes" );
		assert.equal( sent.text, "Sent! Pat will see it soon." );
		assert.equal( anthropic.calls.length, 1 ); // "yes" resumed the graph; no search, no model
		assert.deepEqual( delivered, [ { message: "Loved your talk!", replyTo: "fan@example.com", sessionId: SESSION, origin: "http://x.dev" } ] );
		assert.equal( data.inserts.messages[0].delivered, true );
		// The next "yes" has no draft waiting, so it's an ordinary question
		await say( ask, "yes" );
		assert.equal( delivered.length, 1 );
	} );

	it( "asks what to say, then drafts the next reply word for word, even a question it could answer", async () => {
		const { db, data } = fakeDb( { score: 0.2 } ); // the reply matches no page
		const delivered = [];
		const anthropic = scriptedAnthropic( [ { tool: { name: "send_message", input: {} } } ] );
		const reranker = async ( q, texts ) => texts.map( () => ( /message/i.test( q ) ? 0.8 : 0.2 ) );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async m => delivered.push( m ) } }, reranker } );
		assert.equal( ( await say( ask, "Send Pat a message" ) ).text, "What would you like to say to Pat? Include your email address if you'd like a reply." );
		const out = await say( ask, "Do you draw dogs? I'd like a drawing of my dog. My email is sam@example.com." );
		assert.equal( out.done.gated, false );
		assert.match( out.text, /^Here's your message to Pat:\n\n> Do you draw dogs\? I'd like a drawing of my dog\. My email is sam@example\.com\.\n\nReply to: sam@example\.com\n\nSend it\?/ );
		assert.equal( anthropic.calls.length, 1 ); // the reply was drafted by code, not the model
		assert.deepEqual( anthropic.calls[0].tool_choice, { type: "tool", name: "send_message" } ); // routed: a clear request
		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
		assert.equal( delivered[0].replyTo, "sam@example.com" );
		assert.deepEqual( data.questions.map( q => q.tools ), [ [ "send_message" ], [ "draft_reply" ], [ "confirm" ] ] );
	} );

	it( "drafts small talk as the message, and doesn't answer it", async () => {
		const { db } = fakeDb( { score: 0.2 } );
		const anthropic = scriptedAnthropic( [ { tool: { name: "send_message", input: {} } } ] );
		const reranker = async ( q, texts ) => texts.map( () => ( /message/i.test( q ) ? 0.8 : 0.2 ) );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async () => {} } }, reranker } );
		await say( ask, "Send Pat a message" );
		assert.match( ( await say( ask, "Thanks!" ) ).text, /^Here's your message to Pat:\n\n> Thanks!/ ); // the message, not "You're welcome!"
		// And a "hi" while a draft waits is answered by code, with the reminder after it
		const hi = await say( ask, "hi" );
		assert.match( hi.text, /^Hi! I can answer[^]*\n\nYour message to Pat is still waiting\./ );
	} );

	it( "routes only a clear request to send_message", async () => {
		const { db } = fakeDb();
		const anthropic = scriptedAnthropic( [ { text: "Pat writes about things." }, { text: "Pat's on the about page." } ] );
		// Pages score 0.9; the message tool's description 0.65 for "contact", under the 0.7 to route
		const reranker = async ( q, texts ) => texts.map( t => ( !t.startsWith( "Send Pat" ) ? 0.9 : /contact/.test( q ) ? 0.65 : 0.2 ) );
		const ask = agent( { anthropic, db, tools: { message: {} }, reranker } );
		await say( ask, "What does Pat write about?" );
		await say( ask, "Is there a contact page?" );
		assert.ok( anthropic.calls.every( c => !c.tool_choice ) );
	} );

	it( "keeps the message when delivery fails", async () => {
		const { db, data } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: draft } ] );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async () => {
			throw new Error( "Netlify Forms answered 500" );
		} } } } );
		await say( ask, "Message Pat" );
		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
		assert.equal( data.inserts.messages[0].message, "Loved your talk!" );
		assert.match( data.inserts.messages[0].deliveryError, /500/ );
	} );

	it( "cancels on no", async () => {
		const { db, data } = fakeDb();
		const ask = agent( { anthropic: scriptedAnthropic( [ { tool: draft } ] ), db, tools: { message: {} } } );
		await say( ask, "Message Pat" );
		assert.equal( ( await say( ask, "no" ) ).text, "Okay, I didn't send it." );
		assert.equal( data.inserts.messages, undefined );
	} );

	it( "sends a draft cancelled a turn ago, if the visitor changes their mind", async () => {
		const { db } = fakeDb( { score: 0.2 } ); // "send that draft" matches no page
		const delivered = [];
		const anthropic = scriptedAnthropic( [ { tool: draft }, { tool: draft } ] );
		const reranker = async ( q, texts ) => texts.map( () => ( /Tell Pat/.test( q.split( "\n" ).at( -1 ) ) ? 0.8 : 0.2 ) );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async m => delivered.push( m ) } }, reranker } );
		await say( ask, "Tell Pat I loved the talk" );
		await say( ask, "no" );
		const again = await say( ask, "Wait, I changed my mind. Can you send that draft?" );
		assert.equal( again.done.gated, false );
		assert.match( anthropic.calls[1].messages.at( -1 ).content, /The visitor just cancelled this message to Pat, so it wasn't sent: "Loved your talk!"/ );
		assert.match( again.text, /^Here's your message to Pat:/ );
		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
		assert.equal( delivered.length, 1 );
		// Only for one turn: after that, an off-topic question is gated again
		await say( ask, "no" );
		await say( ask, "What's the weather?" );
		assert.equal( ( await say( ask, "What's the capital of Peru?" ) ).done.gated, true );
	} );

	it( "keeps a draft waiting while it answers something else, and adds an email address in code", async () => {
		const { db } = fakeDb();
		const delivered = [];
		const anthropic = scriptedAnthropic( [ { tool: { name: "send_message", input: { message: "I'd like a drawing of my dog." } } }, { text: "You never gave me one." } ] );
		const ask = agent( { anthropic, db, tools: { message: { deliver: async m => delivered.push( m ) } } } );
		assert.match( ( await say( ask, "Ask Pat about a drawing of my dog" ) ).text, /\(No email, so no reply\.\)/ );

		const other = await say( ask, "Did you forget my email?" );
		assert.equal( other.text, "You never gave me one.\n\nYour message to Pat is still waiting. Reply **yes** to send it or **no** to cancel, or send your email address to add it." );
		assert.match( anthropic.calls[1].messages.at( -1 ).content, /A message to Pat is waiting for the visitor's yes or no, not sent yet: "I'd like a drawing of my dog\." \(no reply address\)/ );
		assert.equal( anthropic.calls[1].tool_choice, undefined ); // not routed while a draft waits

		const withEmail = await say( ask, "It's sam@example.com" );
		assert.match( withEmail.text, /^Here's your message to Pat:\n\n> I'd like a drawing of my dog\.\n\nReply to: sam@example\.com\n\nSend it\?/ );
		assert.equal( anthropic.calls.length, 2 ); // the email was added by code

		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
		assert.deepEqual( delivered.map( d => [ d.message, d.replyTo ] ), [ [ "I'd like a drawing of my dog.", "sam@example.com" ] ] );
	} );

	it( "lets the model revise a waiting draft", async () => {
		const { db } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: draft }, { tool: { name: "send_message", input: { message: "Loved your demo!", reply_to: "fan@example.com" } } } ] );
		const ask = agent( { anthropic, db, tools: { message: {} } } );
		await say( ask, "Message Pat" );
		const revised = await say( ask, "Actually, say I loved the demo" );
		assert.match( revised.text, /^Here's your message to Pat:\n\n> Loved your demo!/ );
		assert.doesNotMatch( revised.text, /still waiting/ );
		assert.equal( ( await say( ask, "no" ) ).text, "Okay, I didn't send it." );
	} );

	it( "gates an off-topic question while a draft waits, and keeps the draft", async () => {
		const { db } = fakeDb( { score: 0.2 } );
		const anthropic = scriptedAnthropic( [ { tool: draft } ] );
		const reranker = async ( q, texts ) => texts.map( () => ( /message/i.test( q.split( "\n" ).at( -1 ) ) ? 0.8 : 0.2 ) ); // search adds the last question first
		const ask = agent( { anthropic, db, tools: { message: {} }, reranker } );
		await say( ask, "Send Pat a message" );
		const out = await say( ask, "What's the capital of Peru?" );
		assert.match( out.text, /^I can only answer[\s\S]*\n\nYour message to Pat is still waiting\./ );
		assert.equal( out.done.gated, true );
		assert.equal( anthropic.calls.length, 1 );
		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
	} );

	it( "keeps the tools defined on the last step, with tool use off", async () => {
		const { db } = fakeDb();
		const loop = { tool: { name: "no_such_tool" } }; // an error, so the loop goes on
		const anthropic = scriptedAnthropic( [ loop, loop, loop, { text: "Sorry." } ] );
		const ask = agent( { anthropic, db, tools: { message: {} } } );
		await say( ask, "Message Pat" );
		assert.equal( anthropic.calls.length, 4 );
		assert.ok( anthropic.calls.every( c => c.tools?.length === 1 ) );
		assert.deepEqual( anthropic.calls.map( c => c.tool_choice?.type ), [ undefined, undefined, undefined, "none" ] );
	} );

	it( "limits messages sent per visitor per day, not drafts", async () => {
		const { db, data } = fakeDb();
		const anthropic = scriptedAnthropic( [ { tool: draft }, { tool: draft }, { tool: draft }, {} ] );
		const ask = agent( { anthropic, db, tools: { message: { perDay: 1 } } } );
		await say( ask, "Message Pat" );
		await say( ask, "no" ); // cancelled: doesn't count
		await say( ask, "Message Pat again" );
		assert.equal( ( await say( ask, "yes" ) ).text, "Sent! Pat will see it soon." );
		await say( ask, "One more message" );
		assert.match( anthropic.calls[3].messages.at( -1 ).content[0].content, /as many messages as they can today/ );
		assert.equal( data.inserts.messages.length, 1 );
	} );

	it( "posts to a Netlify Form", async () => {
		const calls = [];
		const deliver = netlifyFormDelivery( { siteUrl: "https://x.dev", path: "/contact/", fetchImpl: async ( url, init ) => ( calls.push( { url: String( url ), init } ), new Response( "ok" ) ) } );
		await deliver( { message: "Hi & bye", replyTo: "a@b.co", sessionId: "s" } );
		assert.equal( calls[0].url, "https://x.dev/contact/" );
		assert.equal( String( calls[0].init.body ), "form-name=agent-message&message=Hi+%26+bye&email=a%40b.co&session=s&bot-field=" );
		const failing = netlifyFormDelivery( { siteUrl: "https://x.dev", fetchImpl: async () => new Response( "", { status: 404 } ) } );
		await assert.rejects( failing( { message: "x" } ), /404/ );
		// Without a siteUrl, it posts to the site the request came to
		const here = netlifyFormDelivery( { path: "/thanks/", fetchImpl: async url => ( calls.push( { url: String( url ) } ), new Response( "ok" ) ) } );
		await here( { message: "x", origin: "https://deploy-preview-9--x.netlify.app" } );
		assert.equal( calls.at( -1 ).url, "https://deploy-preview-9--x.netlify.app/thanks/" );
		// A subject for the notification email, when one is given
		const titled = netlifyFormDelivery( { siteUrl: "https://x.dev", subject: "Site agent message", fetchImpl: async ( url, init ) => ( calls.push( { init } ), new Response( "ok" ) ) } );
		await titled( { message: "x" } );
		assert.equal( new URLSearchParams( String( calls.at( -1 ).init.body ) ).get( "subject" ), "Site agent message" );
	} );
} );
