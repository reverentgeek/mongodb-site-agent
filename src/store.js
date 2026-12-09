// Writes chunks to MongoDB. Atlas automated embedding embeds the `text` field on its
// own, so this only upserts what changed and deletes what's gone. Re-embedding happens
// only when `text` changes, so unchanged chunks cost nothing.

import { createHash } from "node:crypto";

export function hashText( text ) {
	return `sha256:${ createHash( "sha256" ).update( text ).digest( "hex" ) }`;
}

/** Returns `{ upserts, deletes, unchanged }` for one source, comparing hashes with what's stored. */
export function diffChunks( stored, chunks ) {
	const ids = new Set();
	for ( const chunk of chunks ) {
		if ( ids.has( chunk._id ) ) throw new Error( `Two chunks share the _id ${ chunk._id }` );
		ids.add( chunk._id );
	}
	const storedHashes = new Map( stored.map( s => [ s._id, s.hash ] ) );
	const seen = new Set( chunks.map( c => c._id ) );
	const upserts = chunks.filter( c => storedHashes.get( c._id ) !== c.hash );
	const deletes = stored.filter( s => !seen.has( s._id ) ).map( s => s._id );
	return { upserts, deletes, unchanged: chunks.length - upserts.length };
}

export function createStore( collection ) {
	return {
		/** `{ _id, hash }` for every chunk of a source. */
		stored( source ) {
			return collection.find( { source }, { projection: { _id: 1, hash: 1 } } ).toArray();
		},

		/** Earlier generated summaries, keyed by repository, for reuse when the repository hasn't changed. */
		async summaries() {
			const docs = await collection.find( { generated: true }, { projection: { repo: 1, pushedAt: 1, summary: 1, summaryVersion: 1 } } ).toArray();
			return new Map( docs.map( d => [ d.repo, d ] ) );
		},

		/** Applies a diff for one source. */
		async apply( source, { upserts, deletes } ) {
			const now = new Date();
			const ops = upserts.map( chunk => ( {
				replaceOne: { filter: { _id: chunk._id }, replacement: { ...chunk, source, updatedAt: now }, upsert: true }
			} ) );
			if ( deletes.length ) ops.push( { deleteMany: { filter: { source, _id: { $in: deletes } } } } );
			if ( ops.length ) await collection.bulkWrite( ops, { ordered: false } );
		}
	};
}
