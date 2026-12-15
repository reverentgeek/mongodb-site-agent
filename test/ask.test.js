import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { createAskHandler as createHandler } from "../src/ask.js";
import { hashIp, readBody, verifyTurnstile } from "../src/guards.js";
import { buildContext, sourcesOf } from "../src/prompt.js";
import { createApiReranker, RERANK_URL, rerankUrl, search, searchPipeline } from "../src/search.js";

const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const site = { siteName: "Example", siteUrl: "https://x.dev", owner: "Pat" };
// Conversations are saved in memory in the tests, not in MongoDB
const createAskHandler = options => createHandler( { checkpointer: new MemorySaver(), ...options } );

/** A tiny in-memory stand-in for the collections the handler uses. */
function fakeDb( { hits = [] } = {} ) {
	const data = { questions: [], rate_limits: new Map(), pipelines: [], inserts: {} };
	const collections = {
		chunks: { aggregate: pipeline => ( data.pipelines.push( pipeline ), { toArray: async () => hits } ) },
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
	// Anything else (messages, rewards) just records what's written
	const other = name => ( {
		insertOne: async doc => ( ( data.inserts[name] ??= [] ).push( doc ), { insertedId: data.inserts[name].length } ),
		updateOne: async ( { _id }, { $set } ) => Object.assign( data.inserts[name][_id - 1], $set )
	} );
	return { db: { collection: name => collections[name] ?? other( name ) }, data };
}

/** A stand-in for the Anthropic client: streams the given text in two pieces. */
function fakeAnthropic( text, { stopReason = "end_turn" } = {} ) {
	const calls = [];
	return {
		calls,
		messages: {
			stream( params ) {
				calls.push( params );
				const half = Math.ceil( text.length / 2 );
				const events = [ text.slice( 0, half ), text.slice( half ) ].filter( Boolean )
					.map( t => ( { type: "content_block_delta", delta: { type: "text_delta", text: t } } ) );
				return {
					async* [Symbol.asyncIterator]() {
						yield* events;
					},
					finalMessage: async () => ( { stop_reason: stopReason, usage: { input_tokens: 100, output_tokens: 10 } } )
				};
			}
		}
	};
}

const post = body => new Request( "http://x.dev/api/ask", { method: "POST", body: JSON.stringify( body ) } );

async function events( response ) {
	return ( await response.text() ).trim().split( "\n" ).map( l => JSON.parse( l ) );
}

const hit = ( url, score ) => ( { _id: `${ url }#0`, url, title: "A post", kind: "post", text: "Post text", score } );

describe( "guards", () => {
	it( "validates the body", () => {
		assert.deepEqual( readBody( { question: "  Hi?  ", sessionId: SESSION } ), { question: "Hi?", sessionId: SESSION, token: "", test: false } );
		assert.equal( readBody( { question: "" } ).error, "Ask a question." );
		assert.equal( readBody( { question: "Hi", test: true } ).test, true );
		assert.equal( readBody( { question: "Hi", test: "yes" } ).test, false );
		assert.match( readBody( { question: "x".repeat( 501 ) } ).error, /500 characters/ );
		assert.equal( readBody( { question: "Hi", sessionId: "not-a-uuid" } ).sessionId, null );
	} );

	it( "hashes IPs with a salt", () => {
		assert.notEqual( hashIp( "1.2.3.4", "a" ), hashIp( "1.2.3.4", "b" ) );
		assert.equal( hashIp( "1.2.3.4", "a" ).length, 32 );
	} );

	it( "checks Turnstile tokens with Cloudflare", async () => {
		const ok = async () => new Response( JSON.stringify( { success: true } ) );
		const no = async () => new Response( JSON.stringify( { success: false } ) );
		assert.equal( await verifyTurnstile( "t", { secret: "s", fetchImpl: ok } ), true );
		assert.equal( await verifyTurnstile( "t", { secret: "s", fetchImpl: no } ), false );
		assert.equal( await verifyTurnstile( "", { secret: "s", fetchImpl: ok } ), false );
	} );
} );

describe( "search and prompt", () => {
	it( "gives the assistant its name, when the site has one", async () => {
		const { systemPrompt } = await import( "../src/prompt.js" );
		assert.match( systemPrompt( { ...site, assistantName: "DoodleBot" } ), /^You are DoodleBot, an AI assistant on Pat's website\. If someone asks who you are, say so: you're not Pat\.\n\nYou answer/ );
		assert.match( systemPrompt( site ), /^You answer visitors' questions/ );
	} );

	it( "reranks vector search candidates and keeps the best", () => {
		const stages = searchPipeline( "q", { index: "i", candidates: 20, keep: 8, rerankModel: "rerank-3" } );
		assert.deepEqual( stages.map( s => Object.keys( s )[0] ), [ "$vectorSearch", "$rerank", "$addFields", "$limit", "$project" ] );
		assert.deepEqual( stages[0].$vectorSearch.query, { text: "q" } );
		assert.equal( stages[1].$rerank.numDocsToRerank, 20 );
	} );

	it( "finds candidates with hybrid search when there's a text index", () => {
		const stages = searchPipeline( "q", { index: "i", textIndex: "t", candidates: 20, keep: 8, rerankModel: "rerank-3" } );
		assert.deepEqual( stages.map( s => Object.keys( s )[0] ), [ "$rankFusion", "$limit", "$rerank", "$addFields", "$limit", "$project" ] );
		const { vector, keywords } = stages[0].$rankFusion.input.pipelines;
		assert.deepEqual( vector[0].$vectorSearch.query, { text: "q" } );
		assert.equal( keywords[0].$search.index, "t" );
		assert.deepEqual( keywords[1], { $limit: 20 } ); // $search doesn't stop on its own
		assert.equal( stages[1].$limit, 20 );
		// Without reranking, scores are $rankFusion's
		const plain = searchPipeline( "q", { index: "i", textIndex: "t", candidates: 20, keep: 8, rerankModel: null } );
		assert.deepEqual( plain.find( s => s.$addFields ).$addFields.score, { $meta: "score" } );
	} );

	it( "hybrid search with an API reranker sends the fused candidates to the reranker", async () => {
		const pipelines = [];
		const chunks = { aggregate: p => ( pipelines.push( p ), { toArray: async () => [ { _id: "a", text: "a" }, { _id: "b", text: "b" } ] } ) };
		const hits = await search( chunks, "q", { textIndex: "t", reranker: async () => [ 0.3, 0.9 ], keep: 1 } );
		assert.deepEqual( hits.map( h => h._id ), [ "b" ] );
		assert.equal( Object.keys( pipelines[0][0] )[0], "$rankFusion" );
	} );

	it( "reranks through the API: one score per text, in the original order", async () => {
		const calls = [];
		const fetchImpl = async ( url, init ) => {
			calls.push( { url, init } );
			return Response.json( { object: "list", data: [ { index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 } ], usage: { total_tokens: 9 } } );
		};
		const rerank = createApiReranker( { apiKey: "k", fetchImpl } );
		assert.deepEqual( await rerank( "q", [ "a", "b" ] ), [ 0.2, 0.9 ] );
		assert.equal( calls[0].url, RERANK_URL );
		assert.equal( calls[0].init.headers.Authorization, "Bearer k" );
		assert.deepEqual( JSON.parse( calls[0].init.body ), { query: "q", documents: [ "a", "b" ], model: "rerank-3" } );
		assert.deepEqual( await rerank( "q", [] ), [] );
		assert.equal( calls.length, 1 ); // no call for no candidates
	} );

	it( "builds the rerank URL from the endpoint Atlas lists", () => {
		assert.equal( rerankUrl(), RERANK_URL );
		assert.equal( rerankUrl( "ai.mongodb.com" ), RERANK_URL );
		assert.equal( rerankUrl( "eu.ai.mongodb.com" ), "https://eu.ai.mongodb.com/v1/rerank" );
		assert.equal( rerankUrl( "https://ai.mongodb.com/v1" ), RERANK_URL );
		assert.equal( rerankUrl( "https://ai.mongodb.com/v1/rerank" ), RERANK_URL );
	} );

	it( "throws when the rerank API fails, and needs a key", async () => {
		const rerank = createApiReranker( { apiKey: "k", fetchImpl: async () => Response.json( { detail: "bad key" }, { status: 401 } ) } );
		await assert.rejects( rerank( "q", [ "a" ] ), /401/ );
		assert.throws( () => createApiReranker( {} ), /model API key/ );
	} );

	it( "searches with an API reranker: vector candidates, then the best by rerank score", async () => {
		const pipelines = [];
		const candidates = [ "a", "b", "c" ].map( id => ( { _id: id, text: id, score: 0.8 } ) );
		const chunks = { aggregate: p => ( pipelines.push( p ), { toArray: async () => candidates } ) };
		const reranker = async ( query, texts ) => texts.map( t => ( { a: 0.1, b: 0.7, c: 0.4 } )[t] );
		const hits = await search( chunks, "q", { reranker, keep: 2 } );
		assert.deepEqual( hits.map( h => [ h._id, h.score ] ), [ [ "b", 0.7 ], [ "c", 0.4 ] ] );
		assert.deepEqual( pipelines[0].map( s => Object.keys( s )[0] ), [ "$vectorSearch", "$addFields", "$limit", "$project" ] );
		assert.equal( pipelines[0][2].$limit, 20 ); // every candidate goes to the reranker
	} );

	it( "escapes attributes in the context", () => {
		assert.match( buildContext( [ { url: "https://x.dev/?a=1&b=\"2\"", title: "<T>", text: "body" } ] ), /url="https:\/\/x\.dev\/\?a=1&amp;b=&quot;2&quot;" title="&lt;T>"/ );
	} );

	it( "lists each page once", () => {
		assert.equal( sourcesOf( [ hit( "https://x.dev/a/", 1 ), hit( "https://x.dev/a/", 0.9 ), hit( "https://x.dev/b/", 0.8 ) ] ).length, 2 );
	} );
} );

describe( "ask handler", () => {
	it( "rejects bad requests before doing any work", async () => {
		const { db } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site } );
		assert.equal( ( await ask( new Request( "http://x.dev", { method: "GET" } ) ) ).status, 405 );
		assert.equal( ( await ask( post( { question: "" } ) ) ).status, 400 );
		assert.equal( ( await ask( new Request( "http://x.dev", { method: "POST", body: "{" } ) ) ).status, 400 );
	} );

	it( "is off when disabled", async () => {
		const { db } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, enabled: false } );
		assert.equal( ( await ask( post( { question: "Hi" } ) ) ).status, 503 );
	} );

	it( "needs a Turnstile token when a secret is set", async () => {
		const { db } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, turnstileSecret: "s" } );
		assert.equal( ( await ask( post( { question: "Hi" } ) ) ).status, 403 );
	} );

	it( "stops a visitor at the daily limit", async () => {
		const { db } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, options: { dailyLimit: 2 } } );
		assert.equal( ( await ask( post( { question: "Hi" } ), { ip: "1.1.1.1" } ) ).status, 200 );
		assert.equal( ( await ask( post( { question: "Hi" } ), { ip: "1.1.1.1" } ) ).status, 200 );
		assert.equal( ( await ask( post( { question: "Hi" } ), { ip: "1.1.1.1" } ) ).status, 429 );
		assert.equal( ( await ask( post( { question: "Hi" } ), { ip: "2.2.2.2" } ) ).status, 200 );
	} );

	it( "tells the widget the daily limit is the daily limit, in its own words", async () => {
		const { db } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, options: { dailyLimit: 1 }, replies: { dailyLimit: "Nap time. Come back tomorrow?" } } );
		await ask( post( { question: "Hi" } ), { ip: "1.1.1.1" } );
		const response = await ask( post( { question: "Hi" } ), { ip: "1.1.1.1" } );
		assert.equal( response.status, 429 );
		assert.deepEqual( await response.json(), { error: "Nap time. Come back tomorrow?", code: "daily-limit" } );
	} );

	it( "answers small talk from code: no search and no LLM call", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const anthropic = fakeAnthropic( "should not be used" );
		const jokes = [ { setup: "Why wouldn't the leopard play hide-and-seek?", punchline: "Because he was always spotted." } ];
		const ask = createAskHandler( { db, anthropic, site, replies: { thanks: "Anytime!", jokes, jokeIntro: "From my book:" } } );
		const hi = await events( await ask( post( { question: "Hi!" } ) ) );
		assert.deepEqual( hi.map( e => e.type ), [ "sources", "text", "done" ] );
		assert.match( hi[1].text, /^Hi! I can answer questions about Pat's/ );
		assert.equal( hi[2].gated, false );
		assert.equal( ( await events( await ask( post( { question: "Thanks!" } ) ) ) )[1].text, "Anytime!" );
		assert.match( ( await events( await ask( post( { question: "Tell me a joke" } ) ) ) )[1].text, /^From my book:\n\n> Why wouldn't the leopard/ );
		assert.equal( anthropic.calls.length, 0 );
		assert.equal( data.pipelines.length, 0 );
		assert.deepEqual( data.questions.map( q => [ q.reason, q.gated ] ), [ [ "greeting", false ], [ "thanks", false ], [ "joke", false ] ] );
	} );

	it( "searches for a joke request when it has no jokes, and for small talk with a question in it", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const anthropic = fakeAnthropic( "An answer." );
		const ask = createAskHandler( { db, anthropic, site } );
		await events( await ask( post( { question: "Tell me a joke" } ) ) );
		await events( await ask( post( { question: "Hi, do you draw dogs?" } ) ) );
		assert.equal( anthropic.calls.length, 2 );
		assert.equal( data.pipelines.length, 2 );
	} );

	it( "marks a question from test mode in the log, and only that one", async () => {
		const { db, data } = fakeDb();
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site } );
		await events( await ask( post( { question: "hi", test: true } ) ) );
		await events( await ask( post( { question: "hi" } ) ) );
		assert.deepEqual( data.questions.map( q => q.test ), [ true, undefined ] );
	} );

	it( "declines a question its own site quotes, with no search and no LLM call", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/my-agent/", 0.9 ) ] } );
		const anthropic = fakeAnthropic( "Lima." );
		const ask = createAskHandler( { db, anthropic, site, replies: { offTopic: "Wrong website.", decline: [ /capital of peru/i ] } } );
		const out = await events( await ask( post( { question: "What's the capital of Peru?" } ) ) );
		assert.match( out[1].text, /^Wrong website\./ );
		assert.deepEqual( out[2], { type: "done", gated: true } );
		assert.equal( data.pipelines.length, 0 );
		assert.equal( anthropic.calls.length, 0 );
		assert.deepEqual( data.questions.map( q => [ q.reason, q.gated ] ), [ [ "declined", true ] ] );
	} );

	it( "has an aside only for a question that matches nothing on the site", async () => {
		const replies = { offTopic: "Wrong website.", asides: [ { match: /bacon/i, reply: "Never too much." } ] };
		const off = createAskHandler( { db: fakeDb( { hits: [ hit( "https://x.dev/a/", 0.5 ) ] } ).db, anthropic: fakeAnthropic( "" ), site, replies } );
		assert.match( ( await events( await off( post( { question: "Too much bacon?" } ) ) ) )[1].text, /^Never too much\./ );
		const anthropic = fakeAnthropic( "Pat loves bacon." );
		const on = createAskHandler( { db: fakeDb( { hits: [ hit( "https://x.dev/a/", 0.8 ) ] } ).db, anthropic, site, replies } );
		await events( await on( post( { question: "Does Pat like bacon?" } ) ) );
		assert.equal( anthropic.calls.length, 1 );
	} );

	it( "tells an off-topic visitor a joke, if it has any", async () => {
		const { db } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.3 ) ] } );
		const jokes = [ { setup: "Why wouldn't the leopard play hide-and-seek?", punchline: "Because he was always spotted." } ];
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, replies: { offTopic: "Wrong website.", jokes }, random: () => 0 } );
		const out = await events( await ask( post( { question: "Capital of Peru?" } ) ) );
		assert.equal( out[1].text, "Wrong website.\n\nHere's a joke instead:\n\n> Why wouldn't the leopard play hide-and-seek?\n>\n> **Because he was always spotted.**\n\nTry asking about a post, a talk or one of the projects." );
		assert.equal( out[2].gated, true );
	} );

	it( "answers off-topic questions without calling the LLM", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.3 ) ] } );
		const anthropic = fakeAnthropic( "should not be used" );
		const ask = createAskHandler( { db, anthropic, site } );
		const out = await events( await ask( post( { question: "Capital of Peru?" } ) ) );
		assert.equal( anthropic.calls.length, 0 );
		assert.deepEqual( out.map( e => e.type ), [ "sources", "text", "done" ] );
		assert.equal( out[2].gated, true );
		assert.equal( data.questions[0].gated, true );
	} );

	it( "streams an answer from the relevant chunks and remembers the conversation", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ), hit( "https://x.dev/b/", 0.4 ) ] } );
		const anthropic = fakeAnthropic( "It's [a post](https://x.dev/a/) about things." );
		const ask = createAskHandler( { db, anthropic, site } );

		const out = await events( await ask( post( { question: "What's post A?", sessionId: SESSION } ) ) );
		assert.equal( out.filter( e => e.type === "text" ).map( e => e.text ).join( "" ), "It's [a post](https://x.dev/a/) about things." );
		// Sources come last, and only the pages the answer links to
		assert.deepEqual( out.at( -2 ), { type: "sources", sources: [ { url: "https://x.dev/a/", title: "A post" } ] } );
		assert.deepEqual( out.at( -1 ), { type: "done", gated: false } );

		const params = anthropic.calls[0];
		assert.equal( params.model, "claude-haiku-5-5" );
		assert.match( params.messages[0].content, /https:\/\/x\.dev\/a\// );
		assert.doesNotMatch( params.messages[0].content, /https:\/\/x\.dev\/b\// ); // below the cutoff
		assert.equal( data.questions[0].usage.input_tokens, 100 );

		// A follow-up sends the earlier turns and searches with the earlier question too
		await events( await ask( post( { question: "Who wrote it?", sessionId: SESSION } ) ) );
		assert.deepEqual( anthropic.calls[1].messages.slice( 0, 2 ), [
			{ role: "user", content: "What's post A?" },
			{ role: "assistant", content: "It's [a post](https://x.dev/a/) about things." }
		] );
		assert.equal( data.pipelines[1][0].$vectorSearch.query.text, "What's post A?\nWho wrote it?" );
	} );

	it( "lists no sources when the answer links to no page", async () => {
		const { db } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "What would you like to say?" ), site } );
		const out = await events( await ask( post( { question: "Send Pat a message" } ) ) );
		assert.deepEqual( out.find( e => e.type === "sources" ).sources, [] );
	} );

	it( "passes search options through, for hybrid search", async () => {
		const { db, data } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "Hi." ), site, searchOptions: { textIndex: "chunks_text" } } );
		await events( await ask( post( { question: "What is inkleaf?" } ) ) );
		assert.equal( data.pipelines[0][0].$rankFusion.input.pipelines.keywords[0].$search.index, "chunks_text" );
	} );

	it( "answers 503 when the search fails", async () => {
		const { db } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const reranker = async () => {
			throw new Error( "Rerank API answered 429" );
		};
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "" ), site, reranker, log: { error() {} } } );
		assert.equal( ( await ask( post( { question: "What is inkleaf?" } ) ) ).status, 503 );
	} );

	it( "says something when the model declines", async () => {
		const { db } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const ask = createAskHandler( { db, anthropic: fakeAnthropic( "", { stopReason: "refusal" } ), site } );
		const out = await events( await ask( post( { question: "Something odd" } ) ) );
		assert.equal( out.find( e => e.type === "text" ).text, "Sorry, I can't help with that one." );
	} );

	it( "reports a failure in the stream", async () => {
		const { db } = fakeDb( { hits: [ hit( "https://x.dev/a/", 0.9 ) ] } );
		const anthropic = { messages: { stream() {
			throw new Error( "boom" );
		} } };
		const ask = createAskHandler( { db, anthropic, site, log: { error() {} } } );
		const out = await events( await ask( post( { question: "What's post A?" } ) ) );
		assert.equal( out.at( -1 ).type, "error" );
	} );
} );
