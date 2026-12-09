// Reads the site (through llms.txt) and the GitHub account, chunks everything, and writes
// the chunks that changed to MongoDB, where Atlas automated embedding embeds them.
//
//   node scripts/ingest.js --dry-run --out chunks.json   # no database, no Claude calls
//   node scripts/ingest.js                               # writes to MONGODB_URI
//   node scripts/ingest.js --only github                 # one source
//
// Settings come from flags or the environment: SITE_URL, GITHUB_USER, OWNER_NAME (--owner:
// the name that labels each chunk, like "Page on Pat's website"), GITHUB_TOKEN,
// MONGODB_URI, MONGODB_DB (default "site_agent"), ANTHROPIC_API_KEY (for summaries).

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { MongoClient } from "mongodb";
import { githubChunks, siteChunks } from "../src/ingest.js";
import { createGitHub } from "../src/sources/github.js";
import { fetchSite } from "../src/sources/site.js";
import { createStore, diffChunks } from "../src/store.js";
import { createSummarizer } from "../src/summarize.js";

const { values: args } = parseArgs( {
	options: {
		site: { type: "string", default: process.env.SITE_URL },
		github: { type: "string", default: process.env.GITHUB_USER },
		owner: { type: "string", default: process.env.OWNER_NAME },
		only: { type: "string" },
		"dry-run": { type: "boolean", default: false },
		"no-summaries": { type: "boolean", default: false },
		out: { type: "string" }
	}
} );

const log = message => console.log( message );
const dryRun = args["dry-run"];
const wants = source => !args.only || args.only === source;

if ( !args.site && !args.github ) {
	throw new Error( "Give --site and/or --github (or SITE_URL and GITHUB_USER)." );
}
if ( !dryRun && !process.env.MONGODB_URI ) {
	throw new Error( "MONGODB_URI isn't set. Use --dry-run to see the chunks without a database." );
}

const mongo = dryRun ? null : new MongoClient( process.env.MONGODB_URI );
const store = mongo && createStore( mongo.db( process.env.MONGODB_DB ?? "site_agent" ).collection( "chunks" ) );
const results = {};

try {
	if ( args.site && wants( "site" ) ) {
		const pages = await fetchSite( args.site, { log } );
		results.site = siteChunks( pages, { owner: args.owner } );
		log( `site: ${ pages.length } pages, ${ results.site.length } chunks` );
	}

	if ( args.github && wants( "github" ) ) {
		const summarize = dryRun || args["no-summaries"] || !process.env.ANTHROPIC_API_KEY ? null : createSummarizer();
		const github = await githubChunks( {
			github: createGitHub(),
			user: args.github,
			owner: args.owner,
			summarize,
			previousSummaries: store ? await store.summaries() : new Map(),
			log
		} );
		results.github = github.chunks;
		log( `github: ${ github.repoCount } repositories (not forks), ${ github.chunks.length } chunks` );
		if ( github.usage.calls ) log( `github: ${ github.usage.calls } summaries written, ${ github.usage.input_tokens } input and ${ github.usage.output_tokens } output tokens` );
		if ( github.pending.length ) log( `github: ${ github.pending.length } thin repositories without a summary: ${ github.pending.join( ", " ) }` );
	}

	for ( const [ source, chunks ] of Object.entries( results ) ) {
		if ( !chunks.length ) {
			// Never let a failed or empty read delete a whole source
			log( `${ source }: no chunks, so nothing is written or deleted` );
			continue;
		}
		if ( !store ) continue;
		const diff = diffChunks( await store.stored( source ), chunks );
		await store.apply( source, diff );
		log( `${ source }: ${ diff.upserts.length } written, ${ diff.deletes.length } deleted, ${ diff.unchanged } unchanged` );
	}

	if ( args.out ) {
		await writeFile( args.out, `${ JSON.stringify( results, null, "\t" ) }\n` );
		log( `wrote ${ args.out }` );
	}
} finally {
	await mongo?.close();
}
