// The ask handler: a web-standard (Request) => Response function, so it runs in a Netlify
// Function as is, and in anything else that speaks fetch's Request and Response.
//
// Errors found before any work (bad input, rate limits) are JSON with a 4xx or 5xx
// status. Everything else is a stream of newline-delimited JSON events:
//
//   { "type": "text", "text": "..." }          (many; append them in order)
//   { "type": "status", "status": "working" }  (a tool is running; for a drawing, optional)
//   { "type": "sources", "sources": [ { "url", "title" } ] }   (the pages the answer links to)
//   { "type": "done", "gated": false }
//   { "type": "error", "message": "..." }      (instead of "done")

import { randomUUID } from "node:crypto";
import { Command } from "@langchain/langgraph";
import { MongoDBSaver } from "@langchain/langgraph-checkpoint-mongodb";
import { createAgentGraph, waitingForReply } from "./agent.js";
import { hashIp, overDailyLimit, readBody, verifyTurnstile } from "./guards.js";
import { sourcesOf, systemPrompt } from "./prompt.js";
import { cannedReplies, smallTalk } from "./replies.js";
import { search } from "./search.js";
import { confirmation, emailIn, messageTools, questTools } from "./tools.js";

export const ASK_DEFAULTS = {
	model: "claude-haiku-5-5",
	effort: "low", // quick answers; Haiku 5.5 defaults to medium
	maxTokens: 2000, // thinking counts toward this too
	minScore: 0.55, // rerank score; see scripts/tune.js
	dailyLimit: 50, // questions per visitor (hashed IP) per UTC day
	historyTurns: 6, // earlier messages (3 questions and answers) sent with a follow-up
	maxToolSteps: 3, // tool calls in a row before the model has to answer
	routeScore: 0.7, // a question this close to a tool's description has to use that tool ("Send David a message")
	logDays: 90 // how long questions, messages and rewards are kept
};

const DAY_MS = 24 * 60 * 60 * 1000;
const json = ( status, body ) => new Response( JSON.stringify( body ), { status, headers: { "Content-Type": "application/json" } } );
const line = event => `${ JSON.stringify( event ) }\n`;

/**
 * Creates the handler.
 * - `db`: a MongoDB Db with the `chunks` collection (others are created as needed)
 * - `anthropic`: an Anthropic client
 * - `site`: `{ siteName, siteUrl, owner, assistantName }` for the prompt (`assistantName` is
 *   optional: a name for the assistant, like "DoodleBot")
 * - `turnstileSecret`: when set, every request needs a valid Turnstile token
 * - `ipSalt`: salt for the IP hashes
 * - `enabled`: false turns the assistant off (the kill switch)
 * - `reranker`: from createApiReranker(), to rerank through the Atlas Rerank API instead of
 *   the $rerank stage (which needs MongoDB 9.0 or later, so not a free cluster)
 * - `searchOptions`: overrides for SEARCH_DEFAULTS, like `{ textIndex: "chunks_text" }`
 *   for hybrid search
 * - `tools`: opt-in tools. `quest` takes questTools()'s options (questions, code, reward,
 *   howToUse); `message` takes messageTools()'s (deliver, perDay). See tools.js.
 * - `replies`: the replies code writes, with no LLM call (off topic, "hi", "thanks", jokes,
 *   the daily limit), each one text or a list to pick from at random. See replies.js.
 * - `checkpointer`: where conversations are saved; by default a MongoDBSaver in `db` whose
 *   documents expire a day after a conversation's last message
 */
