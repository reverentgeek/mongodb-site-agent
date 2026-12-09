// Builds the chunks for each source. Nothing here writes to the database: scripts/ingest.js
// diffs these against what's stored and applies the changes.

import { chunkMarkdown, chunkText } from "./chunk.js";
import { buildOverview } from "./overview.js";
import { hashText } from "./store.js";
import { isThin, pickFiles, SUMMARY_VERSION } from "./summarize.js";
import { repoFacts } from "./sources/github.js";

/** `owner` goes into the embedded text's label only, not into the stored fields. */
function toChunk( fields, owner ) {
	const text = chunkText( { ...fields, owner } );
	const { body, ...rest } = fields; // eslint-disable-line no-unused-vars
	return { ...rest, text, hash: hashText( text ) };
}

/** Chunks for one document: `_id` is the URL plus the chunk's position. */
export function documentChunks( { url, title, kind, markdown, extra = {}, owner } ) {
	return chunkMarkdown( markdown ).map( ( c, i ) => toChunk( { _id: `${ url }#${ i }`, kind, url, title, section: c.section, body: c.body, ...extra }, owner ) );
}

/** `owner`, the site owner's name, labels each chunk ("Page on Pat's website: ..."). */
export function siteChunks( pages, { owner } = {} ) {
	return pages.flatMap( page => documentChunks( { ...page, owner } ) );
}

/** A URL fragment for a language that keeps C#, C++ and C apart. */
export function languageSlug( language ) {
	return language.toLowerCase().replace( /\+/g, "plus" ).replace( /#/g, "sharp" ).replace( /[^a-z0-9]+/g, "-" );
}

async function mapLimit( items, limit, fn ) {
	const results = [];
	for ( let i = 0; i < items.length; i += limit ) {
		results.push( ...await Promise.all( items.slice( i, i + limit ).map( fn ) ) );
	}
	return results;
}

/**
 * Chunks for a GitHub account: the profile README, each repository's README, a generated
 * summary for repositories whose README is missing or thin, and the projects overview.
 * `summarize` is optional; without it, thin repositories are reported in `pending`.
 * `owner` names the owner in each repository chunk's label (default: the profile's name).
 */
export async function githubChunks( { github, user, summarize, previousSummaries = new Map(), owner, log = () => {} } ) {
	const profile = await github.user( user );
	const ownerName = owner || profile?.name || user;
	const all = ( await github.listRepos( user ) ).filter( r => !r.fork );
	const repos = all.map( repoFacts );

	const chunks = [];
	const pending = [];
	const usage = { input_tokens: 0, output_tokens: 0, calls: 0 };

	await mapLimit( repos, 6, async ( repo ) => {
		const readme = await github.readme( repo.fullName );

		if ( repo.name.toLowerCase() === user.toLowerCase() ) {
			if ( readme ) chunks.push( ...documentChunks( { url: repo.url, title: `${ ownerName } (GitHub profile)`, kind: "profile", markdown: readme } ) );
			return;
		}

		const extra = { repo: repo.fullName };
		const intro = [ repo.description, repo.archived ? "This repository is archived." : "" ].filter( Boolean ).join( " " );

		if ( !isThin( readme ) ) {
			chunks.push( ...documentChunks( { url: repo.url, title: repo.name, kind: "repo", markdown: intro ? `${ intro }\n\n${ readme }` : readme, extra, owner: ownerName } ) );
			return;
		}

		// A thin README: reuse the earlier summary if the repository hasn't changed since
		let summary = null;
		const previous = previousSummaries.get( repo.fullName );
		if ( previous && previous.pushedAt === repo.pushedAt && previous.summaryVersion === SUMMARY_VERSION ) {
			summary = previous.summary;
		} else if ( summarize ) {
			const paths = await github.tree( repo.fullName, repo.defaultBranch );
			const files = {};
			for ( const path of pickFiles( paths ) ) {
				const text = await github.file( repo.fullName, path );
				if ( text ) files[path] = text;
			}
			const result = await summarize( repo, { readme, paths, files } );
			if ( result?.text ) {
				summary = result.text;
				usage.calls++;
				usage.input_tokens += result.usage.input_tokens;
				usage.output_tokens += result.usage.output_tokens;
			} else {
				log( `no summary for ${ repo.fullName }` );
			}
		}

		if ( summary ) {
			const body = `${ intro ? `${ intro }\n\n` : "" }Summary written from the repository's files:\n\n${ summary }`;
			chunks.push( toChunk( { _id: `${ repo.url }#summary`, kind: "repo", url: repo.url, title: repo.name, section: "", body, generated: true, summary, summaryVersion: SUMMARY_VERSION, pushedAt: repo.pushedAt, ...extra }, ownerName ) );
		} else {
			pending.push( repo.fullName );
			const body = [ intro, readme ].filter( Boolean ).join( "\n\n" );
			if ( body.trim() ) chunks.push( ...documentChunks( { url: repo.url, title: repo.name, kind: "repo", markdown: body, extra } ) );
		}
	} );

	const listed = repos.filter( r => r.name.toLowerCase() !== user.toLowerCase() );
	const overviewUrl = `https://github.com/${ user }?tab=repositories`;
	for ( const group of buildOverview( listed, ownerName ) ) {
		const slug = languageSlug( group.language );
		chunks.push( toChunk( { _id: `${ overviewUrl }#${ slug }`, kind: "projects", url: overviewUrl, title: `${ ownerName }'s GitHub projects`, section: `${ group.language } projects`, body: group.markdown } ) );
	}

	chunks.sort( ( a, b ) => a._id.localeCompare( b._id ) );
	return { chunks, pending, usage, repoCount: listed.length };
}
