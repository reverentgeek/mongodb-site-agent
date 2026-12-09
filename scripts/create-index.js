// Creates the `chunks` collection and its vector search index (atlas/index.json), and
// TTL indexes that expire old conversations, logged questions and rate-limit counters
// (each document carries its own `expiresAt`). Then waits until the vector index can be
// queried. Safe to run again: it creates only what's missing
// and never changes or drops an existing collection or index.
//
//   node --env-file=.env scripts/create-index.js

import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { MongoClient } from "mongodb";

const INDEX_NAME = "chunks_auto";

if ( !process.env.MONGODB_URI ) throw new Error( "MONGODB_URI isn't set." );
const definition = JSON.parse( await readFile( new URL( "../atlas/index.json", import.meta.url ), "utf8" ) );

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
	for ( const name of [ "conversations", "questions", "rate_limits" ] ) {
		await db.collection( name ).createIndex( { expiresAt: 1 }, { name: "expiresAt_ttl", expireAfterSeconds: 0 } );
		console.log( `TTL index on ${ name }.expiresAt is in place` );
	}

	const [ existing ] = await chunks.listSearchIndexes( INDEX_NAME ).toArray();
	if ( existing ) {
		console.log( `index ${ INDEX_NAME } already exists (${ existing.status }); leaving it as it is` );
	} else {
		await chunks.createSearchIndex( { name: INDEX_NAME, type: "vectorSearch", definition } );
		console.log( `creating index ${ INDEX_NAME }` );
	}

	for ( let i = 0; i < 60; i++ ) {
		const [ index ] = await chunks.listSearchIndexes( INDEX_NAME ).toArray();
		if ( index?.queryable ) {
			console.log( `index ${ INDEX_NAME } is ${ index.status } and queryable` );
			break;
		}
		if ( index?.status === "FAILED" ) throw new Error( `index ${ INDEX_NAME } failed: ${ JSON.stringify( index ) }` );
		if ( i === 59 ) console.log( `index ${ INDEX_NAME } is still ${ index?.status }; check Atlas` );
		await sleep( 5000 );
	}
} finally {
	await mongo.close();
}
