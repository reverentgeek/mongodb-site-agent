// A projects overview built from GitHub's data, with no LLM: one line per repository,
// grouped by language. Vector search returns only the closest few chunks, so this is what
// lets the agent answer questions about all the projects at once ("What has David built?").

export function repoLine( repo ) {
	const parts = [ `[${ repo.name }](${ repo.url })` ];
	if ( repo.description ) parts.push( repo.description );
	const facts = [];
	if ( repo.topics.length ) facts.push( `topics: ${ repo.topics.join( ", " ) }` );
	if ( repo.stars ) facts.push( `${ repo.stars } star${ repo.stars === 1 ? "" : "s" }` );
	facts.push( `last updated ${ repo.pushedAt.slice( 0, 7 ) }` );
	if ( repo.archived ) facts.push( "archived" );
	return `- ${ parts.join( ": " ) } (${ facts.join( "; " ) })`;
}

/** Returns `[{ language, markdown }]`, one per language, each listing its repositories by most recent update. */
export function buildOverview( repos, owner ) {
	const groups = new Map();
	for ( const repo of repos ) {
		const language = repo.language || "Other";
		if ( !groups.has( language ) ) groups.set( language, [] );
		groups.get( language ).push( repo );
	}
	return [ ...groups.entries() ]
		.sort( ( a, b ) => b[1].length - a[1].length || a[0].localeCompare( b[0] ) )
		.map( ( [ language, list ] ) => {
			const lines = list
				.sort( ( a, b ) => b.pushedAt.localeCompare( a.pushedAt ) )
				.map( repoLine );
			const heading = `## ${ owner }'s ${ language } projects on GitHub (${ list.length })`;
			return { language, markdown: `${ heading }\n\n${ lines.join( "\n" ) }` };
		} );
}
