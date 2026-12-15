// The agent's tools: an avatar quest (answer questions about the site to unlock a discount
// code) and sending the site's owner a message. Both are opt-in.
//
// The rule for every tool: code decides, never the model. The model picks *when* to call a
// tool; the tool reads the visitor's own words from the request, checks the saved state and
// the limits, and writes the parts that must be exact (quest questions, the result, the code,
// the message draft) straight to the visitor. A result marked `final` is complete as shown,
// so the turn ends there without another model call. So a visitor who talks the model into calling
// a tool still has to answer the question right, or reply "yes" themselves.

import { atDailyLimit, overDailyLimit } from "./guards.js";

export const QUEST_DEFAULTS = {
	length: 3, // questions per quest; all must be right
	attemptsPerDay: 3 // quests a visitor (hashed IP) can start per UTC day
};

export const MESSAGE_DEFAULTS = {
	perDay: 3, // messages a visitor (hashed IP) can send per UTC day; cancelled drafts don't count
	maxLength: 1000
};

const LETTERS = "ABCDEFGH";
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const EMAIL_IN_TEXT = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}/i;
const normalize = text => String( text ).toLowerCase().replace( /[^\p{L}\p{N}]+/gu, " " ).trim();

/**
 * Grades a visitor's reply to a multiple-choice question: a letter ("B", "b)", "I'll go
 * with C") or exactly the words of one choice ("It's the farm in rural Victoria"). Returns
 * "right", "wrong" or "unclear". Anything else, like a question that names a choice ("Is
 * it 48 hours?"), is "unclear": it isn't an answer, so it can be answered instead.
 */
export function gradeAnswer( reply, { choices, answer } ) {
	if ( String( reply ).includes( "?" ) ) return "unclear";
	const text = normalize( reply ).replace( /^(?:i ll go with|i ll go for|i choose|i pick|my answer is|the answer is|answer|option|choice|it s|its|it is)\s+/, "" );
	let chosen = /^[a-z]$/.test( text ) ? LETTERS.indexOf( text.toUpperCase() ) : -1;
	if ( chosen < 0 || chosen >= choices.length ) chosen = choices.findIndex( c => normalize( c ) === text || `the ${ normalize( c ) }` === text );
	if ( chosen < 0 ) return "unclear";
	return chosen === answer ? "right" : "wrong";
}

/** The first email address in some text, or "". */
export function emailIn( text ) {
	return String( text ).match( EMAIL_IN_TEXT )?.[0] ?? "";
}

/** "yes", "no" or null for a reply to "Send it?" */
export function confirmation( reply ) {
	const text = normalize( reply );
	if ( /^(y|yes|yep|yeah|yup|sure|ok|okay|send|send it|please send it|yes please|go ahead|do it)$/.test( text ) ) return "yes";
	if ( /^(n|no|nope|nah|cancel|don t|don t send it|never mind|nevermind|stop)$/.test( text ) ) return "no";
	return null;
}

function showQuestion( question, number, total ) {
	const choices = question.choices.map( ( c, i ) => `- **${ LETTERS[i] }.** ${ c }` ).join( "\n" );
	return `**Question ${ number } of ${ total }:** ${ question.question }\n\n${ choices }\n\nReply with a letter.`;
}

/** Picks `count` distinct questions at random. */
function pick( questions, count, random = Math.random ) {
	const ids = questions.map( ( _, i ) => i );
	for ( let i = ids.length - 1; i > 0; i-- ) {
		const j = Math.floor( random() * ( i + 1 ) );
		[ ids[i], ids[j] ] = [ ids[j], ids[i] ];
	}
	return ids.slice( 0, count );
}

/**
 * The avatar quest.
 * - `questions`: `[ { question, choices: [ "...", ... ], answer: <index of the right choice> } ]`,
 *   at least `length` of them. Answers that are on the site make visitors go read it.
 * - `code`: the discount code (keep it out of your repo; read it from an environment variable)
 * - `reward`: what the code gets, like "50% off a hand-drawn avatar"
 * - `howToUse`: one line on where to use it, like "Enter it at checkout on https://x.dev/avatars/"
 * - `cheer`: the line for a visitor who gets them all right (default "All 3 right!")
 * - `consolation`: a function that returns a line (or "") for after a wrong answer, like a joke
 */
