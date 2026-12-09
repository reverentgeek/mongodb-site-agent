import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chunkMarkdown, chunkText, describeImages, dropLongCode, splitSections } from "../src/chunk.js";
import { githubChunks, languageSlug } from "../src/ingest.js";
import { buildOverview, repoLine } from "../src/overview.js";
import { fetchSite, linkPages, pageUrl, parseLlmsTxt } from "../src/sources/site.js";
import { diffChunks } from "../src/store.js";
import { isThin, pickFiles, SUMMARY_VERSION } from "../src/summarize.js";

const words = n => Array.from( { length: n }, ( _, i ) => `word${ i }` ).join( " " );

describe( "chunking", () => {
	it( "splits at headings but not inside code fences", () => {
		const sections = splitSections( "# Title\n\nIntro\n\n```sh\n# not a heading\n```\n\n## Next\n\nMore" );
		assert.deepEqual( sections.map( s => s.heading ), [ "Title", "Next" ] );
		assert.match( sections[0].text, /# not a heading/ );
	} );

	it( "names a section by its heading path, in plain text", () => {
		const sections = splitSections( "# Speaking\n\nIntro\n\n## Featured *talks*\n\nA few.\n\n### [Talk one](https://x.dev/one)\n\nAbout one.\n\n## Past events\n\nMany." );
		assert.deepEqual( sections.map( s => s.heading ), [ "Speaking", "Featured talks", "Featured talks > Talk one", "Past events" ] );
	} );

	it( "joins a heading with no text to the section after it", () => {
		const md = "# Speaking\n\nIntro\n\n## Featured Talks\n\n### Talk one\n\nAbout one.";
		const sections = splitSections( md );
		assert.deepEqual( sections.map( s => s.heading ), [ "Speaking", "Featured Talks > Talk one" ] );
		assert.match( sections[1].text, /^## Featured Talks\n\n### Talk one\n\nAbout one\.$/ );
		assert.doesNotMatch( sections[0].text, /Featured/ );
		// A heading at the very end still comes through
		assert.equal( splitSections( "# A\n\ntext\n\n## Last" ).at( -1 ).heading, "Last" );
	} );

	it( "drops long code blocks and keeps short ones", () => {
		const long = `\`\`\`js\n${ "x;\n".repeat( 40 ) }\`\`\``;
		assert.equal( dropLongCode( `before\n${ long }\nafter` ), "before\n(A long code sample is omitted here.)\nafter" );
		assert.equal( dropLongCode( "```js\nx;\n```" ), "```js\nx;\n```" );
	} );

	it( "merges small sections and splits long ones", () => {
		const small = chunkMarkdown( "# A\n\none\n\n## B\n\ntwo\n\n## C\n\nthree" );
		assert.equal( small.length, 1 );
		assert.equal( small[0].section, "A" );

		const long = chunkMarkdown( `# Big\n\n${ Array.from( { length: 8 }, () => words( 150 ) ).join( "\n\n" ) }` );
		assert.ok( long.length > 1 );
		for ( const c of long ) assert.ok( c.body.length / 4 <= 800 + 50 );
	} );

	it( "labels the text with its kind, title and section", () => {
		assert.equal( chunkText( { kind: "post", title: "Hello", section: "Setup", body: "Body" } ), "Blog post: Hello. Section: Setup.\n\nBody" );
		assert.equal( chunkText( { kind: "page", title: "Hello", section: "Hello", body: "Body" } ), "Page: Hello.\n\nBody" );
		assert.equal( chunkText( { kind: "page", title: "Talks", section: "", body: "Body", owner: "Pat" } ), "Page on Pat's website: Talks.\n\nBody" );
		assert.equal( chunkText( { kind: "post", title: "Hello", section: "", body: "Body", owner: "Pat" } ), "Blog post by Pat: Hello.\n\nBody" );
		assert.equal( chunkText( { kind: "projects", title: "Pat's GitHub projects", section: "", body: "Body", owner: "Pat" } ), "GitHub projects: Pat's GitHub projects.\n\nBody" );
	} );
} );

describe( "llms.txt", () => {
	const text = "# Site\n\n> About\n\n## Main Pages\n\n- [About](https://x.dev/about/index.md): Who\n\n## Blog Posts\n\n- [Post](/post/index.md)\n\n## Optional\n\n- [Old](https://x.dev/old.md): Older";

	it( "reads links and their sections", () => {
		assert.deepEqual( parseLlmsTxt( text, "https://x.dev" ).map( l => [ l.title, l.kind, l.url ] ), [
			[ "About", "page", "https://x.dev/about/index.md" ],
			[ "Post", "post", "https://x.dev/post/index.md" ],
			[ "Old", "archive", "https://x.dev/old.md" ]
		] );
	} );

	it( "links to pages, not their Markdown copies", () => {
		const md = "[A](https://x.dev/a/index.md) [B](/b/index.md#part) [Other](https://y.dev/c.md) [Doc](https://x.dev/docs/)";
		assert.equal( linkPages( md, "https://x.dev" ), "[A](https://x.dev/a/) [B](https://x.dev/b/#part) [Other](https://y.dev/c.md) [Doc](https://x.dev/docs/)" );
	} );

	it( "maps a Markdown copy to its page", () => {
		assert.equal( pageUrl( "https://x.dev/post/index.md" ), "https://x.dev/post/" );
		assert.equal( pageUrl( "https://x.dev/about.md" ), "https://x.dev/about" );
	} );
} );

describe( "store diff", () => {
	it( "writes changed and new chunks and deletes missing ones", () => {
		const stored = [ { _id: "a", hash: "1" }, { _id: "b", hash: "2" }, { _id: "gone", hash: "3" } ];
		const chunks = [ { _id: "a", hash: "1" }, { _id: "b", hash: "changed" }, { _id: "new", hash: "4" } ];
		const diff = diffChunks( stored, chunks );
		assert.deepEqual( diff.upserts.map( c => c._id ), [ "b", "new" ] );
		assert.deepEqual( diff.deletes, [ "gone" ] );
		assert.equal( diff.unchanged, 1 );
	} );
} );

const repo = ( name, extra = {} ) => ( {
	name,
	fullName: `me/${ name }`,
	url: `https://github.com/me/${ name }`,
	description: "",
	language: "JavaScript",
	topics: [],
	stars: 0,
	archived: false,
	fork: false,
	defaultBranch: "main",
	pushedAt: "2026-01-02T00:00:00Z",
	homepage: "",
	...extra
} );

describe( "projects overview", () => {
	it( "writes one line per repository with its facts", () => {
		const line = repoLine( repo( "tool", { description: "A tool", topics: [ "cli" ], stars: 1, archived: true } ) );
		assert.equal( line, "- [tool](https://github.com/me/tool): A tool (topics: cli; 1 star; last updated 2026-01; archived)" );
	} );

	it( "groups by language, biggest group first", () => {
		const groups = buildOverview( [ repo( "a" ), repo( "b", { language: "Go" } ), repo( "c" ) ], "Me" );
		assert.deepEqual( groups.map( g => g.language ), [ "JavaScript", "Go" ] );
		assert.match( groups[0].markdown, /^## Me's JavaScript projects on GitHub \(2\)/ );
	} );
} );

describe( "thin repositories", () => {
	it( "treats a missing or short README as thin", () => {
		assert.ok( isThin( null ) );
		assert.ok( isThin( "# tool" ) );
		assert.ok( !isThin( "x".repeat( 600 ) ) );
	} );

	it( "picks a manifest and an entry point", () => {
		assert.deepEqual( pickFiles( [ "README.md", "src/index.js", "package.json", "test/a.js" ] ), [ "package.json", "src/index.js" ] );
	} );
} );

describe( "GitHub chunks", () => {
	const raw = ( name, extra = {} ) => ( {
		name,
		full_name: `me/${ name }`,
		html_url: `https://github.com/me/${ name }`,
		description: null,
		language: "JavaScript",
		topics: [],
		stargazers_count: 0,
		archived: false,
		fork: false,
		default_branch: "main",
		pushed_at: "2026-01-02T00:00:00Z",
		...extra
	} );
	const readmes = { "me/me": "# Hi, I'm Me\n\nI build things.", "me/full": `# Full\n\n${ words( 200 ) }`, "me/thin": "# thin" };
	const github = {
		user: async () => ( { name: "Me" } ),
		listRepos: async () => [ raw( "me" ), raw( "full" ), raw( "thin" ), raw( "forked", { fork: true } ) ],
		readme: async name => readmes[name] ?? null,
		tree: async () => [ "package.json", "index.js" ],
		file: async ( _, path ) => `contents of ${ path }`
	};

	it( "skips forks, summarizes thin repositories and builds the overview", async () => {
		const calls = [];
		const summarize = async ( r, sources ) => {
			calls.push( [ r.fullName, Object.keys( sources.files ) ] );
			return { text: "It does a thing.", usage: { input_tokens: 10, output_tokens: 5 } };
		};
		const { chunks, pending, usage, repoCount } = await githubChunks( { github, user: "me", summarize } );
		assert.equal( repoCount, 2 );
		assert.deepEqual( pending, [] );
		assert.deepEqual( calls, [ [ "me/thin", [ "package.json", "index.js" ] ] ] );
		assert.equal( usage.calls, 1 );

		const kinds = chunks.map( c => c.kind );
		assert.ok( kinds.includes( "profile" ) && kinds.includes( "projects" ) );
		const summary = chunks.find( c => c.generated );
		assert.equal( summary._id, "https://github.com/me/thin#summary" );
		assert.match( summary.text, /It does a thing\./ );
		assert.ok( !chunks.some( c => c.url.includes( "forked" ) ) );
	} );

	it( "reuses a summary when the repository hasn't changed", async () => {
		const previousSummaries = new Map( [ [ "me/thin", { pushedAt: "2026-01-02T00:00:00Z", summary: "Saved summary.", summaryVersion: SUMMARY_VERSION } ] ] );
		const summarize = async () => assert.fail( "should not summarize" );
		const { chunks } = await githubChunks( { github, user: "me", summarize, previousSummaries } );
		const reused = chunks.find( c => c.generated );
		assert.equal( reused.summary, "Saved summary." );
		assert.match( reused.text, /files:\n\nSaved summary\.$/ );
	} );

	it( "reports thin repositories as pending without a summarizer", async () => {
		const { pending } = await githubChunks( { github, user: "me" } );
		assert.deepEqual( pending, [ "me/thin" ] );
	} );
} );

describe( "chunk edge cases", () => {
	it( "splits a long list with no blank lines", () => {
		const list = Array.from( { length: 400 }, ( _, i ) => `- item ${ i } ${ words( 5 ) }` ).join( "\n" );
		const chunks = chunkMarkdown( `# List\n\n${ list }` );
		assert.ok( chunks.length > 1 );
		for ( const c of chunks ) assert.ok( c.body.length / 4 <= 800 * 1.25 );
	} );

	it( "folds a tiny closing section into the chunk before it", () => {
		const chunks = chunkMarkdown( `# Post\n\n${ words( 300 ) }\n\n## Thanks\n\nThanks for reading!` );
		assert.equal( chunks.length, 1 );
	} );
} );

describe( "images", () => {
	it( "keeps alt text and collapses galleries", () => {
		const gallery = Array.from( { length: 3 }, ( _, i ) => `[![avatar](https://x.dev/${ i }.jpg)](https://x.dev/${ i }.jpg)` ).join( " " );
		assert.equal( describeImages( `Look: ${ gallery }` ), "Look: (Images: avatar, 3 of them)" );
		assert.equal( describeImages( "A ![diagram of the flow](a.png) here" ), "A (Image: diagram of the flow) here" );
		assert.equal( describeImages( "Gone ![](a.png)" ), "Gone " );
	} );
} );

describe( "failure handling", () => {
	const llms = "## Blog Posts\n\n- [A](https://x.dev/a/index.md)\n- [B](https://x.dev/b/index.md)";
	const fakeFetch = status => async ( url ) => {
		if ( url.endsWith( "llms.txt" ) ) return new Response( llms );
		if ( url.includes( "/b/" ) ) return new Response( "", { status } );
		return new Response( "# A\n\nText" );
	};

	it( "skips a page that's gone", async () => {
		const pages = await fetchSite( "https://x.dev", { fetchImpl: fakeFetch( 404 ) } );
		assert.deepEqual( pages.map( p => p.url ), [ "https://x.dev/a/" ] );
	} );

	it( "stops on a server error instead of deleting the page", async () => {
		await assert.rejects( fetchSite( "https://x.dev", { fetchImpl: fakeFetch( 503 ) } ), /503/ );
	} );

	it( "keeps C, C# and C++ apart", () => {
		assert.deepEqual( [ "C", "C#", "C++" ].map( languageSlug ), [ "c", "csharp", "cplusplus" ] );
	} );

	it( "refuses chunks that share an _id", () => {
		assert.throws( () => diffChunks( [], [ { _id: "a", hash: "1" }, { _id: "a", hash: "2" } ] ), /share the _id a/ );
	} );
} );
