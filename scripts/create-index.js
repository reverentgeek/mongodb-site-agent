// Creates the `chunks` collection and its two search indexes: `chunks_auto`, the vector
// index with automated embedding (atlas/index.json), and `chunks_text`, the full-text index
// for hybrid search (atlas/text-index.json). Also TTL indexes that expire logged
// questions, rate-limit counters, messages and quest rewards (each document carries its own
// `expiresAt`), and the LangGraph checkpointer's indexes, which expire saved conversations
// a day after their last message. Then waits until both search indexes can be queried. Safe to run again: it
// creates only what's missing and never changes or drops an existing collection or index.
//
//   node --env-file=.env scripts/create-index.js

import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { MongoDBSaver } from "@langchain/langgraph-checkpoint-mongodb";
import { MongoClient } from "mongodb";

if ( !process.env.MONGODB_URI ) throw new Error( "MONGODB_URI isn't set." );
const read = async file => JSON.parse( await readFile( new URL( `../atlas/${ file }`, import.meta.url ), "utf8" ) );
const SEARCH_INDEXES = [
	{ name: "chunks_auto", type: "vectorSearch", definition: await read( "index.json" ) },
	{ name: "chunks_text", type: "search", definition: await read( "text-index.json" ) }
];

const mongo = new MongoClient( process.env.MONGODB_URI );
try {
	const db = mongo.db( process.env.MONGODB_DB ?? "site_agent" );
	const exists = ( await db.listCollections( { name: "chunks" }, { nameOnly: true } ).toArray() ).length > 0;
	if ( !exists ) {
		await db.createCollection( "chunks" );
		console.log( `created ${ db.databaseName }.chunks` );
	}
	const chunks = db.collection( "chunks" );

	// createIndex does nothing when the same index already exists
	for ( const name of [ "questions", "rate_limits", "messages", "rewards" ] ) {
		await db.collection( name ).createIndex( { expiresAt: 1 }, { name: "expiresAt_ttl", expireAfterSeconds: 0 } );
		console.log( `TTL index on ${ name }.expiresAt is in place` );
	}

	// The same checkpointer settings as createAskHandler()'s default
	const errors = await new MongoDBSaver( { client: mongo, dbName: db.databaseName, ttl: 24 * 60 * 60 } ).setup();
	if ( errors.length ) throw errors[0];
	console.log( "checkpoint indexes (with a one-day TTL) are in place" );

	for ( const { name, type, definition } of SEARCH_INDEXES ) {
		const [ existing ] = await chunks.listSearchIndexes( name ).toArray();
		if ( existing ) {
			console.log( `index ${ name } already exists (${ existing.status }); leaving it as it is` );
		} else {
			await chunks.createSearchIndex( { name, type, definition } );
			console.log( `creating index ${ name }` );
		}
	}

	for ( const { name } of SEARCH_INDEXES ) {
		for ( let i = 0; i < 60; i++ ) {
			const [ index ] = await chunks.listSearchIndexes( name ).toArray();
			if ( index?.queryable ) {
				console.log( `index ${ name } is ${ index.status } and queryable` );
				break;
			}
			if ( index?.status === "FAILED" ) throw new Error( `index ${ name } failed: ${ JSON.stringify( index ) }` );
			if ( i === 59 ) console.log( `index ${ name } is still ${ index?.status }; check Atlas` );
			await sleep( 5000 );
		}
	}
} finally {
	await mongo.close();
}
