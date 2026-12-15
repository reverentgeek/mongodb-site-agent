// The chat panel for the site agent: plain browser JavaScript, no framework and no build
// step required. It talks to the ask endpoint (src/ask.js, for example as a Netlify
// Function), which streams newline-delimited JSON events: { type: "sources" },
// { type: "text" } (many), then { type: "done" } or { type: "error" }.
//
//   import { createSiteAgent } from "mongodb-site-agent/widget";
//   // and load mongodb-site-agent/widget/agent.css however your site loads CSS
//   const agent = createSiteAgent( { launcher: document.querySelector( "#ask" ) } );
//   agent.open();
//
// Model output is never inserted as HTML: renderMarkdown() builds DOM nodes for a small
// Markdown subset (paragraphs, lists, code, bold, italic, links), and links must be http(s).
//
// Drawings are optional. Pass SVG markup (your own, trusted) in `art`, and each answer
// gets a figure beside it, like a comic strip: `ok` with answers, `thinking` while one is
// on its way, `shrug` for questions it won't answer and for errors. Two more, if you have
// them: `searching` while the site is searched (until the response starts), and `working`
// while a tool runs (the server's "status" event). `thinkingText` and
// `thinkingDots` replace the plain "Thinking" and "…" indicators. SVGs drawn with
// currentColor inherit the panel's ink color, and elements with the classes agent-dot-1,
// agent-dot-2 and agent-dot-3 pulse.

const DEFAULTS = {
	endpoint: "/api/ask",
	turnstileSiteKey: "",
	suggestions: [],
	title: "Ask about this site",
	subtitle: "",
	greeting: "Hi! I can answer questions about this site.",
	suggestionsLabel: "Try one of these, or ask your own:",
	note: "An AI writes these answers from this site's pages, so check the links.",
	placeholder: "Ask a question",
	headerImage: "",
	art: {},
	storageKey: "site-agent",
	testParam: "agent-test",
	testNote: "Test mode: questions from this browser are marked as tests in the log.",
	maxLength: 500,
	launcher: null,
	container: null,
	errors: {}
};

const ERRORS = {
	404: "The assistant isn't available on this copy of the site.",
	429: "That's a lot of questions in a row. Give it a minute and try again.",
	failed: "The assistant didn't answer. Try again in a moment.",
	verify: "The check that you're a person didn't finish. Reload the page and try again."
};

/**
 * Builds the panel (hidden) and returns `{ open, close, toggle, panel }`.
 * `launcher` is the button that opens it: it gets aria-expanded and an `is-open` class,
 * and focus returns to it on close.
 */