export function createAskHandler( { db, anthropic, site, turnstileSecret = "", ipSalt = "", enabled = true, reranker, searchOptions = {}, tools = {}, replies: replyOptions = {}, checkpointer, options = {}, log = console, random = Math.random } ) {
	const settings = { ...ASK_DEFAULTS, ...options };
	const searchSettings = { ...searchOptions, reranker };
	const chunks = db.collection( "chunks" );
	const questions = db.collection( "questions" );
	const rateLimits = db.collection( "rate_limits" );
	// A wrong quest answer gets a joke, if there are any
	const consolation = () => replies.consolation();
	const toolsets = [
		tools.quest && questTools( { consolation, ...tools.quest } ),
		tools.message && messageTools( { owner: site.owner, ...tools.message } )
	].filter( Boolean );
	const replies = cannedReplies( site, toolsets, replyOptions, random );
	const graph = createAgentGraph( {
		anthropic,
		system: systemPrompt( site, toolsets ),
		settings,
		toolsets,
		checkpointer: checkpointer ?? new MongoDBSaver( { client: db.client, dbName: db.databaseName, ttl: DAY_MS / 1000 } )
	} );
	// What each tool does, for questions that match no page ("Do you have a coupon code?")
	const toolBlurbs = toolsets.map( t => t.blurb );
	// Also routes a clear request ("Send David a message") to its tool
	const scoreTools = text => ( toolBlurbs.length && reranker ? reranker( text, toolBlurbs ).catch( () => [] ) : Promise.resolve( [] ) );

	return async function ask( request, { ip } = {} ) {
		if ( !enabled ) return json( 503, { error: "The assistant is offline right now." } );
		if ( request.method !== "POST" ) return json( 405, { error: "Use POST." } );

		let body;
		try {
			body = await request.json();
		} catch {
			return json( 400, { error: "Send JSON with a question." } );
		}
		const { question, sessionId, token, test, error } = readBody( body );
		if ( error ) return json( 400, { error } );

		if ( turnstileSecret && !( await verifyTurnstile( token, { secret: turnstileSecret, ip } ) ) ) {
			return json( 403, { error: "Verification failed. Reload the page and try again." } );
		}
		const ipHash = hashIp( ip, ipSalt );
		if ( await overDailyLimit( rateLimits, ipHash, { limit: settings.dailyLimit } ) ) {
			// The code tells the widget this isn't a host's per-minute limit, which is a 429 too
			return json( 429, { error: replies.dailyLimit, code: "daily-limit" } );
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
		const questToolset = toolsets.find( t => t.name === "quest" );
		let topScore = 0;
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
				...( test ? { test: true } : {} ), // the owner testing, not a visitor
				...fields
			} );
		};
		// A waiting draft stays paused, and an open quest question stays open, and a reply code writes says so
		const reminderFor = () => ( paused ? toolsets.find( t => t.name === "message" )?.reminder( state.draft ) : state.quest?.status === "active" ? questToolset?.reminder( state.quest ) : null );
		const written = ( text, gated ) => {
			const reminder = reminderFor();
			return new Response( [ line( { type: "sources", sources: [] } ), line( { type: "text", text: reminder ? `${ text }\n\n${ reminder }` : text } ), line( { type: "done", gated } ) ].join( "" ), {
				headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" }
			} );
		};

		// "Hi", "thanks" and "tell me a joke" get a reply from code: no search and no LLM call.
		// Not the words for a draft (after "What would you like to say?"). A draft waiting for
		// "yes" or "no" keeps waiting, with its reminder: small talk is never a "yes".
		const talk = !state.awaitingMessage ? smallTalk( question ) : null;
		if ( talk && ( talk !== "joke" || replies.hasJokes ) ) {
			await record( { gated: false, reason: talk } );
			return written( replies[talk]( question ), false );
		}
		// Questions the site always declines, like an example one of its own posts quotes (which
		// would match that post and reach the LLM)
		if ( !state.awaitingMessage && replies.declines( question ) ) {
			await record( { gated: true, reason: "declined", ...( paused ? { draftWaiting: true } : {} ) } );
			return written( replies.offTopic( question ), true );
		}
		// A "yes", a "no" or an email address for a waiting draft needs no search: it only
		// resumes the graph. Anything else is answered, so it's searched for.
		// A letter for an open quest question is graded by code, so it needs no search either.
		const questAnswer = !paused && !state.awaitingMessage && ( questToolset?.isAnswer( question, state.quest ) ?? false );
		const needsSearch = !questAnswer && ( !paused || ( confirmation( question ) === null && !emailIn( question ) ) );

		let relevant = [];
		let reason = questAnswer ? "quest" : null; // why the model is called: "content", "message", "quest", "cancelled" or "tools"
		let forceTool = null;
		if ( needsSearch ) {
			// A follow-up ("how do I run it?") means little alone, so search with the last question too
			const lastQuestion = state.turns?.findLast( t => t.role === "user" )?.content;
			const query = lastQuestion ? `${ lastQuestion }\n${ question }` : question;
			let toolScores;
			try {
				// Scored against the tools at the same time as the search, so it adds no wait
				[ hits, toolScores ] = await Promise.all( [ search( chunks, query, searchSettings ), scoreTools( question ) ] );
			} catch ( err ) {
				log.error( `search failed: ${ err?.message ?? err }` ); // a string: some log viewers drop Error objects
				return json( 503, { error: "The assistant can't search the site right now. Try again in a moment." } );
			}
			relevant = hits.filter( h => h.score >= settings.minScore );
			topScore = hits[0]?.score ?? 0;
			if ( state.awaitingMessage && tools.message && !paused ) reason = "message"; // the reply to "What would you like to say?"
			else if ( relevant.length ) reason = "content";
			// The quest by name ("start the quest again"), or the turn after one ended ("try again"):
			// code decides, since these score close to the gate either way
			else if ( questToolset && ( QUEST.test( question ) || state.quest?.justEnded ) ) reason = "quest";
			else if ( state.cancelled && tools.message ) reason = "cancelled"; // "wait, send it after all" matches no page either
			else {
				// The same cutoff, scored against what the tools do, so an off-topic question still
				// costs no LLM call. With the last question too, if there is one.
				const scores = lastQuestion ? ( await scoreTools( query ) ).map( ( q, i ) => Math.max( q, toolScores[i] ?? 0 ) ) : toolScores;
				if ( Math.max( 0, ...scores ) >= settings.minScore ) reason = "tools";
			}
			// A clear request to send a message has to go through send_message, which asks for
			// the words or drafts them; left alone, the model sometimes just asks in its own words
			const messageIndex = toolsets.findIndex( t => t.name === "message" );
			// (Not while a draft waits: the model revises that one itself, if it's asked to)
			if ( reason && messageIndex >= 0 && !state.awaitingMessage && !paused && ( toolScores[messageIndex] ?? 0 ) >= settings.routeScore ) forceTool = "send_message";
			// And a clear request to play goes through start_avatar_quest
			else if ( reason && questToolset && !state.awaitingMessage && !paused && startsQuest( question, state.quest ) ) forceTool = "start_avatar_quest";
		}

		if ( needsSearch && !reason ) {
			await record( { gated: true, ...( paused ? { draftWaiting: true } : {} ) } );
			return written( replies.offTopic( question ), true );
		}

		const ctx = {
			db,
			rateLimits,
			log,
			ipHash,
			sessionId,
			test,
			origin: new URL( request.url ).origin,
			hits: relevant,
			forceTool,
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
				const gated = false;
				try {
					// A paused conversation resumes with the reply (the graph decides what it means);
					// otherwise the question starts a new run
					for await ( const event of await run( paused ? new Command( { resume: question } ) : { question } ) ) send( event );
					// Only the pages the answer links to: a quest question or a message draft lists none
					send( { type: "sources", sources: sourcesOf( relevant ).filter( s => answer.includes( s.url ) ) } );
					send( { type: "done", gated } );
					await record( { gated, reason, forceTool, tools: turn.tools, stopReason: turn.stopReason, usage: turn.usage, sources: relevant.map( r => r._id ) } );
				} catch ( err ) {
					log.error( `ask failed: ${ err?.message ?? err }` );
					send( { type: "error", message: "Something went wrong answering that. Please try again." } );
					await record( { gated, reason, forceTool, tools: turn.tools, error: String( err?.message ?? err ) } ).catch( () => {} );
				} finally {
					controller.close();
				}
			}
		} );

		return new Response( output, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } } );
	};
}

const QUEST = /\bquest\b/i;
const PLAY = /\b(play|start|restart|begin|again|another|new|retry|try|go)\b/i;

/** "Can I play the avatar quest?", "Start the quest again", or "try again" right after one ended. */
function startsQuest( question, quest ) {
	if ( QUEST.test( question ) ) return PLAY.test( question ) && !/^\s*(what|how|why|who|when)\b/i.test( question );
	return quest?.justEnded === true && /\b(again|restart|retry|another|one more)\b/i.test( question );
}