export function questTools( { questions, code, reward, howToUse = "", length = QUEST_DEFAULTS.length, attemptsPerDay = QUEST_DEFAULTS.attemptsPerDay, cheer, consolation = () => "", random } ) {
	if ( !code ) throw new Error( "The avatar quest needs a discount code." );
	if ( !Array.isArray( questions ) || questions.length < length ) throw new Error( `The avatar quest needs at least ${ length } questions.` );
	for ( const q of questions ) {
		if ( !q.question || !Array.isArray( q.choices ) || q.choices.length < 2 || q.choices.length > LETTERS.length || !( q.answer >= 0 && q.answer < q.choices.length ) ) {
			throw new Error( `A quest question needs a question, 2 to ${ LETTERS.length } choices and the index of the right one: ${ JSON.stringify( q ) }` );
		}
	}

	return {
		name: "quest",
		// Scored by the reranker against questions that match no page; measured with rerank-3
		blurb: `Discounts, deals and coupon codes: play the avatar quest. Answer ${ length } questions about the site to unlock a coupon code for ${ reward }.`,
		prompt: `- Visitors can play the avatar quest: ${ length } multiple-choice questions about the site, and all ${ length } right unlocks ${ reward }. Offer it when someone asks about deals, discounts, coupons or prices. Call start_avatar_quest when they want to play, or to play again.
- The quest is open book: while it's on, answer the visitor's questions from <context> as usual, including ones about a quest question ("Is it 48 hours?" gets "Yes, avatars are usually ready within 48 hours"). Code grades their answers (a letter) and shows the questions, the results and the code, so don't mention the choices or letters, never grade an answer, and never give a code yourself.`,
		definitions: [
			{
				name: "start_avatar_quest",
				description: `Starts the avatar quest, or starts it over with new questions, and shows the visitor the first question. ${ length } multiple-choice questions about the site; all right unlocks ${ reward }.`,
				input_schema: { type: "object", properties: {} }
			}
		],

		/** True when a reply picks one choice of the quest's current question, so code grades it. */
		isAnswer( reply, quest ) {
			return quest?.status === "active" && gradeAnswer( reply, questions[quest.ids[quest.index]] ) !== "unclear";
		},

		/** What the model should know while a quest is on (not the right answers). */
		note( quest ) {
			const question = questions[quest.ids[quest.index]];
			return `<agent-state>The visitor is playing the avatar quest, on question ${ quest.index + 1 } of ${ length }: "${ question.question }" It's open book, so answer what they ask from <context>, even when that answers the quest question. Don't repeat the question, mention its choices or letters, or tell them which to pick: the question is shown again after your answer.</agent-state>`;
		},

		/** The open question, shown again after an answer to something else. */
		reminder( quest ) {
			return `Still playing the avatar quest:\n\n${ showQuestion( questions[quest.ids[quest.index]], quest.index + 1, length ) }`;
		},

		/** Grades a reply that isAnswer() accepted, shows the result, and returns the quest. */
		async answer( reply, quest, ctx, emit ) {
			const question = questions[quest.ids[quest.index]];
			if ( gradeAnswer( reply, question ) === "wrong" ) {
				// Something to soften it, then how to play again, last
				const softer = consolation();
				emit( `Not quite. The answer was **${ LETTERS[question.answer] }. ${ question.choices[question.answer] }**${ softer ? `\n\n${ softer }\n\n` : " " }That ends this quest, but you can start it again with new questions (up to ${ attemptsPerDay } quests a day). Just say "start the quest again."` );
				return { ...quest, status: "failed", justEnded: true };
			}
			const next = quest.index + 1;
			if ( next < length ) {
				emit( `Right!\n\n${ showQuestion( questions[quest.ids[next]], next + 1, length ) }` );
				return { ...quest, index: next };
			}
			emit( `${ cheer ?? `All ${ length } right!` } Here's your code for ${ reward }: **${ code }**${ howToUse ? `\n\n${ howToUse }` : "" }` );
			await ctx.db.collection( "rewards" ).insertOne( { ipHash: ctx.ipHash, sessionId: ctx.sessionId, ...( ctx.test ? { test: true } : {} ), createdAt: new Date(), expiresAt: ctx.expiresAt } );
			return { ...quest, status: "passed" };
		},

		async run( name, _input, { ctx, emit } ) {
			if ( name === "start_avatar_quest" ) {
				// Also starts a quest over, with new questions: that's what a visitor asks for
				if ( await overDailyLimit( ctx.rateLimits, `quest:${ ctx.ipHash }`, { limit: attemptsPerDay } ) ) {
					return { content: "The visitor has started as many quests as they can today. Tell them to try again tomorrow." };
				}
				const ids = pick( questions, length, random );
				emit( showQuestion( questions[ids[0]], 1, length ) );
				return {
					content: "Question 1 is on screen with its choices.",
					final: true,
					quest: { status: "active", ids, index: 0 }
				};
			}
		}
	};
}