export function createSiteAgent( options = {} ) {
	const settings = { ...DEFAULTS, ...options };
	const art = settings.art || {};
	const errors = { ...ERRORS, ...settings.errors };
	const { launcher, turnstileSiteKey: siteKey, maxLength } = settings;

	// --- Saved state: the session id and transcript survive moving between pages -------------

	function load() {
		try {
			const saved = JSON.parse( sessionStorage.getItem( settings.storageKey ) );
			if ( saved?.sessionId && Array.isArray( saved.messages ) ) return saved;
		} catch {
			// no storage, or something unreadable: start fresh
		}
		return { sessionId: crypto.randomUUID(), messages: [] };
	}

	const state = load();
	const test = testMode( settings );

	function save() {
		try {
			sessionStorage.setItem( settings.storageKey, JSON.stringify( state ) );
		} catch {
			// private mode or full: the chat still works, it just won't survive a page change
		}
	}

	// --- Turnstile (only with a site key) -------------------------------------------------------

	let turnstileReady = null;
	let widgetId = null;
	let token = "";
	let tokenWaiters = [];

	function settleWaiters( settle ) {
		tokenWaiters.forEach( settle );
		tokenWaiters = [];
	}

	function loadTurnstile( container ) {
		if ( !siteKey ) return Promise.resolve();
		if ( turnstileReady ) return turnstileReady;
		turnstileReady = new Promise( ( resolve, reject ) => {
			const script = el( "script", { src: "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", async: "" } );
			script.onload = () => {
				widgetId = window.turnstile.render( container, {
					sitekey: siteKey,
					appearance: "interaction-only",
					size: "flexible",
					callback( value ) {
						token = value;
						settleWaiters( waiter => waiter.resolve( value ) );
					},
					"expired-callback"() {
						token = "";
					},
					// Turnstile retries on its own; a question waiting on it gets an answer now.
					// Returning true marks the error handled, so it isn't thrown on the page.
					"error-callback"() {
						settleWaiters( waiter => waiter.reject( new Error( errors.verify ) ) );
						return true;
					}
				} );
				resolve();
			};
			script.onerror = () => reject( new Error( errors.verify ) );
			document.head.append( script );
		} );
		return turnstileReady;
	}

	/** A fresh Turnstile token (each is good for one question), or "" without a site key. */
	async function nextToken() {
		if ( !siteKey ) return "";
		await turnstileReady;
		if ( token ) {
			const value = token;
			token = "";
			window.turnstile.reset( widgetId ); // start on the next one
			return value;
		}
		// Usually a second or two, and invisible. Give up after 20 seconds rather than wait forever.
		const value = await new Promise( ( resolve, reject ) => {
			const waiter = { resolve, reject };
			tokenWaiters.push( waiter );
			setTimeout( () => {
				tokenWaiters = tokenWaiters.filter( w => w !== waiter );
				reject( new Error( errors.verify ) );
			}, 20000 );
		} );
		token = "";
		window.turnstile.reset( widgetId );
		return value;
	}

	// --- The panel ------------------------------------------------------------------------------

	const close = el( "button", { type: "button", class: "agent-close", "aria-label": "Close" }, "×" );
	const log = el( "div", { class: "agent-log", role: "log", "aria-live": "polite", "aria-label": "Conversation" } );
	const input = el( "textarea", {
		id: "agent-input",
		class: "agent-input",
		rows: "1",
		maxlength: String( maxLength ),
		placeholder: settings.placeholder,
		autocomplete: "off"
	} );
	const send = el( "button", { type: "submit", class: "agent-send" }, "Ask" );
	const label = el( "label", { for: "agent-input", class: "agent-visually-hidden", text: "Your question" } );
	const form = el( "form", { class: "agent-form" }, label, input, send );
	const turnstileBox = el( "div", { class: "agent-turnstile" } );
	const sticker = settings.headerImage && el( "img", { class: "agent-head-sticker", src: settings.headerImage, alt: "", width: "72", height: "72" } );
	const title = el( "h2", { id: "agent-title", class: "agent-title", text: settings.title } );
	const subtitle = settings.subtitle && el( "p", { class: "agent-subtitle", text: settings.subtitle } );
	const heading = el( "div", {}, title, subtitle );
	const noteText = [ settings.note, test && settings.testNote ].filter( Boolean ).join( " " );
	const note = noteText && el( "p", { class: "agent-note", text: noteText } );
	const head = el( "header", { class: `agent-head${ sticker ? "" : " agent-head-plain" }` }, sticker, heading, close );
	const panel = el( "section", {
		id: "agent-panel",
		class: "agent-panel",
		role: "dialog",
		"aria-modal": "false",
		"aria-labelledby": "agent-title",
		hidden: ""
	} );
	panel.append( head, log, form, turnstileBox );
	if ( note ) panel.append( note );
	( settings.container || document.body ).append( panel );

	/** One of the drawings. innerHTML is safe here: the markup is the site's own, not the model's. */
	function drawing( svg, className ) {
		const node = el( "span", { class: className, "aria-hidden": "true" } );
		node.innerHTML = svg;
		return node;
	}

	/** A bot message, with a drawing beside it (under the bubble's tail) when there is one. */
	function turn( pose, bubble ) {
		return el( "div", { class: "agent-turn" }, pose && drawing( pose, "agent-figure" ), bubble );
	}

	function intro() {
		const greeting = el( "div", { class: "agent-msg agent-msg-bot" }, el( "p", { text: settings.greeting } ) );
		if ( !settings.suggestions.length ) return el( "div", { class: "agent-intro" }, turn( art.ok, greeting ) );
		greeting.append( el( "p", { text: settings.suggestionsLabel } ) );
		const list = el( "ul", { class: "agent-suggestions" } );
		for ( const question of settings.suggestions ) {
			const button = el( "button", { type: "button", class: "agent-suggestion", text: question } );
			button.addEventListener( "click", () => ask( question ) );
			list.append( el( "li", {}, button ) );
		}
		return el( "div", { class: "agent-intro" }, turn( art.ok, greeting ), list );
	}

	function sourcesList( sources ) {
		if ( !sources?.length ) return null;
		const list = el( "ul" );
		for ( const source of sources ) list.append( el( "li", {}, link( source.title || source.url, source.url ) ) );
		return el( "div", { class: "agent-sources" }, document.createTextNode( "Sources" ), list );
	}

	function messageNode( message ) {
		if ( message.role === "user" ) return el( "div", { class: "agent-msg agent-msg-user", text: message.text } );
		const node = el( "div", { class: `agent-msg agent-msg-bot${ message.error ? " agent-msg-error" : "" }` } );
		node.append( renderMarkdown( message.text ) );
		const sources = sourcesList( message.sources );
		if ( sources ) node.append( sources );
		return turn( message.gated || message.error ? art.shrug || art.ok : art.ok, node );
	}

	function renderLog() {
		log.replaceChildren( ...( state.messages.length ? state.messages.map( messageNode ) : [ intro() ] ) );
		log.scrollTop = log.scrollHeight;
	}

	function thinking() {
		const indicator = art.thinkingText ? drawing( art.thinkingText, "agent-thinking-text" ) : el( "p", { class: "agent-thinking-plain", text: "Thinking…" } );
		return el( "div", { class: "agent-msg agent-msg-bot is-thinking", "aria-label": "Thinking" }, indicator );
	}

	function writing() {
		return art.thinkingDots ? drawing( art.thinkingDots, "agent-writing" ) : el( "span", { class: "agent-writing agent-writing-plain", "aria-hidden": "true", text: "…" } );
	}

	let busy = false;

	async function ask( question ) {
		question = question.trim().slice( 0, maxLength );
		if ( !question || busy ) return;
		busy = true;
		send.disabled = true;
		input.value = "";
		resize();

		if ( !state.messages.length ) log.replaceChildren();
		state.messages.push( { role: "user", text: question } );
		const asked = messageNode( state.messages.at( -1 ) );
		const bubble = thinking();
		// Searching until the response starts (the server searches before it streams)
		const reply = turn( art.searching || art.thinking || art.ok, bubble );
		const pose = ( svg ) => {
			if ( svg && reply.firstChild?.classList?.contains( "agent-figure" ) ) reply.firstChild.replaceWith( drawing( svg, "agent-figure" ) );
		};
		log.append( asked, reply );
		// Follow the answer as it grows, but never past the question: a long answer is read
		// from its start.
		const follow = () => {
			log.scrollTop = Math.min( log.scrollHeight - log.clientHeight, asked.offsetTop - 12 );
		};
		follow();
		log.setAttribute( "aria-busy", "true" );

		const answer = { role: "bot", text: "", sources: [] };
		let pending = false;
		const paint = () => {
			pending = false;
			if ( bubble.classList.contains( "is-thinking" ) ) {
				// The first words: from thinking to talking
				bubble.className = "agent-msg agent-msg-bot";
				bubble.removeAttribute( "aria-label" );
				pose( art.thinking || art.searching || art.working ? art.ok : null );
			}
			// The dots say more is coming, until the answer is done
			bubble.replaceChildren( renderMarkdown( answer.text ), writing() );
			follow();
		};

		try {
			const response = await fetch( settings.endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify( { question, sessionId: state.sessionId, token: await nextToken(), ...( test ? { test: true } : {} ) } )
			} );
			if ( !response.ok ) {
				const body = await response.json().catch( () => ( {} ) );
				// The server's own errors have a code ("daily-limit"); a host's don't (its per-minute 429)
				throw new Error( ( body.code && errors[body.code] ) || ( body.code && body.error ) || errors[response.status] || body.error || errors.failed );
			}

			if ( bubble.classList.contains( "is-thinking" ) && art.searching ) pose( art.thinking || art.ok ); // found; now writing

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for ( ;; ) {
				const { value, done } = await reader.read();
				if ( done ) break;
				buffer += decoder.decode( value, { stream: true } );
				let newline;
				while ( ( newline = buffer.indexOf( "\n" ) ) >= 0 ) {
					const event = JSON.parse( buffer.slice( 0, newline ) );
					buffer = buffer.slice( newline + 1 );
					if ( event.type === "sources" ) answer.sources = event.sources;
					else if ( event.type === "status" && event.status === "working" ) pose( art.working ); // a tool is running
					else if ( event.type === "text" ) {
						answer.text += event.text;
						if ( !pending ) {
							pending = true;
							requestAnimationFrame( paint );
						}
					} else if ( event.type === "error" ) throw new Error( event.message );
					else if ( event.type === "done" && event.gated ) {
						answer.sources = [];
						answer.gated = true;
					}
				}
			}
		} catch ( err ) {
			answer.text = err.message || errors.failed;
			answer.error = true;
			answer.sources = [];
		}

		state.messages.push( answer );
		save();
		reply.replaceWith( messageNode( answer ) );
		follow();
		log.setAttribute( "aria-busy", "false" );
		busy = false;
		send.disabled = false;
		input.focus();
	}

	function resize() {
		input.style.height = "auto";
		input.style.height = `${ Math.min( input.scrollHeight, 128 ) }px`;
	}

	form.addEventListener( "submit", ( e ) => {
		e.preventDefault();
		ask( input.value );
	} );
	input.addEventListener( "input", resize );
	input.addEventListener( "keydown", ( e ) => {
		// Enter asks; Shift+Enter adds a line
		if ( e.key === "Enter" && !e.shiftKey && !e.isComposing ) {
			e.preventDefault();
			form.requestSubmit();
		}
	} );

	// --- Opening and closing --------------------------------------------------------------------

	function open() {
		if ( !panel.hidden ) return;
		renderLog();
		panel.hidden = false;
		panel.classList.add( "is-opening" );
		panel.addEventListener( "animationend", () => panel.classList.remove( "is-opening" ), { once: true } );
		launcher?.setAttribute( "aria-expanded", "true" );
		launcher?.classList.add( "is-open" );
		loadTurnstile( turnstileBox ).catch( () => {} );
		input.focus();
	}

	function hide() {
		if ( panel.hidden ) return;
		panel.hidden = true;
		launcher?.setAttribute( "aria-expanded", "false" );
		launcher?.classList.remove( "is-open" );
		launcher?.focus();
	}

	close.addEventListener( "click", hide );
	document.addEventListener( "keydown", ( e ) => {
		if ( e.key === "Escape" && !panel.hidden ) hide();
	} );

	return { open, close: hide, toggle: () => ( panel.hidden ? open() : hide() ), panel };
}

