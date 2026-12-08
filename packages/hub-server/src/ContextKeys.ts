/**
 * The keys `mcp_contexts` rows are kept under (see `McpContexts`), and the statements that forget the contexts of a
 * credential once it no longer authenticates. A key is the credential's part, then `#<session>` when the client named
 * a session:
 *
 * - `token:<tokenId>` for an API token;
 * - `oauth:<userId>:<clientId>:<machineId>` for an MCP OAuth grant (one client may hold grants for several machines).
 *
 * Kept apart from `McpContexts`, which depends on `HarnessAuth` and so on `ApiTokens`, so that `ApiTokens` and
 * `Machines` can forget contexts as they revoke or delete, without an import cycle.
 */
import type * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Live from "./Live.ts";

export const tokenKey = (tokenId: string): string => `token:${tokenId}`;

export const oauthKey = (userId: string, clientId: string, machineId: string): string =>
  `oauth:${userId}:${clientId}:${machineId}`;

/** The row key of a credential's context: the credential's part, then the session the client named, if any. */
export const withSession = (credential: string, session: string | null): string =>
  session === null ? credential : `${credential}#${session}`;

/** Forgets every context (each session's) of the API token. */
export const forgetToken = (
  sql: SqlClient.SqlClient,
  tokenId: string,
): Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> =>
  sql`DELETE FROM mcp_contexts WHERE split_part(key, '#', 1) = ${tokenKey(tokenId)}`;

/** Forgets every context of the credentials bound to the user's machine: its API tokens' and its OAuth grants'. */
export const forgetMachine = (
  sql: SqlClient.SqlClient,
  userId: string,
  machineId: string,
): Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> => {
  // Compared by prefix and suffix rather than `LIKE`, so `_` and `%` in IDs are no wildcards.
  const prefix = `oauth:${userId}:`;
  const suffix = `:${machineId}`;
  return sql`
    DELETE FROM mcp_contexts
    WHERE split_part(key, '#', 1) IN (SELECT 'token:' || id FROM ${sql.literal(Live.apiTokens)} t WHERE machine_id = ${machineId})
       OR (left(split_part(key, '#', 1), ${prefix.length}) = ${prefix}
           AND right(split_part(key, '#', 1), ${suffix.length}) = ${suffix})
  `;
};

/**
 * Forgets the contexts of every credential that no longer authenticates: an API token revoked, gone or of a deleted
 * machine, an OAuth grant without an unrevoked, unexpired access or refresh token. Answers the keys it forgot.
 */
export const forgetOrphans = (
  sql: SqlClient.SqlClient,
): Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError.SqlError> =>
  sql<{ key: string }>`
    DELETE FROM mcp_contexts c
    WHERE (
      c.key LIKE 'token:%' AND NOT EXISTS (
        SELECT 1 FROM ${sql.literal(Live.apiTokens)} t
        WHERE t.revoked_at IS NULL AND split_part(c.key, '#', 1) = 'token:' || t.id
      )
    ) OR (
      c.key LIKE 'oauth:%' AND NOT EXISTS (
        SELECT 1 FROM oauth_access_tokens t
        WHERE t.revoked IS NULL AND t.expires_at > now()
          AND split_part(c.key, '#', 1) = 'oauth:' || t.user_id || ':' || t.client_id || ':' || t.reference_id
      ) AND NOT EXISTS (
        SELECT 1 FROM oauth_refresh_tokens r
        WHERE r.revoked IS NULL AND (r.expires_at IS NULL OR r.expires_at > now())
          AND split_part(c.key, '#', 1) = 'oauth:' || r.user_id || ':' || r.client_id || ':' || r.reference_id
      )
    )
    RETURNING c.key
  `;
