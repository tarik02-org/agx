/**
 * How `hub_search_tools` ranks the tools of the servers it searches: pure, so the ranking is unit-tested apart from MCP.
 *
 * The query and each tool's name, title and description are split into tokens (`tokenize`). Each query token scores
 * its best match in the name or title and its best match in the description: an exact token beats a token it starts,
 * which beats one it overlaps (one contains the other), and a match in the name or title counts twice one in the
 * description. A tool's score is the sum over the query's tokens; ties go to the server ID, then the tool name, so the
 * same tools always answer in the same order.
 */
import * as Order from "effect/Order";

/** What a tool is searched by. */
export interface Candidate {
  readonly server: string;
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
}

/**
 * The lowercase words of a text: split on anything but letters and digits, and at camelCase boundaries
 * (`createIssue`, `HTTPServer` → `http server`), so `create_issue`, `create-issue` and `createIssue` read alike.
 */
export const tokenize = (text: string): ReadonlyArray<string> =>
  text
    .replaceAll(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
    .replaceAll(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0);

/** How well a query token matches a field token: 3 exact, 2 a prefix, 1 an overlap, 0 none. */
export const matchQuality = (query: string, token: string): number => {
  if (token === query) {
    return 3;
  }
  // One-letter prefixes and two-letter overlaps would match nearly every tool.
  if (query.length >= 2 && token.startsWith(query)) {
    return 2;
  }
  if ((query.length >= 3 && token.includes(query)) || (token.length >= 3 && query.includes(token))) {
    return 1;
  }
  return 0;
};

/** A match in the name or title counts this many times one in the description. */
export const nameWeight = 2;

const best = (query: string, tokens: ReadonlyArray<string>): number =>
  tokens.reduce((top, token) => Math.max(top, matchQuality(query, token)), 0);

/** The score of a candidate for the query's tokens; 0 when no token matches. */
export const score = (query: ReadonlyArray<string>, candidate: Candidate): number => {
  const name = tokenize(`${candidate.name} ${candidate.title ?? ""}`);
  const description = tokenize(candidate.description ?? "");
  return query.reduce((total, token) => total + nameWeight * best(token, name) + best(token, description), 0);
};

const byKey: Order.Order<Candidate> = Order.combine(
  Order.mapInput(Order.String, (candidate) => candidate.server),
  Order.mapInput(Order.String, (candidate) => candidate.name),
);

/**
 * The candidates matching the query, best first, ties by server ID then tool name (code unit order, not the locale's,
 * so every replica answers alike). An empty query matches every candidate, in that order.
 */
export const rank = <A extends Candidate>(candidates: ReadonlyArray<A>, query: string): ReadonlyArray<A> => {
  const tokens = tokenize(query);
  return candidates
    .flatMap((candidate) => {
      const scored = { candidate, score: score(tokens, candidate) };
      return tokens.length === 0 || scored.score > 0 ? [scored] : [];
    })
    .sort((a, b) => b.score - a.score || byKey(a.candidate, b.candidate))
    .map((scored) => scored.candidate);
};