/**
 * Sending the site's owner a message. The model drafts it with send_message; the visitor
 * sees the exact draft and has to reply "yes" before `deliver` is called. Every message is
 * saved to the `messages` collection first, so a failed delivery loses nothing.
 * - `deliver`: `async ( { message, replyTo, sessionId, origin } ) => {}`, like netlifyFormDelivery()
 *   (`origin` is the site the request came to, like https://example.com)
 */
export function messageTools( { owner, deliver, perDay = MESSAGE_DEFAULTS.perDay, maxLength = MESSAGE_DEFAULTS.maxLength } ) {
	function draftOf( message, replyTo, emit ) {
		if ( message.length > maxLength ) {
			emit( `That's over ${ maxLength } characters. Could you shorten it?` );
			return { content: "The message was too long; the visitor was asked to shorten it.", final: true, awaitingMessage: true };
		}
		showDraft( { message, replyTo }, emit );
		return { content: "The draft is on screen with the question \"Send it?\".", final: true, draft: { message, replyTo } };
	}

	function showDraft( { message, replyTo }, emit ) {
		const quoted = message.split( "\n" ).map( l => `> ${ l }` ).join( "\n" );
		emit( `Here's your message to ${ owner }:\n\n${ quoted }\n\n${ replyTo ? `Reply to: ${ replyTo }` : "(No email, so no reply.)" }\n\nSend it? Reply **yes** or **no**.` );
	}

	return {
		name: "message",
		blurb: `Send ${ owner } a message: say what you'd like to tell ${ owner }, and the assistant sends it, with your email if you'd like a reply. Contact, get in touch, reach out.`,
		prompt: `- Visitors can send ${ owner } a message. Whenever they ask you to send, pass along or tell ${ owner } something, call send_message, even if the message is a question you could answer (you can answer it too). With their words, pass them as the message (and an email address they gave as reply_to). Without them, call send_message with no message, and it asks. Never ask what to say yourself, never ask them to confirm, and never say a message was sent: send_message shows the draft and asks yes or no.`,
		definitions: [
			{
				name: "send_message",
				description: `Drafts a message from the visitor to ${ owner } and shows it to them; they reply yes to send it or no to cancel. It sends nothing by itself. Without a message, it asks the visitor what to say, and drafts their next reply.`,
				input_schema: {
					type: "object",
					properties: {
						message: { type: "string", description: `The message, in the visitor's words (up to ${ maxLength } characters). Leave it out if they haven't said what to say yet.` },
						reply_to: { type: "string", description: "The visitor's email address, only if they gave one" }
					},
					required: [ "message" ]
				}
			}
		],

		async run( name, input, { ctx, emit } ) {
			if ( name !== "send_message" ) return;
			const message = typeof input?.message === "string" ? input.message.trim() : "";
			const replyTo = typeof input?.reply_to === "string" && EMAIL.test( input.reply_to.trim() ) ? input.reply_to.trim() : "";
			if ( await atDailyLimit( ctx.rateLimits, `message:${ ctx.ipHash }`, { limit: perDay } ) ) {
				return { content: "The visitor has sent as many messages as they can today. Tell them to try again tomorrow." };
			}
			if ( !message ) {
				// Code asks, and remembers it asked: the visitor's next reply becomes the draft, word for word
				emit( `What would you like to say to ${ owner }? Include your email address if you'd like a reply.` );
				return { content: "The visitor was asked what to say; their next message becomes the draft.", final: true, awaitingMessage: true };
			}
			return draftOf( message, replyTo, emit );
		},

		/** The visitor's reply after "What would you like to say?": the message, with any email address as the reply-to. */
		draftReply( text, emit ) {
			const message = text.trim();
			return draftOf( message, emailIn( message ), emit );
		},

		showDraft,

		/** A reminder at the end of an answer while a draft waits for yes or no. */
		reminder( draft ) {
			return `Your message to ${ owner } is still waiting. Reply **yes** to send it or **no** to cancel${ draft?.replyTo ? "" : ", or send your email address to add it" }.`;
		},

		/** What the model should know the turn after the visitor cancelled a draft. */
		cancelledNote( draft ) {
			return `<agent-state>The visitor just cancelled this message to ${ owner }, so it wasn't sent: "${ draft.message }"${ draft.replyTo ? ` (reply to ${ draft.replyTo })` : "" }. If they want it sent after all, call send_message with that message and reply_to (it shows the draft again for a yes or no).</agent-state>`;
		},

		/** What the model should know while a draft waits. */
		note( draft ) {
			return `<agent-state>A message to ${ owner } is waiting for the visitor's yes or no, not sent yet: "${ draft.message }"${ draft.replyTo ? ` (reply to ${ draft.replyTo })` : " (no reply address)" }. If this message changes what it should say, call send_message with the whole revised message and reply_to. Otherwise just answer it, and don't mention how to send, cancel or change the draft: a reminder that says so is added after your answer.</agent-state>`;
		},

		/** After the visitor replies "yes": save, then deliver. Returns what to tell the visitor. */
		async send( draft, ctx ) {
			// Counted when sent; the draft checked the limit, and this stops two drafts sent past it
			if ( await overDailyLimit( ctx.rateLimits, `message:${ ctx.ipHash }`, { limit: perDay } ) ) {
				return "Sorry, that's the limit for messages today, so I didn't send it. Try again tomorrow.";
			}
			const doc = { ...draft, sessionId: ctx.sessionId, ipHash: ctx.ipHash, ...( ctx.test ? { test: true } : {} ), createdAt: new Date(), expiresAt: ctx.expiresAt, delivered: false };
			const { insertedId } = await ctx.db.collection( "messages" ).insertOne( doc );
			if ( deliver ) {
				try {
					await deliver( { message: draft.message, replyTo: draft.replyTo, sessionId: ctx.sessionId, origin: ctx.origin } );
					await ctx.db.collection( "messages" ).updateOne( { _id: insertedId }, { $set: { delivered: true } } );
				} catch ( err ) {
					ctx.log.error( `message delivery failed: ${ err?.message ?? err }` );
					await ctx.db.collection( "messages" ).updateOne( { _id: insertedId }, { $set: { deliveryError: String( err?.message ?? err ) } } );
				}
			}
			return `Sent! ${ owner } will see it soon.`;
		}
	};
}

