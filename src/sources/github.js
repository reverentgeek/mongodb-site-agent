// Reads a GitHub account's public repositories through the REST API. A token
// (GITHUB_TOKEN) is optional but needed in practice: without one, GitHub allows
// 60 requests an hour, and every repository costs at least one.

const API = "https://api.github.com";

export function createGitHub( { token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {} ) {
	const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
	if ( token ) headers.Authorization = `Bearer ${ token }`;

	async function get( path, { raw = false } = {} ) {
		const response = await fetchImpl( `${ API }${ path }`, { headers: raw ? { ...headers, Accept: "application/vnd.github.raw+json" } : headers } );
		if ( response.status === 404 ) return null;
		if ( !response.ok ) throw new Error( `GitHub ${ path } returned ${ response.status }: ${ await response.text() }` );
		return raw ? response.text() : response.json();
	}

	return {
		/** The account's profile (`name`, `login`, `bio`, ...). */
		user( login ) {
			return get( `/users/${ login }` );
		},
		/** The README's size in bytes, or 0 when the repository has none. */
		async readmeSize( fullName ) {
			return ( await get( `/repos/${ fullName }/readme` ) )?.size ?? 0;
		},
		/** Every public repository the user owns, forks included (each has `fork` and `archived`). */
		async listRepos( user ) {
			const repos = [];
			for ( let page = 1; ; page++ ) {
				const batch = await get( `/users/${ user }/repos?type=owner&per_page=100&page=${ page }` );
				repos.push( ...batch );
				if ( batch.length < 100 ) return repos;
			}
		},
		/** The README's Markdown, or null when the repository has none. */
		readme( fullName ) {
			return get( `/repos/${ fullName }/readme`, { raw: true } );
		},
		/** A file's text, or null. */
		file( fullName, path ) {
			return get( `/repos/${ fullName }/contents/${ path }`, { raw: true } );
		},
		/** File paths on the default branch (truncated by GitHub for very large repositories). */
		async tree( fullName, branch ) {
			try {
				const result = await get( `/repos/${ fullName }/git/trees/${ branch }?recursive=1` );
				return result?.tree?.filter( t => t.type === "blob" ).map( t => t.path ) ?? [];
			} catch {
				return []; // an empty repository has no tree (GitHub answers 409)
			}
		}
	};
}

/** The fields of a repository the agent uses. */
export function repoFacts( repo ) {
	return {
		name: repo.name,
		fullName: repo.full_name,
		url: repo.html_url,
		description: repo.description?.trim() ?? "",
		language: repo.language ?? "",
		topics: repo.topics ?? [],
		stars: repo.stargazers_count,
		archived: repo.archived,
		fork: repo.fork,
		defaultBranch: repo.default_branch,
		pushedAt: repo.pushed_at,
		homepage: repo.homepage ?? ""
	};
}
