// The agent as a LangGraph.js graph, with two nodes:
//
//   START -> agent -> (a message draft is waiting?) -> confirm -> END (yes, no)
//                  \-> END                                    \-> confirm (an email address)
//                                                             \-> agent (anything else)
//
// - agent: Claude answers from the retrieved chunks, and can call the tools (the avatar
//   quest, drafting a message). The tool loop is a plain loop inside the node, so the
//   retrieved chunks and the tool calls never land in the saved state.
// - confirm: pauses the graph with interrupt() until the visitor's next request, which
//   resumes it with their reply. "yes" sends the message and "no" drops it; an email
//   address is added to the draft; anything else goes to the agent to answer, and the
//   draft keeps waiting.
//
// Memory is the checkpointer: each session is a thread, and its state (the recent turns,
// the quest's progress, a waiting draft) is saved in MongoDB between requests.
//
// Per-request values (the visitor's hashed IP, the chunks, the database) come in through
// LangGraph's `context`, which isn't saved. Text for the visitor goes out through
// `config.writer` (streamMode "custom").

import { Annotation, Command, END, interrupt, START, StateGraph } from "@langchain/langgraph";
import { userMessage } from "./prompt.js";
import { confirmation, emailIn } from "./tools.js";

const REFUSAL = "Sorry, I can't help with that one.";

