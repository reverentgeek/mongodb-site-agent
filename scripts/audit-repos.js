// Lists the public, non-fork, non-archived repositories that need a better README,
// a description or topics, so they're worth indexing (and worth landing on).
//
//   GITHUB_TOKEN=$(gh auth token) node scripts/audit-repos.js reverentgeek
//   node scripts/audit-repos.js reverentgeek --json

import { parseArgs } from "node:util";
import { createGitHub, repoFacts } from "../src/sources/github.js";
import { THIN_README_BYTES } from "../src/summarize.js";

const { values: args, positionals } = parseArgs( {
	allowPositionals: true,
	options: { json: { type: "boolean", default: false } }
} );
const user = positionals[0] ?? process.env.GITHUB_USER;
if ( !user ) {
	throw new Error( "Usage: node scripts/audit-repos.js <github-user> [--json]" );
}

const github = createGitHub();
const repos = ( await github.listRepos( user ) )
	.map( repoFacts )
	.filter( r => !r.fork && !r.archived && r.name.toLowerCase() !== user.toLowerCase() );

const rows = [];
for ( const repo of repos ) {
	const readmeBytes = await github.readmeSize( repo.fullName );
	const issues = [];
	if ( readmeBytes === 0 ) issues.push( "no README" );
	else if ( readmeBytes < THIN_README_BYTES ) issues.push( "thin README" );
	if ( !repo.description ) issues.push( "no description" );
	if ( !repo.topics.length ) issues.push( "no topics" );
	rows.push( { name: repo.name, url: repo.url, readmeBytes, description: repo.description, topics: repo.topics, issues } );
}

// Missing topics are listed apart: they matter less than a README or a description,
// and an account that has never used topics would otherwise flag every repository.
const core = r => r.issues.filter( i => i !== "no topics" );
const needsWork = rows.filter( r => core( r ).length ).sort( ( a, b ) => core( b ).length - core( a ).length || a.readmeBytes - b.readmeBytes );
const topicsOnly = rows.filter( r => !core( r ).length && r.issues.length );

if ( args.json ) {
	console.log( JSON.stringify( { needsWork, topicsOnly }, null, "\t" ) );
} else {
	const width = Math.max( 4, ...needsWork.map( r => r.name.length ) );
	console.log( `${ repos.length } public, non-fork, non-archived repositories; ${ needsWork.length } need a better README or a description.\n` );
	console.log( `${ "Repo".padEnd( width ) }  ${ "README".padStart( 7 ) }  Needs` );
	for ( const r of needsWork ) {
		console.log( `${ r.name.padEnd( width ) }  ${ String( r.readmeBytes ).padStart( 7 ) }  ${ r.issues.join( ", " ) }` );
	}
	const counts = [ "no README", "thin README", "no description", "no topics" ]
		.map( issue => `${ issue }: ${ rows.filter( r => r.issues.includes( issue ) ).length }` );
	console.log( `\n${ counts.join( "  " ) }` );
	if ( topicsOnly.length ) console.log( `\n${ topicsOnly.length } more need only topics: ${ topicsOnly.map( r => r.name ).join( ", " ) }` );
}
