// The ask handler: a web-standard (Request) => Response function, so it runs in a Netlify
// Function as is, and in anything else that speaks fetch's Request and Response.
//
// Errors found before any work (bad input, rate limits) are JSON with a 4xx or 5xx
// status. Everything else is a stream of newline-delimited JSON events:
//
//   { "type": "text", "text": "..." }          (many; append them in order)
//   { "type": "sources", "sources": [ { "url", "title" } ] }   (the pages the answer links to)
//   { "type": "done", "gated": false }
//   { "type": "error", "message": "..." }      (instead of "done")

import { randomUUID } from "node:crypto";
import { Command } from "@langchain/langgraph";
import { MongoDBSaver } from "@langchain/langgraph-checkpoint-mongodb";
import { createAgentGraph, waitingForReply } from "./agent.js";
import { hashIp, overDailyLimit, readBody, verifyTurnstile } from "./guards.js";
import { offTopicReply, sourcesOf, systemPrompt } from "./prompt.js";
import { search } from "./search.js";
import { confirmation, messageTools, questTools } from "./tools.js";

export const ASK_DEFAULTS = {
	model: "claude-haiku-5-5",
	effort: "low", // quick answers; Haiku 5.5 defaults to medium
	maxTokens: 2000, // thinking counts toward this too
	minScore: 0.55, // rerank score; see scripts/tune.js
	dailyLimit: 50, // questions per visitor (hashed IP) per UTC day
	historyTurns: 6, // earlier messages (3 questions and answers) sent with a follow-up
	maxToolSteps: 3, // tool calls in a row before the model has to answer
	logDays: 90 // how long questions, messages and rewards are kept
};

const DAY_MS = 24 * 60 * 60 * 1000;
const json = ( status, body ) => new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
const line = event => `${ JSON.stringify( event ) }\n`;

/**
 * Creates the handler.
 * - `db`: a MongoDB Db with the `chunks` collection (others are created as needed)
 * - `anthropic`: an Anthropic client
 * - `site`: `{ siteName, siteUrl, owner }` for the prompt
 * - `turnstileSecret`: when set, every request needs a valid Turnstile token
 * - `ipSalt`: salt for the IP hashes
 * - `enabled`: false turns the assistant off (the kill switch)
 * - `reranker`: from createApiReranker(), to rerank through the Atlas Rerank API instead of
 *   the $rerank stage (which needs MongoDB 9.0 or later, so not a free cluster)
 * - `searchOptions`: overrides for SEARCH_DEFAULTS, like `{ textIndex: "chunks_text" }`
 *   for hybrid search
 * - `tools`: opt-in tools. `quest` takes questTools()'s options (questions, code, reward,
 *   howToUse); `message` takes messageTools()'s (deliver, perDay). See tools.js.
 * - `checkpointer`: where conversations are saved; by default a MongoDBSaver in `db` whose
 *   documents expire a day after a conversation's last message
 */