export function createAgentGraph( { anthropic, system, settings, toolsets = [], checkpointer } ) {
	const State = Annotation.Root( {
		question: Annotation(),
		turns: Annotation( { reducer: ( a, b ) => [ ...a, ...b ].slice( -settings.historyTurns * 2 ), default: () => [] } ),
		quest: Annotation( { reducer: ( _, b ) => b, default: () => null } ),
		draft: Annotation( { reducer: ( _, b ) => b, default: () => null } ),
		// After "What would you like to say?", the next message is the draft
		awaitingMessage: Annotation( { reducer: ( _, b ) => b, default: () => false } ),
		// A draft the visitor just said "no" to, kept for one more turn ("wait, send it after all")
		cancelled: Annotation( { reducer: ( _, b ) => b, default: () => null } )
	} );

	const definitions = toolsets.flatMap( t => t.definitions ).map( d => ( { ...d, eager_input_streaming: true } ) );
	const owner = new Map( toolsets.flatMap( t => t.definitions.map( d => [ d.name, t ] ) ) );
	const questTools = toolsets.find( t => t.name === "quest" );
	const messageTools = toolsets.find( t => t.name === "message" );

	async function agent( state, config ) {
		const ctx = config.context;
		const turn = ctx.turn;
		let answer = "";
		const emit = ( text ) => {
			const piece = answer && !answer.endsWith( "\n\n" ) ? `\n\n${ text }` : text;
			answer += piece;
			config.writer( { type: "text", text: piece } );
		};
		// A quest that ended last turn ("start it again") is only news for one turn
		let quest = state.quest?.justEnded ? { ...state.quest, justEnded: false } : state.quest;
		let draft = null;
		let awaitingMessage = false;

		if ( !state.awaitingMessage && questTools?.isAnswer( state.question, quest ) ) {
			// A letter for the open quest question: code grades it, with no model call
			turn.tools.push( "quest_answer" );
			quest = await questTools.answer( state.question, quest, ctx, emit );
			return { turns: [ { role: "user", content: state.question }, { role: "assistant", content: answer.trim() } ], quest, cancelled: null };
		}

		if ( state.awaitingMessage && messageTools ) {
			// Code, not the model, decides this reply is the message ("Do you draw dogs?" isn't a question to answer here)
			turn.tools.push( "draft_reply" );
			const result = messageTools.draftReply( state.question, emit );
			return { turns: [ { role: "user", content: state.question }, { role: "assistant", content: answer.trim() } ], quest, draft: result.draft ?? null, awaitingMessage: result.awaitingMessage === true, cancelled: null };
		}

		const notes = [
			quest?.status === "active" && questTools && questTools.note( quest ),
			state.draft && messageTools && messageTools.note( state.draft ),
			state.cancelled && messageTools && messageTools.cancelledNote( state.cancelled )
		].filter( Boolean ).map( n => `\n\n${ n }` ).join( "" );
		const messages = [ ...state.turns.slice( -settings.historyTurns ), { role: "user", content: userMessage( state.question, ctx.hits ) + notes } ];

		// The handler routes a clear request to its tool; on the last step, Claude has to answer
		const toolChoice = ( step ) => {
			if ( step === 0 && ctx.forceTool && owner.has( ctx.forceTool ) ) return { tool_choice: { type: "tool", name: ctx.forceTool } };
			return step === settings.maxToolSteps ? { tool_choice: { type: "none" } } : {};
		};
		for ( let step = 0; step < settings.maxToolSteps + 1; step++ ) {
			const stream = anthropic.messages.stream( {
				model: settings.model,
				max_tokens: settings.maxTokens,
				output_config: { effort: settings.effort },
				system,
				messages,
				// The history may hold tool calls, so the tools stay defined
				...( definitions.length ? { tools: definitions, ...toolChoice( step ) } : {} )
			} );
			let started = false;
			for await ( const event of stream ) {
				// A tool call is starting: the widget can show its "working" drawing
				if ( event.type === "content_block_start" && event.content_block?.type === "tool_use" ) config.writer( { type: "status", status: "working" } );
				if ( event.type === "content_block_delta" && event.delta.type === "text_delta" ) {
					let text = event.delta.text;
					if ( !started && answer && !answer.endsWith( "\n\n" ) ) text = `\n\n${ text.trimStart() }`;
					started = true;
					answer += text;
					config.writer( { type: "text", text } );
				}
			}
			const message = await stream.finalMessage();
			turn.stopReason = message.stop_reason;
			turn.usage = addUsage( turn.usage, message.usage );
			if ( message.stop_reason === "refusal" ) {
				emit( REFUSAL ); // Haiku 5.5 has no server-side fallback; say something rather than nothing
				break;
			}
			if ( message.stop_reason !== "tool_use" ) break;

			const results = [];
			let final = true;
			for ( const block of message.content.filter( b => b.type === "tool_use" ) ) {
				turn.tools.push( block.name );
				const toolset = owner.get( block.name );
				const result = ( await toolset?.run( block.name, block.input, { state: { ...state, quest }, ctx: { ...ctx, question: state.question }, emit } ) ) ?? { content: `There's no tool named ${ block.name }.`, isError: true };
				if ( "quest" in result ) quest = result.quest;
				if ( result.draft ) draft = result.draft;
				if ( result.awaitingMessage ) awaitingMessage = true;
				final &&= result.final === true;
				results.push( { type: "tool_result", tool_use_id: block.id, content: result.content, ...( result.isError ? { is_error: true } : {} ) } );
			}
			// The tools showed the visitor everything (a question, the result, the draft): no need to ask the model again
			if ( final ) break;
			messages.push( { role: "assistant", content: message.content }, { role: "user", content: results } );
		}

		if ( !answer.trim() ) emit( "Sorry, I couldn't finish that answer. Please try again." ); // a turn of only thinking
		// A draft that was waiting keeps waiting, unless the model replaced it; say so, last, so "yes" means it
		if ( !draft && state.draft && messageTools ) emit( messageTools.reminder( state.draft ) );
		// And a quest question that's still open is shown again (unless the quest just started)
		else if ( quest?.status === "active" && quest === state.quest && questTools ) emit( questTools.reminder( quest ) );
		return { turns: [ { role: "user", content: state.question }, { role: "assistant", content: answer.trim() } ], quest, draft: draft ?? state.draft, awaitingMessage, cancelled: null };
	}

	async function confirm( state, config ) {
		// The graph pauses here; the visitor's next request resumes it with their reply.
		// A node starts over when it resumes, so nothing above this line has side effects.
		const reply = interrupt( { draft: state.draft } );
		const ctx = config.context;
		ctx.turn.tools.push( "confirm" );
		const choice = confirmation( reply );
		const said = text => [ { role: "user", content: String( reply ) }, { role: "assistant", content: text } ];
		if ( choice === "yes" || choice === "no" ) {
			let text = "Okay, I didn't send it.";
			if ( choice === "yes" ) {
				config.writer( { type: "status", status: "working" } );
				text = await messageTools.send( state.draft, ctx );
			}
			config.writer( { type: "text", text } );
			return new Command( { update: { draft: null, cancelled: choice === "no" ? state.draft : null, turns: said( text ) }, goto: END } );
		}
		const email = emailIn( reply );
		if ( email ) {
			// "My email is ...": code adds it to the draft, shows it again, and waits again
			const draft = { ...state.draft, replyTo: email };
			let shown = "";
			messageTools.showDraft( draft, ( text ) => {
				shown = text;
				config.writer( { type: "text", text } );
			} );
			return new Command( { update: { draft, turns: said( shown ) }, goto: "confirm" } );
		}
		// Anything else is answered, and the draft keeps waiting (the model can revise it)
		return new Command( { update: { question: String( reply ) }, goto: "agent" } );
	}

	return new StateGraph( State )
		.addNode( "agent", agent )
		.addNode( "confirm", confirm, { ends: [ "agent", "confirm", END ] } )
		.addEdge( START, "agent" )
		.addConditionalEdges( "agent", s => ( s.draft && messageTools ? "confirm" : END ), [ "confirm", END ] )
		.compile( { checkpointer } );
}

/** True when a thread is paused at an interrupt (not just a run that stopped part way). */
export function waitingForReply( snapshot ) {
	return snapshot?.tasks?.some( t => t.interrupts?.length > 0 ) ?? false;
}

function addUsage( total, usage ) {
	if ( !usage ) return total;
	if ( !total ) return { ...usage };
	const sum = { ...total };
	for ( const [ key, value ] of Object.entries( usage ) ) {
		if ( typeof value === "number" ) sum[key] = ( sum[key] ?? 0 ) + value;
	}
	return sum;
}