// --- Small DOM helpers ---------------------------------------------------------------------

function el( tag, attrs = {}, ...children ) {
	const node = document.createElement( tag );
	for ( const [ key, value ] of Object.entries( attrs ) ) {
		if ( key === "class" ) node.className = value;
		else if ( key === "text" ) node.textContent = value;
		else node.setAttribute( key, value );
	}
	for ( const child of children ) if ( child ) node.append( child );
	return node;
}

/**
 * Test mode, for the site's owner: open any page with `?agent-test` (the `testParam` option)
 * once, and this browser's questions are sent with `test: true` until a page is opened with
 * `?agent-test=off`. The server logs them with `test: true`, so usage reports can leave them
 * out. It's kept in localStorage, so it lasts across visits, networks and IP addresses.
 * Anyone can turn it on, but all it does is mark their own questions.
 */
export function testMode( { testParam, storageKey }, { search = globalThis.location?.search ?? "", storage = globalThis.localStorage } = {} ) {
	if ( !testParam ) return false;
	const key = `${ storageKey }-test`;
	try {
		const value = new URLSearchParams( search ).get( testParam );
		if ( value !== null ) {
			if ( [ "off", "0", "false", "no" ].includes( value.toLowerCase() ) ) storage.removeItem( key );
			else storage.setItem( key, "1" );
		}
		return storage.getItem( key ) === "1";
	} catch {
		return false; // no storage: test mode needs it
	}
}

