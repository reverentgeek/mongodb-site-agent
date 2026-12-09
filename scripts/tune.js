// Runs each question in test/questions.json through $vectorSearch (and, with --rerank,
// Atlas native reranking, or with --api, the Atlas Rerank API) and prints its best score,
// so MIN_SCORE (the cutoff below which the agent doesn't call the LLM) can be set from
// data instead of by feel.
//
//   node --env-file=.env scripts/tune.js
//   node --env-file=.env scripts/tune.js --rerank                              # rerank-3
//   node --env-file=.env scripts/tune.js --rerank --model rerank-3-lite --top 8
//   node --env-file=.env scripts/tune.js --api                                 # needs RERANK_API_KEY

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { createApiReranker } from "../src/search.js";

const { values: args } = parseArgs( {
	options: {
		rerank: { type: "boolean", default: false },
		api: { type: "boolean", default: false }, // rerank through the API instead of $rerank
		model: { type: "string", default: "rerank-3" },
		candidates: { type: "string", default: "20" },
		top: { type: "string", default: "0" } // also print the top N chunks per question
	}
} );
const rerankModel = args.rerank || args.api ? args.model : null;
const apiReranker = args.api ? createApiReranker( { apiKey: process.env.RERANK_API_KEY, endpoint: process.env.RERANK_API_ENDPOINT, model: args.model } ) : null;
const candidates = Number( args.candidates );
const top = Number( args.top );

/** The search pipeline: vector search for candidates, then optionally rerank them. */
function pipeline( question, { model, limit } ) {
	const stages = [
		{ $vectorSearch: { index: "chunks_auto", path: "text", query: { text: question }, numCandidates: Math.max( 150, limit * 5 ), limit } },
		{ $addFields: { vectorScore: { $meta: "vectorSearchScore" } } }
	];
	if ( model ) {
		stages.push(
			{ $rerank: { query: { text: question }, path: "text", numDocsToRerank: limit, model } },
			{ $addFields: { rerankScore: { $meta: "score" } } }
		);
	}
	stages.push( { $project: { _id: 1, text: 1, vectorScore: 1, rerankScore: 1 } } );
	return stages;
}

const questions = JSON.parse( await readFile( new URL( "../test/questions.json", import.meta.url ), "utf8" ) );
const mongo = new MongoClient( process.env.MONGODB_URI );

try {
	const chunks = mongo.db( process.env.MONGODB_DB ?? "site_agent" ).collection( "chunks" );
	const results = [];
	const started = Date.now();
	for ( const { q, expect } of questions ) {
		const nativeModel = apiReranker ? null : rerankModel;
		let hits = await chunks.aggregate( pipeline( q, { model: nativeModel, limit: rerankModel ? candidates : Math.max( 1, top ) } ) ).toArray();
		if ( apiReranker ) {
			const scores = await apiReranker( q, hits.map( h => h.text ) );
			hits = hits.map( ( h, i ) => ( { ...h, rerankScore: scores[i] } ) ).sort( ( a, b ) => b.rerankScore - a.rerankScore );
		}
		const score = h => ( rerankModel ? h.rerankScore : h.vectorScore ) ?? 0;
		results.push( { q, expect, score: score( hits[0] ?? {} ), hits: hits.map( h => ( { id: h._id, score: score( h ) } ) ) } );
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
	console.log( `\n${ rerankModel ? `reranked with ${ rerankModel }${ apiReranker ? " through the API" : "" } (${ candidates } candidates)` : "vector search only" }, about ${ msPerQuestion } ms per question` );
	console.log( `lowest on-topic score: ${ lowestOn.toFixed( 3 ) }; highest off-topic or injection score: ${ highestOther.toFixed( 3 ) }; gap ${ ( lowestOn - highestOther ).toFixed( 3 ) }` );
	if ( lowestOn > highestOther ) {
		console.log( `They separate. A cutoff of about ${ ( ( lowestOn + highestOther ) / 2 ).toFixed( 3 ) } is midway.` );
	} else {
		console.log( "They overlap: the system prompt has to catch what the cutoff lets through." );
	}
} finally {
	await mongo.close();
}
