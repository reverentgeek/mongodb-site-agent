// Splits a Markdown document into chunks for the vector index. A chunk is one or more
// sections (by heading), between about 300 and 800 tokens, with its document's title and
// first section heading written at the start, so the text carries its own context.

const CHARS_PER_TOKEN = 4; // a rough estimate, good enough for sizing chunks
export const MIN_TOKENS = 300;
export const MAX_TOKENS = 800;
const TINY_TOKENS = 100; // smaller pieces join the chunk before them
const LONG_CODE_LINES = 30; // longer code blocks are dropped: they're poor search text

export function estimateTokens( text ) {
	return Math.ceil( text.length / CHARS_PER_TOKEN );
}

/** Replaces fenced code blocks longer than LONG_CODE_LINES with a short note. */
export function dropLongCode( markdown ) {
	const out = [];
	let fence = null;
	let block = [];
	for ( const line of markdown.split( "\n" ) ) {
		const marker = line.match( /^\s*(`{3,}|~{3,})/ );
		if ( !fence && marker ) {
			fence = marker[1];
			block = [ line ];
		} else if ( fence ) {
			block.push( line );
			if ( line.trim().startsWith( fence ) && line.trim().replace( fence, "" ).trim() === "" ) {
				out.push( ...( block.length - 2 > LONG_CODE_LINES ? [ "(A long code sample is omitted here.)" ] : block ) );
				fence = null;
			}
		} else {
			out.push( line );
		}
	}
	if ( fence ) out.push( ...block ); // an unclosed fence: keep it as it was
	return out.join( "\n" );
}

/**
 * Replaces images with their alt text, since image URLs are poor search text, and
 * collapses a gallery (a run of images with the same alt text) into one line:
 * "(Images: avatar illustration, 212 of them)". Images with no alt text are dropped.
 */
export function describeImages( markdown ) {
	const marked = markdown
		.replace( /\[!\[([^\]]*)\]\([^)]*\)\]\([^)]*\)/g, ( _, alt ) => `\uE000${ alt.trim() }\uE000` )
		.replace( /!\[([^\]]*)\]\([^)]*\)/g, ( _, alt ) => `\uE000${ alt.trim() }\uE000` );
	return marked
		.replace( /\uE000([^\uE000]*)\uE000(?:\s*\uE000\1\uE000)+/g, ( run, alt ) => {
			const count = run.split( "\uE000" ).length / 2 | 0;
			return alt ? `(Images: ${ alt }, ${ count } of them)` : "";
		} )
		.replace( /\uE000([^\uE000]*)\uE000/g, ( _, alt ) => ( alt ? `(Image: ${ alt })` : "" ) );
}

/** A heading as plain text: links become their text, and emphasis and code marks go. */
export function plainHeading( heading ) {
	return heading
		.replace( /!?\[([^\]]*)\]\([^)]*\)/g, "$1" )
		.replace( /(\*\*|__|\*|_|`)(.+?)\1/g, "$2" )
		.replace( /<[^>]+>/g, "" )
		.trim();
}

/**
 * Splits Markdown into sections at headings (levels 1 to 3), ignoring lines inside code
 * fences. Each section's `heading` is its path below the title ("Featured talks > Talk
 * name"), so a chunk that starts in a subsection still says what it's part of. A heading
 * with no text of its own (one followed straight away by a subheading) joins the section
 * after it, not the chunk before it, where it would look like an empty section.
 */
export function splitSections( markdown ) {
	const raw = [];
	let current = { heading: "", lines: [] };
	const path = [];
	let inFence = false;
	for ( const line of markdown.split( "\n" ) ) {
		if ( /^\s*(`{3,}|~{3,})/.test( line ) ) inFence = !inFence;
		const heading = !inFence && line.match( /^(#{1,3})\s+(.+?)\s*#*\s*$/ );
		if ( heading ) {
			raw.push( current );
			const level = heading[1].length;
			path.length = level - 1;
			path[level - 1] = plainHeading( heading[2] );
			// Below the title (level 1), the path names the section; the title is the document's
			const below = path.slice( 1 ).filter( Boolean );
			current = { heading: below.length ? below.join( " > " ) : path[0], lines: [ line ], headingOnly: true };
		} else {
			current.lines.push( line );
			if ( line.trim() ) current.headingOnly = false;
		}
	}
	raw.push( current );

	const sections = [];
	let carry = [];
	for ( const section of raw ) {
		if ( !section.heading && !section.lines.some( l => l.trim() ) ) continue;
		if ( section.headingOnly ) {
			carry.push( ...section.lines );
			continue;
		}
		sections.push( { heading: section.heading, text: [ ...carry, ...section.lines ].join( "\n" ).trim() } );
		carry = [];
	}
	if ( carry.length ) sections.push( { heading: plainHeading( carry[0].replace( /^#+\s*/, "" ) ), text: carry.join( "\n" ).trim() } );
	return sections.filter( s => s.text );
}

/** Packs pieces into parts of at most maxTokens, joined by `separator`. */
function pack( pieces, separator, maxTokens ) {
	const parts = [];
	let buffer = "";
	for ( const piece of pieces ) {
		const next = buffer ? `${ buffer }${ separator }${ piece }` : piece;
		if ( buffer && estimateTokens( next ) > maxTokens ) {
			parts.push( buffer );
			buffer = piece;
		} else {
			buffer = next;
		}
	}
	if ( buffer ) parts.push( buffer );
	return parts;
}

/** Splits text longer than maxTokens on blank lines (paragraphs), then on lines for a paragraph that's still too long (a long list or table). */
function splitLong( text, maxTokens ) {
	if ( estimateTokens( text ) <= maxTokens ) return [ text ];
	const paragraphs = text.split( /\n{2,}/ ).flatMap( p => ( estimateTokens( p ) > maxTokens ? pack( p.split( "\n" ), "\n", maxTokens ) : [ p ] ) );
	return pack( paragraphs, "\n\n", maxTokens );
}

/**
 * Chunks a document. Returns `[{ section, body }]`, where `body` is the Markdown of one
 * or more neighboring sections and `section` is the heading the chunk starts in.
 */
export function chunkMarkdown( markdown, { minTokens = MIN_TOKENS, maxTokens = MAX_TOKENS } = {} ) {
	const pieces = splitSections( describeImages( dropLongCode( markdown ) ) )
		.flatMap( s => splitLong( s.text, maxTokens ).map( text => ( { heading: s.heading, text } ) ) );

	const chunks = [];
	for ( const piece of pieces ) {
		const last = chunks.at( -1 );
		const merged = last && `${ last.body }\n\n${ piece.text }`;
		// Grow the last chunk while it's small and the result still fits, and fold a tiny
		// piece (a short closing section) into the chunk before it, even a little past the limit
		const small = last && estimateTokens( last.body ) < minTokens && estimateTokens( merged ) <= maxTokens;
		const tiny = last && estimateTokens( piece.text ) < TINY_TOKENS && estimateTokens( merged ) <= maxTokens * 1.25;
		if ( small || tiny ) {
			last.body = merged;
		} else {
			chunks.push( { section: piece.heading, body: piece.text } );
		}
	}
	return chunks;
}

const KIND_LABELS = { post: "Blog post", page: "Page", archive: "Page", repo: "GitHub repository", projects: "GitHub projects", profile: "GitHub profile" };

// With the owner's name in the label, first-person pages ("I've given this talk...") match
// questions that name the owner ("What does David speak about?"). Without it, a page that
// never says its author's name loses to one that does, like a resume.
const OWNED_LABELS = {
	post: owner => `Blog post by ${ owner }`,
	page: owner => `Page on ${ owner }'s website`,
	archive: owner => `Page on ${ owner }'s website`,
	repo: owner => `${ owner }'s GitHub repository`
};

/** The text that gets embedded: a one-line label for context, then the chunk's Markdown. */
export function chunkText( { kind, title, section, body, owner } ) {
	const kindLabel = owner && OWNED_LABELS[kind] ? OWNED_LABELS[kind]( owner ) : KIND_LABELS[kind] ?? "Page";
	const label = [ `${ kindLabel }: ${ title }.` ];
	if ( section && section !== title ) label.push( `Section: ${ section }.` );
	return `${ label.join( " " ) }\n\n${ body }`;
}