function safeUrl( href ) {
	try {
		const url = new URL( href, location.href );
		return url.protocol === "https:" || url.protocol === "http:" ? url : null;
	} catch {
		return null;
	}
}

/** A link to an http(s) URL, or just its content for anything else. `content` is text or nodes. */
function link( content, href ) {
	const url = safeUrl( href );
	const body = typeof content === "string" ? document.createTextNode( content ) : content;
	if ( !url ) return body;
	const a = el( "a", { href: url.href }, body );
	if ( url.origin !== location.origin ) {
		a.target = "_blank";
		a.rel = "noopener";
	}
	return a;
}

// --- A small, safe Markdown renderer --------------------------------------------------------

// Code, **bold**, [links](https://...), then *italic* or _italic_. Bold, italic, and link
// text can hold the others (a link to *A Book Title*), so they're rendered recursively.
// An asterisk or underscore inside a word (snake_case, 2*3*4) isn't emphasis. The character
// before an emphasis is captured instead of checked with a lookbehind, which older Safari
// can't parse.
const INLINE = /(`[^`\n]+`)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(^|[^\w*])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?![\w*])|(^|\W)_([^_\s](?:[^_\n]*[^_\s])?)_(?!\w)/g;

function inline( text ) {
	const fragment = document.createDocumentFragment();
	let last = 0;
	for ( const match of text.matchAll( INLINE ) ) {
		fragment.append( text.slice( last, match.index ) );
		const [ , code, bold, linkText, href, starBefore, starItalic, underscoreBefore, underscoreItalic ] = match;
		if ( code ) fragment.append( el( "code", { text: code.slice( 1, -1 ) } ) );
		else if ( bold ) fragment.append( el( "strong", {}, inline( bold ) ) );
		else if ( linkText ) fragment.append( link( inline( linkText ), href ) );
		else fragment.append( starBefore ?? underscoreBefore ?? "", el( "em", {}, inline( starItalic ?? underscoreItalic ) ) );
		last = match.index + match[0].length;
	}
	fragment.append( text.slice( last ) );
	return fragment;
}

export function renderMarkdown( markdown ) {
	const fragment = document.createDocumentFragment();
	const lines = markdown.split( "\n" );
	let paragraph = [];
	let list = null;

	const flushParagraph = () => {
		if ( paragraph.length ) fragment.append( el( "p", {}, inline( paragraph.join( " " ) ) ) );
		paragraph = [];
	};
	const flushList = () => {
		if ( list ) fragment.append( list );
		list = null;
	};

	for ( let i = 0; i < lines.length; i++ ) {
		const line = lines[i];
		const trimmed = line.trim();
		if ( trimmed.startsWith( "```" ) ) {
			flushParagraph();
			flushList();
			const code = [];
			while ( ++i < lines.length && !lines[i].trim().startsWith( "```" ) ) code.push( lines[i].replace( /^ {0,4}/, "" ) );
			fragment.append( el( "pre", {}, el( "code", { text: code.join( "\n" ) } ) ) );
			continue;
		}
		if ( trimmed.startsWith( ">" ) ) {
			// A quote (like a message draft): its lines, without the ">", rendered inside
			flushParagraph();
			flushList();
			const quote = [];
			for ( ; i < lines.length && lines[i].trim().startsWith( ">" ); i++ ) quote.push( lines[i].trim().replace( /^>\s?/, "" ) );
			i--;
			const blockquote = el( "blockquote" );
			blockquote.append( renderMarkdown( quote.join( "\n" ) ) );
			fragment.append( blockquote );
			continue;
		}
		const bullet = trimmed.match( /^[-*]\s+(.*)$/ );
		const numbered = trimmed.match( /^(\d+)\.\s+(.*)$/ );
		if ( bullet || numbered ) {
			flushParagraph();
			const tag = bullet ? "UL" : "OL";
			if ( !list || list.tagName !== tag ) {
				flushList();
				list = el( tag.toLowerCase() );
				if ( numbered && numbered[1] !== "1" ) list.start = Number( numbered[1] );
			}
			list.append( el( "li", {}, inline( bullet ? bullet[1] : numbered[2] ) ) );
			continue;
		}
		if ( !trimmed ) {
			flushParagraph();
			flushList();
			continue;
		}
		flushList();
		paragraph.push( trimmed.replace( /^#{1,6}\s+/, "" ) );
	}
	flushParagraph();
	flushList();
	return fragment;
}
