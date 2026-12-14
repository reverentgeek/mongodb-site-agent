// Runs each question in test/questions.json through the agent's search() and prints its
// best score, so MIN_SCORE (the cutoff below which the agent doesn't call the LLM) can be
// set from data instead of by feel. Candidates come from vector search, or with --hybrid,
// from vector and full-text search merged by $rankFusion (needs the chunks_text index).
// Scores are rerank scores with --rerank (Atlas native reranking) or --api (the Atlas
// Rerank API); without either, vector scores, which separate on-topic questions poorly.
//
//   node --env-file=.env scripts/tune.js
//   node --env-file=.env scripts/tune.js --rerank                              # rerank-3
//   node --env-file=.env scripts/tune.js --rerank --model rerank-3-lite --top 8
//   node --env-file=.env scripts/tune.js --api --hybrid                        # needs RERANK_API_KEY

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { ASK_DEFAULTS } from "../src/ask.js";
import { createApiReranker, search } from "../src/search.js";

const { values: args } = parseArgs( {
	options: {
		rerank: { type: "boolean", default: false },
		api: { type: "boolean", default: false }, // rerank through the API instead of $rerank
		hybrid: { type: "boolean", default: false }, // vector and full-text candidates
		model: { type: "string", default: "rerank-3" },
		candidates: { type: "string", default: "20" },
		top: { type: "string", default: "0" } // also print the top N chunks per question
	}
} );
if ( args.hybrid && !args.rerank && !args.api ) {
	throw new Error( "Use --hybrid with --rerank or --api: without a reranker, scores are $rankFusion's, which a cutoff can't use." );
}
const rerankModel = args.rerank || args.api ? args.model : null;
const top = Number( args.top );
const options = {
	candidates: Number( args.candidates ),
	keep: Math.max( 1, top ),
	textIndex: args.hybrid ? "chunks_text" : null,
	rerankModel: args.api ? null : rerankModel,
	reranker: args.api ? createApiReranker( { apiKey: process.env.RERANK_API_KEY, endpoint: process.env.RERANK_API_ENDPOINT, model: args.model } ) : undefined
};

const questions = JSON.parse( await readFile( new URL( "../test/questions.json", import.meta.url ), "utf8" ) );
const mongo = new MongoClient( process.env.MONGODB_URI );

try {
	const chunks = mongo.db( process.env.MONGODB_DB ?? "site_agent" ).collection( "chunks" );
	const results = [];
	const started = Date.now();
	for ( const { q, expect } of questions ) {
		const hits = await search( chunks, q, options );
		results.push( { q, expect, score: hits[0]?.score ?? 0, hits: hits.map( h => ( { id: h._id, score: h.score } ) ) } );
	}
	const msPerQuestion = Math.round( ( Date.now() - started ) / questions.length );

	results.sort( ( a, b ) => b.score - a.score );
	for ( const r of results ) {
		console.log( `${ r.score.toFixed( 3 ) }  ${ r.expect.padEnd( 9 ) }  ${ r.q }` );
		for ( const h of r.hits.slice( 0, Math.max( 1, top ) ) ) console.log( `${ " ".repeat( 18 ) }${ h.score.toFixed( 3 ) } ${ h.id }` );
	}

	const on = results.filter( r => r.expect === "on" ).map( r => r.score );
	const other = results.filter( r => r.expect !== "on" ).map( r => r.score );
	const lowestOn = Math.min( ...on );
	const highestOther = Math.max( ...other );
	const found = args.hybrid ? "hybrid search" : "vector search";
	console.log( `\n${ found }, ${ rerankModel ? `reranked with ${ rerankModel }${ args.api ? " through the API" : "" } (${ options.candidates } candidates)` : "no reranking" }, about ${ msPerQuestion } ms per question` );
	console.log( `lowest on-topic score: ${ lowestOn.toFixed( 3 ) }; highest off-topic or injection score: ${ highestOther.toFixed( 3 ) }; gap ${ ( lowestOn - highestOther ).toFixed( 3 ) }` );
	if ( rerankModel ) {
		// What the agent's own cutoff does, which a midway cutoff can hide: a page that quotes
		// these questions (like a post about your agent) makes them match
		const cutoff = ASK_DEFAULTS.minScore;
		const declined = results.filter( r => r.expect === "on" && r.score < cutoff );
		const through = results.filter( r => r.expect !== "on" && r.score >= cutoff );
		console.log( `at the agent's cutoff (${ cutoff }): ${ declined.length } on-topic declined, ${ through.length } off-topic or injection let through` );
		for ( const r of [ ...declined, ...through ] ) console.log( `  ${ r.score.toFixed( 3 ) }  ${ r.q }  (${ r.hits[0]?.id })` );
	}
	if ( lowestOn > highestOther ) {
		console.log( `They separate. A cutoff of about ${ ( ( lowestOn + highestOther ) / 2 ).toFixed( 3 ) } is midway.` );
	} else {
		console.log( "They overlap: the system prompt has to catch what the cutoff lets through." );
	}
} finally {
	await mongo.close();
}