export function createAskHandler( { db, anthropic, site, turnstileSecret = "", ipSalt = "", enabled = true, reranker, searchOptions = {}, tools = {}, checkpointer, options = {}, log = console } ) {
	const settings = { ...ASK_DEFAULTS, ...options };
	const searchSettings = { ...searchOptions, reranker };
	const chunks = db.collection( "chunks" );
	const questions = db.collection( "questions" );
	const rateLimits = db.collection( "rate_limits" );
	const toolsets = [
		tools.quest && questTools( tools.quest ),
		tools.message && messageTools( { owner: site.owner, ...tools.message } )
	].filter( Boolean );
	const graph = createAgentGraph( {
		anthropic,
		system: systemPrompt( site, toolsets ),
		settings,
		toolsets,
		checkpointer: checkpointer ?? new MongoDBSaver( { client: db.client, dbName: db.databaseName, ttl: DAY_MS / 1000 } )
	} );
	// What each tool does, for questions that match no page ("Do you have a coupon code?")
	const toolBlurbs = toolsets.map( t => t.blurb );

	return async function ask( request, { ip } = {} ) {
		if ( !enabled ) return json( 503, { error: "The assistant is offline right now." } );
		if ( request.method !== "POST" ) return json( 405, { error: "Use POST." } );

		let body;
		try {
			body = await request.json();
		} catch {
			return json( 400, { error: "Send JSON with a question." } );
		}
		const { question, sessionId, token, error } = readBody( body );
		if ( error ) return json( 400, { error } );

		if ( turnstileSecret && !( await verifyTurnstile( token, { secret: turnstileSecret, ip } ) ) ) {
			return json( 403, { error: "Verification failed. Reload the page and try again." } );
		}
		const ipHash = hashIp( ip, ipSalt );
		if ( await overDailyLimit( rateLimits, ipHash, { limit: settings.dailyLimit } ) ) {
			return json( 429, { error: "That's the limit for today. Try again tomorrow." } );
		}

		const started = Date.now();
		// Each session is a LangGraph thread; without a session id, nothing is remembered
		const thread = { configurable: { thread_id: sessionId ?? randomUUID() } };
		let saved, hits;
		try {
			saved = await graph.getState( thread );
		} catch ( err ) {
			log.error( `loading the conversation failed: ${ err?.message ?? err }` );
			return json( 503, { error: "The assistant can't load the conversation right now. Try again in a moment." } );
		}
		const state = saved.values ?? {};
		const paused = waitingForReply( saved );
		// A "yes" or "no" to a waiting draft needs no search: it only resumes the graph
		const answerToo = !paused || confirmation( question ) === null;

		let relevant = [];
		let topScore = 0;
		let reason = null; // why the model is called: "content", "quest" or "tools"
		if ( answerToo ) {
			// A follow-up ("how do I run it?") means little alone, so search with the last question too
			const lastQuestion = state.turns?.findLast( t => t.role === "user" )?.content;
			const query = lastQuestion ? `${ lastQuestion }\n${ question }` : question;
			try {
				hits = await search( chunks, query, searchSettings );
			} catch ( err ) {
				log.error( `search failed: ${ err?.message ?? err }` ); // a string: some log viewers drop Error objects
				return json( 503, { error: "The assistant can't search the site right now. Try again in a moment." } );
			}
			relevant = hits.filter( h => h.score >= settings.minScore );
			topScore = hits[0]?.score ?? 0;
			if ( relevant.length ) reason = "content";
			else if ( state.quest?.status === "active" && tools.quest ) reason = "quest"; // "B" matches no page
			else if ( toolBlurbs.length && reranker ) {
				// The same cutoff, scored against what the tools do, so an off-topic question still costs no LLM call
				// With the last question too, so "Just testing, thanks!" after "Send David a message" counts
				const scores = await reranker( query, toolBlurbs ).catch( () => [] );
				if ( Math.max( 0, ...scores ) >= settings.minScore ) reason = "tools";
			}
		}

		const turn = { tools: [], usage: null, stopReason: null };
		const record = async ( fields ) => {
			const now = new Date();
			await questions.insertOne( {
				question,
				sessionId,
				ipHash,
				topScore,
				model: settings.model,
				ms: Date.now() - started,
				createdAt: now,
				expiresAt: new Date( now.getTime() + settings.logDays * DAY_MS ),
				...fields
			} );
		};

		if ( !paused && !reason ) {
			await record( { gated: true } );
			const reply = offTopicReply( site, toolsets );
			return new Response( [ line( { type: "sources", sources: [] } ), line( { type: "text", text: reply } ), line( { type: "done", gated: true } ) ].join( "" ), {
				headers: { "Content-Type": "application/x-ndjson; charset=utf-8" }
			} );
		}

		const ctx = {
			db,
			rateLimits,
			log,
			ipHash,
			sessionId,
			origin: new URL( request.url ).origin,
			hits: relevant,
			continued: paused, // the confirm node already said something this turn
			turn,
			expiresAt: new Date( Date.now() + settings.logDays * DAY_MS )
		};
		const run = input => graph.stream( input, { ...thread, context: ctx, streamMode: "custom", durability: "exit" } );

		const encoder = new TextEncoder();
		const output = new ReadableStream( {
			async start( controller ) {
				let answer = "";
				const send = ( event ) => {
					if ( event.type === "text" ) answer += event.text;
					controller.enqueue( encoder.encode( line( event ) ) );
				};
				let gated = false;
				try {
					if ( paused ) {
						for await ( const event of await run( new Command( { resume: question } ) ) ) send( event );
					}
					if ( answerToo && reason ) {
						for await ( const event of await run( { question } ) ) send( event );
					} else if ( answerToo ) {
						gated = true;
						send( { type: "text", text: `\n\n${ offTopicReply( site, toolsets ) }` } ); // after "I didn't send that message"
					}
					// Only the pages the answer links to: a quest question or a message draft lists none
					send( { type: "sources", sources: sourcesOf( relevant ).filter( s => answer.includes( s.url ) ) } );
					send( { type: "done", gated } );
					await record( { gated, reason, tools: turn.tools, stopReason: turn.stopReason, usage: turn.usage, sources: relevant.map( r => r._id ) } );
				} catch ( err ) {
					log.error( `ask failed: ${ err?.message ?? err }` );
					send( { type: "error", message: "Something went wrong answering that. Please try again." } );
					await record( { gated, reason, tools: turn.tools, error: String( err?.message ?? err ) } ).catch( () => {} );
				} finally {
					controller.close();
				}
			}
		} );

		return new Response( output, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } } );
	};
}