/**
 * Delivers messages through a Netlify Form, so Netlify emails them to you. The site needs
 * the form in its built HTML (a hidden one is fine) with these fields:
 *
 *   <form name="agent-message" data-netlify="true" netlify-honeypot="bot-field" hidden>
 *     <input name="message"><input name="email"><input name="session"><input name="bot-field">
 *     <input type="hidden" name="subject" data-remove-prefix>
 *   </form>
 *
 * `path` is a page of yours that has the form, served as a static file. Without `siteUrl`,
 * it posts to the site the request came to, so a deploy preview posts to its own forms.
 * Netlify uses the `email` field as the notification's Reply-To.
 *
 * `subject` sets the notification email's subject line, over the one in the Netlify UI
 * (which may be set for every form). The form needs the field too:
 * `<input type="hidden" name="subject" data-remove-prefix>`.
 */
export function netlifyFormDelivery( { siteUrl, path = "/", formName = "agent-message", subject, fetchImpl = fetch, timeoutMs = 8000 } = {} ) {
	return async function deliver( { message, replyTo, sessionId, origin } ) {
		const url = new URL( path, siteUrl ?? origin );
		const body = new URLSearchParams( { "form-name": formName, message, email: replyTo ?? "", session: sessionId ?? "", ...( subject ? { subject } : {} ), "bot-field": "" } );
		const response = await fetchImpl( url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body,
			signal: AbortSignal.timeout( timeoutMs )
		} );
		if ( !response.ok ) throw new Error( `Netlify Forms answered ${ response.status }` );
	};
}
