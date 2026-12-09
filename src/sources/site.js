// Reads a site's pages through its llms.txt (https://llmstxt.org/): each "- [Title](url)"
// link under a "## Section" heading points at a Markdown copy of a page.

const SECTION_KINDS = { "blog posts": "post", "main pages": "page", optional: "archive" };

/** Parses llms.txt into `[{ title, url, description, kind }]`. */
export function parseLlmsTxt( text, baseUrl ) {
	const links = [];
	let kind = "page";
	for ( const line of text.split( "\n" ) ) {
		const section = line.match( /^##\s+(.+?)\s*$/ );
		if ( section ) {
			kind = SECTION_KINDS[section[1].toLowerCase()] ?? "page";
			continue;
		}
		const link = line.match( /^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)(?::\s*(.*))?$/ );
		if ( link ) {
			links.push( { title: link[1], url: new URL( link[2], baseUrl ).href, description: link[3] ?? "", kind } );
		}
	}
	return links;
}

/** The page a Markdown copy belongs to: `/post/index.md` is `/post/`, `/about.md` is `/about.html`'s page, `/about`. */
export function pageUrl( markdownUrl ) {
	const url = new URL( markdownUrl );
	if ( url.pathname.endsWith( "/index.md" ) ) url.pathname = url.pathname.slice( 0, -"index.md".length );
	else if ( url.pathname.endsWith( ".md" ) ) url.pathname = url.pathname.slice( 0, -".md".length );
	return url.href;
}

/**
 * Rewrites links to the site's Markdown copies (`/post/index.md`) into links to the pages
 * themselves (`/post/`), so the answers link to pages people can read.
 */
export function linkPages( markdown, siteUrl ) {
	const origin = new URL( siteUrl ).origin;
	return markdown.replace( /\]\(([^)\s]+\.md)(#[^)\s]*)?\)/g, ( match, target, hash = "" ) => {
		const url = new URL( target, `${ origin }/` );
		return url.origin === origin ? `](${ pageUrl( url.href ) }${ hash })` : match;
	} );
}

/** Fetches llms.txt and every Markdown copy it lists. Returns `[{ url, title, kind, markdown }]`. */
export async function fetchSite( siteUrl, { concurrency = 6, log = () => {}, fetchImpl = fetch } = {} ) {
	const llmsUrl = new URL( "/llms.txt", siteUrl ).href;
	const response = await fetchImpl( llmsUrl );
	if ( !response.ok ) throw new Error( `${ llmsUrl } returned ${ response.status }` );
	const links = parseLlmsTxt( await response.text(), siteUrl );

	// The same page can be listed twice (a featured post); keep the first
	const unique = [ ...new Map( links.map( l => [ l.url, l ] ) ).values() ];
	const pages = [];
	for ( let i = 0; i < unique.length; i += concurrency ) {
		const batch = unique.slice( i, i + concurrency );
		const results = await Promise.all( batch.map( async ( link ) => {
			const page = await fetchImpl( link.url );
			// A page that's gone is skipped (its chunks get deleted). Any other failure stops
			// the run, so a server error during a deploy can't delete pages that still exist.
			if ( page.status === 404 || page.status === 410 ) {
				log( `skipped ${ link.url } (${ page.status })` );
				return null;
			}
			if ( !page.ok ) throw new Error( `${ link.url } returned ${ page.status }` );
			return { url: pageUrl( link.url ), title: link.title, kind: link.kind, markdown: linkPages( await page.text(), siteUrl ) };
		} ) );
		pages.push( ...results.filter( Boolean ) );
	}
	return pages;
}
