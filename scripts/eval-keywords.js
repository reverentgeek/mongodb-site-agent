// Measures how well search finds pages by name: for each question in
// test/keyword-questions.json (each has one right page), where the right page lands among
// the candidates (before reranking) and among the chunks the agent keeps (after). Compare
// vector search with hybrid search, or try a change to chunking, before shipping it.
//
//   node --env-file=.env scripts/eval-keywords.js --api               # vector search
//   node --env-file=.env scripts/eval-keywords.js --api --hybrid      # needs chunks_text
//   node --env-file=.env scripts/eval-keywords.js --rerank --hybrid   # native $rerank (MongoDB 9.0+)
//   node --env-file=.env scripts/eval-keywords.js --api --set rare --verbose

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { candidateStages, createApiReranker, SEARCH_DEFAULTS, searchPipeline } from "../src/search.js";

const { values: args } = parseArgs( {
	options: {
		api: { type: "boolean", default: false },
		rerank: { type: "boolean", default: false },
		hybrid: { type: "boolean", default: false },
		model: { type: "string", default: SEARCH_DEFAULTS.rerankModel },
		candidates: { type: "string", default: String( SEARCH_DEFAULTS.candidates ) },
		set: { type: "string" }, // "names" or "rare"; both by default
		verbose: { type: "boolean", default: false }
	}
} );
if ( !args.api && !args.rerank ) throw new Error( "Choose the reranker: --api (the Atlas Rerank API) or --rerank (native $rerank)." );

const settings = {
	...SEARCH_DEFAULTS,
	candidates: Number( args.candidates ),
	textIndex: args.hybrid ? "chunks_text" : null,
	rerankModel: args.model
};
const keep = SEARCH_DEFAULTS.keep;
const reranker = args.api ? createApiReranker( { apiKey: process.env.RERANK_API_KEY, endpoint: process.env.RERANK_API_ENDPOINT, model: args.model } ) : null;
const questions = JSON.parse( await readFile( new URL( "../test/keyword-questions.json", import.meta.url ), "utf8" ) );
const sets = args.set ? [ args.set ] : [ "names", "rare" ];

const mongo = new MongoClient( process.env.MONGODB_URI );
try {
	const chunks = mongo.db( process.env.MONGODB_DB ?? "site_agent" ).collection( "chunks" );
	for ( const set of sets ) {
		let found = 0, kept = 0, first = 0, ms = 0;
		for ( const { q, expect } of questions[set] ) {
			const right = new RegExp( expect, "i" );
			const started = Date.now();
			const candidates = await chunks.aggregate( [ ...candidateStages( q, settings ), { $project: { url: 1, text: 1 } } ] ).toArray();
			let ranked;
			if ( reranker ) {
				const scores = await reranker( q, candidates.map( c => c.text ) );
				ranked = candidates.map( ( c, i ) => ( { ...c, score: scores[i] } ) ).sort( ( a, b ) => b.score - a.score );
			} else {
				ranked = await chunks.aggregate( searchPipeline( q, { ...settings, keep: settings.candidates } ) ).toArray();
			}
			ms += Date.now() - started;

			const before = candidates.findIndex( c => right.test( c.url ) );
			const after = ranked.findIndex( c => right.test( c.url ) );
			if ( before >= 0 ) found++;
			if ( after >= 0 && after < keep ) kept++;
			if ( after === 0 ) first++;
			if ( args.verbose || after !== 0 ) {
				const rank = i => ( i < 0 ? "-" : String( i + 1 ) ).padStart( 3 );
				console.log( `${ rank( before ) } ${ rank( after ) }  ${ ranked[0]?.score.toFixed( 3 ) }  ${ q }${ after !== 0 ? `   (first: ${ ranked[0]?.url })` : "" }` );
			}
		}
		const n = questions[set].length;
		console.log( `${ set }: right page among the ${ settings.candidates } candidates for ${ found } of ${ n }, kept (top ${ keep }) for ${ kept }, first for ${ first }; ${ args.hybrid ? "hybrid" : "vector" } search, about ${ Math.round( ms / n ) } ms a question\n` );
	}
} finally {
	await mongo.close();
}
