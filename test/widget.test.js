import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

// The widget runs in a browser. These tests give it just enough of a DOM to build nodes,
// then print them as HTML.
class FakeNode {
	constructor( tag ) {
		this.tag = tag;
		this.children = [];
		this.attrs = {};
	}

	get tagName() {
		return this.tag.toUpperCase();
	}

	append( ...nodes ) {
		for ( const node of nodes ) {
			if ( node == null ) continue;
			if ( node.tag === "#fragment" ) this.children.push( ...node.children );
			else this.children.push( typeof node === "string" ? { tag: "#text", text: node } : node );
		}
	}

	setAttribute( name, value ) {
		this.attrs[name] = value;
	}

	set className( value ) {
		this.attrs.class = value;
	}

	set textContent( text ) {
		this.children = [ { tag: "#text", text } ];
	}
}

function html( node ) {
	if ( node.tag === "#text" ) return node.text;
	const inner = node.children.map( html ).join( "" );
	if ( node.tag === "#fragment" ) return inner;
	// The widget sets target and rel as properties
	const all = { ...node.attrs, ...( node.target && { target: node.target, rel: node.rel } ) };
	const attrs = Object.entries( all ).map( ( [ k, v ] ) => ` ${ k }="${ v }"` ).join( "" );
	return `<${ node.tag }${ attrs }>${ inner }</${ node.tag }>`;
}

let renderMarkdown, testMode;

before( async () => {
	globalThis.document = {
		createElement: tag => new FakeNode( tag ),
		createDocumentFragment: () => new FakeNode( "#fragment" ),
		createTextNode: text => ( { tag: "#text", text } )
	};
	globalThis.location = { href: "https://site.test/", origin: "https://site.test" };
	( { renderMarkdown, testMode } = await import( "../widget/agent.js" ) );
} );

const render = markdown => html( renderMarkdown( markdown ) );

describe( "renderMarkdown", () => {
	it( "renders formatting inside link text", () => {
		assert.equal(
			render( "They're in [*The Illustrated Book of Dad Jokes*](https://site.test/dad-jokes/)." ),
			"<p>They're in <a href=\"https://site.test/dad-jokes/\"><em>The Illustrated Book of Dad Jokes</em></a>.</p>"
		);
	} );

	it( "renders italic, bold, and code", () => {
		assert.equal(
			render( "*Start*, an _under_ one, (*paren*), **bold**, and `*code*`" ),
			"<p><em>Start</em>, an <em>under</em> one, (<em>paren</em>), <strong>bold</strong>, and <code>*code*</code></p>"
		);
	} );

	it( "leaves asterisks and underscores inside words alone", () => {
		assert.equal( render( "snake_case_name, 2*3*4, and a lone * star" ), "<p>snake_case_name, 2*3*4, and a lone * star</p>" );
	} );

	it( "opens links to other sites in a new tab", () => {
		const out = render( "[Docs](https://example.com/docs)" );
		assert.match( out, /target="_blank"/ );
		assert.match( out, /rel="noopener"/ );
	} );

	it( "turns a link that isn't http(s) into plain text", () => {
		assert.equal( render( "[Click](javascript:alert(1))" ), "<p>Click)</p>" );
	} );

	it( "renders what the tools write: quest choices as a list, a draft as a quote", () => {
		assert.equal(
			render( "**Question 1 of 3:** How soon?\n\n- **A.** Within 48 hours\n- **B.** Within 2 weeks\n\nReply with a letter." ),
			"<p><strong>Question 1 of 3:</strong> How soon?</p><ul><li><strong>A.</strong> Within 48 hours</li><li><strong>B.</strong> Within 2 weeks</li></ul><p>Reply with a letter.</p>"
		);
		assert.equal(
			render( "Here's your message:\n\n> Loved your talk!\n> Thanks, Sam\n\nSend it? Reply **yes** or **no**." ),
			"<p>Here's your message:</p><blockquote><p>Loved your talk! Thanks, Sam</p></blockquote><p>Send it? Reply <strong>yes</strong> or <strong>no</strong>.</p>"
		);
	} );

	it( "renders lists and code blocks", () => {
		assert.equal(
			render( "- *first*\n- second\n\n```\nnpm test\n```" ),
			"<ul><li><em>first</em></li><li>second</li></ul><pre><code>npm test</code></pre>"
		);
	} );
} );

describe( "test mode", () => {
	const settings = { testParam: "agent-test", storageKey: "site-agent" };
	const memory = () => {
		const items = new Map();
		return { getItem: k => items.get( k ) ?? null, setItem: ( k, v ) => items.set( k, v ), removeItem: k => items.delete( k ) };
	};

	it( "turns on with ?agent-test, stays on across pages, and turns off with ?agent-test=off", () => {
		const storage = memory();
		assert.equal( testMode( settings, { search: "", storage } ), false );
		assert.equal( testMode( settings, { search: "?agent-test", storage } ), true );
		assert.equal( testMode( settings, { search: "?utm_source=x", storage } ), true );
		assert.equal( testMode( settings, { search: "?agent-test=off", storage } ), false );
		assert.equal( testMode( settings, { search: "", storage } ), false );
	} );

	it( "is off without storage, or with testParam set to null", () => {
		const denied = () => {
			throw new Error( "denied" );
		};
		const broken = { getItem: denied, setItem: denied };
		assert.equal( testMode( settings, { search: "?agent-test", storage: broken } ), false );
		assert.equal( testMode( { ...settings, testParam: null }, { search: "?agent-test", storage: memory() } ), false );
	} );
} );
