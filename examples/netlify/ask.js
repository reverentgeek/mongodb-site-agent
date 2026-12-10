// A Netlify Function for the agent: copy it to netlify/functions/ask.js in your site.
// Set these in Netlify's environment variables: MONGODB_URI, MONGODB_DB,
// ANTHROPIC_API_KEY, TURNSTILE_SECRET, IP_HASH_SALT, AGENT_ENABLED ("true") and, for the
// avatar quest, QUEST_CODE. On a free
// cluster, also RERANK_API_KEY and RERANK_API_ENDPOINT (an Atlas model API key and the endpoint
// listed with it): $rerank needs MongoDB 9.0 or later,
// so the agent reranks through the Atlas Rerank API instead.

import Anthropic from "@anthropic-ai/sdk";
import { MongoClient } from "mongodb";
import { createApiReranker, createAskHandler, netlifyFormDelivery } from "mongodb-site-agent"; // pnpm add github:reverentgeek/mongodb-site-agent#v0.4.2

// Created outside the handler so warm invocations reuse the connection. Assumes low,
// bursty traffic: each function instance serves one request at a time.
const mongo = new MongoClient( process.env.MONGODB_URI, {
	maxPoolSize: 3, // one request at a time per instance, plus headroom for the parallel log write
	minPoolSize: 0, // don't hold connections for an instance that may never be called again
	maxIdleTimeMS: 15000, // close idle connections soon after a burst ends
	connectTimeoutMS: 10000, // well above the network latency to Atlas, so slow starts still connect
	serverSelectionTimeoutMS: 8000, // an unreachable database fails in 8 s with a reason, not a silent 502 when Netlify stops the function at 30 s
	socketTimeoutMS: 30000 // vector search takes well under a second; 30 s only catches a hung socket
} );

const handler = createAskHandler( {
	db: mongo.db( process.env.MONGODB_DB ),
	anthropic: new Anthropic(),
	site: { siteName: "ReverentGeek", siteUrl: "https://reverentgeek.com", owner: "David Neal" },
	turnstileSecret: process.env.TURNSTILE_SECRET ?? "",
	ipSalt: process.env.IP_HASH_SALT ?? "",
	enabled: process.env.AGENT_ENABLED === "true",
	reranker: process.env.RERANK_API_KEY ? createApiReranker( { apiKey: process.env.RERANK_API_KEY, endpoint: process.env.RERANK_API_ENDPOINT } ) : undefined,
	// Hybrid search: full-text matches from the chunks_text index join the vector candidates
	searchOptions: { textIndex: "chunks_text" },
	// Optional tools (see the README). The quest needs your questions and a discount code;
	// messages need a hidden "agent-message" Netlify Form on a static page.
	tools: {
		quest: process.env.QUEST_CODE && {
			questions: [ { question: "How soon is an avatar usually ready?", choices: [ "Within 48 hours", "Within 2 weeks", "Within a month" ], answer: 0 } /* , at least 3 */ ],
			code: process.env.QUEST_CODE,
			reward: "50% off a hand-drawn avatar",
			howToUse: "Enter it at checkout on the avatars page."
		},
		message: { deliver: netlifyFormDelivery( { path: "/leave-a-review/thanks/" } ) }
	}
} );

export default ( request, context ) => handler( request, { ip: context.ip } );

export const config = {
	path: "/api/ask",
	// Netlify's own limit, per minute; the daily limit lives in MongoDB (its longest window is 180 s)
	rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: [ "ip", "domain" ] }
};
