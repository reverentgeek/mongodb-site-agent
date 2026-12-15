// Asks the agent a question from the command line, through the same handler the Netlify
// Function uses, and prints the streamed answer. Turnstile is skipped (no secret), and the
// question is logged with `test: true`, so usage reports can leave it out.
//
//   node --env-file=.env scripts/ask.js "What is inkleaf?"
//   node --env-file=.env scripts/ask.js --session <uuid> "How do I run it?"
//   node --env-file=.env scripts/ask.js --hybrid "Has David spoken at GDevCon?"
//   node --env-file=.env scripts/ask.js --tools --session <uuid> "Any deals on avatars?"
//
// --tools turns on the avatar quest (questions from examples/quest-questions.json, the code
// from QUEST_CODE or "TEST-CODE") and messages (saved to the messages collection, not delivered).
//
// With RERANK_API_KEY set, it reranks through the Atlas Rerank API (as on a free cluster);
// --hybrid adds full-text candidates from the chunks_text index.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { MongoClient } from "mongodb";
import { createApiReranker, createAskHandler } from "../src/index.js";

const { values: args, positionals } = parseArgs( {
	allowPositionals: true,
	options: { session: { type: "string" }, raw: { type: "boolean", default: false }, hybrid: { type: "boolean", default: false }, tools: { type: "boolean", default: false } }
} );
const question = positionals.join( " " );
if ( !question ) throw new Error( "Usage: node --env-file=.env scripts/ask.js [--session <uuid>] [--hybrid] [--tools] [--raw] \"question\"" );
const sessionId = args.session ?? randomUUID();

const mongo = new MongoClient( process.env.MONGODB_URI );
try {
	const handler = createAskHandler( {
		db: mongo.db( process.env.MONGODB_DB ?? "site_agent" ),
		anthropic: new Anthropic(),
		site: { siteName: process.env.SITE_NAME ?? "ReverentGeek", siteUrl: process.env.SITE_URL, owner: process.env.SITE_OWNER ?? "David Neal" },
		ipSalt: "local",
		reranker: process.env.RERANK_API_KEY ? createApiReranker( { apiKey: process.env.RERANK_API_KEY, endpoint: process.env.RERANK_API_ENDPOINT } ) : undefined,
		searchOptions: args.hybrid ? { textIndex: "chunks_text" } : {},
		tools: args.tools
			? {
				quest: {
					questions: JSON.parse( await readFile( new URL( "../examples/quest-questions.json", import.meta.url ), "utf8" ) ),
					code: process.env.QUEST_CODE ?? "TEST-CODE",
					reward: "50% off a hand-drawn avatar",
					howToUse: "Enter it at checkout when you order on the avatars page."
				},
				message: {}
			}
			: {}
	} );
	const response = await handler(
		new Request( "http://localhost/api/ask", { method: "POST", body: JSON.stringify( { question, sessionId, test: true } ) } ),
		{ ip: "127.0.0.1" }
	);
	if ( !response.ok ) {
		console.log( response.status, await response.text() );
	} else {
		const decoder = new TextDecoder();
		let buffer = "";
		for await ( const bytes of response.body ) {
			buffer += decoder.decode( bytes, { stream: true } );
			let newline;
			while ( ( newline = buffer.indexOf( "\n" ) ) >= 0 ) {
				const event = JSON.parse( buffer.slice( 0, newline ) );
				buffer = buffer.slice( newline + 1 );
				if ( args.raw ) console.log( event );
				else if ( event.type === "sources" ) console.log( `\n\nSources: ${ event.sources.map( s => s.url ).join( ", " ) || "(none)" }` );
				else if ( event.type === "text" ) process.stdout.write( event.text );
				else if ( event.type === "done" ) console.log( `[done${ event.gated ? ", gated: no LLM call" : "" }] session ${ sessionId }` );
				else if ( event.type === "error" ) console.log( `\n[error] ${ event.message }` );
			}
		}
	}
} finally {
	await mongo.close();
}
