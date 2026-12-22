import type * as Organization from "@agx-hub/domain/Organization";
import type * as Resource from "@agx-hub/domain/Resource";
import type * as SecretRequest from "@agx-hub/domain/SecretRequest";
import type * as Selection from "@agx-hub/domain/Selection";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import type * as SystemPrompt from "@agx-hub/domain/SystemPrompt";
import type * as Audit from "@agx-hub/domain/Audit";
import { infiniteQueryOptions, matchQuery, MutationCache, queryOptions } from "@tanstack/react-query";
import type { Mutation, QueryClient, QueryKey } from "@tanstack/react-query";
import type * as Types from "effect/Types";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as ApiQuery from "./ApiQuery.ts";
import * as Auth from "./Auth.ts";
import { HubClient } from "./HubClient.ts";
import { runtime } from "./runtime.ts";
import { decodeActionOutcome, failureToast } from "#/components/errors.tsx";
import type { ActionFailure } from "#/components/errors.tsx";
import { toasts } from "#/components/ui/toast.tsx";

const { options } = ApiQuery.make(runtime);

/**
 * Every query key of the app. A key that starts with another is refreshed with it: invalidating `keys.rules` refreshes
 * `keys.peopleRules`, `keys.skillSources` every skill's queries.
 */
export const keys = {
  signInOptions: ["system", "signInOptions"],
  me: ["session", "me"],
  clients: ["clients"],
  clientsOf: (userId: Session.UserId | undefined) => ["clients", userId ?? "own"] as const,
  settings: ["organization", "settings"],
  members: ["organization", "members"],
  invitations: ["organization", "invitations"],
  invitation: (invitationId: Organization.InvitationId) => ["invitations", invitationId] as const,
  resources: ["resources"],
  instructionHistory: (resourceId: Resource.ResourceId) => ["resources", resourceId, "history"] as const,
  bundles: ["bundles"],
  contexts: ["contexts"],
  rules: ["rules"],
  peopleRules: ["rules", "people"],
  /** Every selection explained; rule, resource, bundle, context and team changes refresh them. */
  selection: ["selection"],
  contextSignals: ["context-signals"],
  teams: ["teams"],
  skillSources: ["skill-sources"],
  skillSource: (sourceId: Skill.SkillSourceId) => ["skill-sources", sourceId] as const,
  skill: (sourceId: Skill.SkillSourceId, skillName: string) =>
    ["skill-sources", sourceId, "skills", skillName] as const,
  passkeys: ["passkeys"],
  security: ["security"],
  credentials: ["credentials"],
  connections: ["connections"],
  /** Every server's tools as listed upstream; auth, URL and connection changes refresh them. */
  serverTools: ["server-tools"],
  serverToolsOf: (resourceId: Resource.ResourceId) => ["server-tools", resourceId] as const,
  probe: (url: string) => ["probe", url] as const,
  approvals: ["approvals"],
  /** The audit log's pages under each filter, and the values to filter by. */
  audit: ["audit"],
  auditLog: (filter: Audit.Filter) => ["audit", "log", filter] as const,
  auditFacets: ["audit", "facets"],
  secretRequest: (requestId: string) => ["secret-requests", requestId] as const,
  oauthClient: (oauthClientId: string) => ["oauth", "client", oauthClientId] as const,
  /** The default system prompts agx launchers captured; one's text under it. */
  capturedPrompts: ["system-prompts", "captured"],
  capturedPrompt: (capturedId: SystemPrompt.CapturedId) => ["system-prompts", "captured", capturedId] as const,
} as const;

/** Where the mutation cache shows failures: the app's toasts. */
export type Toaster = Pick<typeof toasts, "add" | "close">;

/** What a mutation's failure is called: its `meta.error` title, made from the variables it ran with if need be. */
const titleOf = (mutation: Mutation<unknown, unknown, unknown>): string | undefined => {
  const failure = mutation.meta?.error;
  return failure === undefined
    ? undefined
    : Predicate.isString(failure.title)
      ? failure.title
      : // SAFETY: these are the variables this mutation ran with, the ones its own title takes.
        failure.title(mutation.state.variables as never);
};

/**
 * Invalidates, once a mutation settles, the queries it names in `meta.invalidates`, and only then lets its own
 * `onSuccess` and its promise settle, so what follows (closing a dialog, going to the saved thing) sees fresh data. A
 * failure refreshes them too: a mutation of several calls may have made some of its changes.
 *
 * A failure is told in a toast as `meta.error` describes, one per action, so failures of different actions show
 * together. An action is known by its title: trying it again closes its last toast, also from a dialog opened anew, whose
 * `useMutation` is a new one.
 */
export const mutationCache = (queryClient: () => QueryClient, toaster: Toaster = toasts) => {
  const refresh = (invalidates: ReadonlyArray<QueryKey> | undefined) =>
    invalidates === undefined || invalidates.length === 0
      ? undefined
      : queryClient().invalidateQueries({
          predicate: (query) => invalidates.some((queryKey) => matchQuery({ queryKey }, query)),
        });
  const shown = new Map<string, string>();
  const close = (title: string) => {
    const id = shown.get(title);
    if (id !== undefined) {
      shown.delete(title);
      toaster.close(id);
    }
  };
  return new MutationCache({
    onMutate: (_variables, mutation) => {
      const title = titleOf(mutation);
      if (title !== undefined) {
        close(title);
      }
    },
    onSuccess: (_data, _variables, _context, mutation) => refresh(mutation.meta?.invalidates),
    onError: (error, _variables, _context, mutation) => {
      const title = titleOf(mutation);
      if (title !== undefined) {
        close(title);
        const toast = failureToast(decodeActionOutcome(error), title, mutation.meta?.error?.fields);
        if (Option.isSome(toast)) {
          shown.set(title, toaster.add(toast.value));
        }
      }
      return refresh(mutation.meta?.invalidates);
    },
  });
};

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: {
      readonly invalidates?: ReadonlyArray<QueryKey> | undefined;
      /** How a failure is told: a toast titled `title`, unless a form field shows it (`fields`). */
      readonly error?: ActionFailure | undefined;
    };
  }
}

/** What a rule change affects: the rules, and every selection explained from them. */
export const ruleChanges = [keys.rules, keys.selection];
/** What a named context change affects: contexts, rules (which reference contexts), and selections. */
export const contextChanges = [keys.contexts, keys.rules, keys.selection];

export const signInOptions = options(keys.signInOptions, (client) => client.system.signInOptions());
export const me = options(keys.me, (client) => client.session.me());
export const clients = options(keys.clients, (client) => client.clients.list({ query: {} }));
/** A member's clients: the signed-in user's own (`undefined`), or for owners and admins another's. */
export const clientsOf = (userId: Session.UserId | undefined) =>
  options(keys.clientsOf(userId), (client) => client.clients.list({ query: userId === undefined ? {} : { userId } }));
export const settings = options(keys.settings, (client) => client.organization.settings());
export const members = options(keys.members, (client) => client.organization.members());
export const invitations = options(keys.invitations, (client) => client.invitations.list());
export const invitation = (invitationId: Organization.InvitationId) =>
  options(keys.invitation(invitationId), (client) => client.invitations.get({ params: { invitationId } }));
export const resources = options(keys.resources, (client) => client.resources.list());
export const instructionHistory = (resourceId: Resource.ResourceId) =>
  options(keys.instructionHistory(resourceId), (client) => client.resources.history({ params: { resourceId } }));
export const bundles = options(keys.bundles, (client) => client.bundles.list());
export const contexts = options(keys.contexts, (client) => client.contexts.list());
export const rules = options(keys.rules, (client) => client.rules.list());
/** Every member's user-level rules, for owners and admins. */
export const peopleRules = options(keys.peopleRules, (client) => client.rules.people());
/** The selection for a request. */
export const selection = (request: Selection.ExplainRequest) =>
  options([...keys.selection, request], (client) => client.selection.explain({ payload: request }));
/** The context signals agx hub has seen, for signal fields to suggest; client changes refresh it. */
export const contextSignals = options(keys.contextSignals, (client) => client.selection.contextSignals());
export const teams = options(keys.teams, (client) => client.teams.list());
export const skillSources = options(keys.skillSources, (client) => client.skills.list());
export const passkeys = queryOptions({
  queryKey: keys.passkeys,
  queryFn: () => runtime.runPromise(Auth.listPasskeys()),
});
/** Whether the signed-in user has a password and a second factor. */
export const security = queryOptions({
  queryKey: keys.security,
  queryFn: () => runtime.runPromise(Auth.security()),
});
export const credentials = options(keys.credentials, (client) => client.credentials.list());
export const connections = options(keys.connections, (client) => client.connections.list());
export const approvals = options(keys.approvals, (client) => client.approvals.list());
/** How many calls a page of the audit log holds. */
export const auditPageSize = 100;

/** The first page of the audit log starts at the newest call: no cursor. */
const firstPage: Audit.Filter["before"] = undefined;

/** The audit log under `filter`, a page at a time, each after the last entry of the one before. */
export const auditLog = (filter: Audit.Filter) =>
  infiniteQueryOptions({
    queryKey: keys.auditLog(filter),
    initialPageParam: firstPage,
    queryFn: ({ pageParam, signal }) => {
      const query: Types.Mutable<typeof Audit.Query.Type> = { ...filter, limit: auditPageSize };
      if (pageParam !== undefined) {
        query.before = pageParam;
      }
      return runtime.runPromise(
        HubClient.use((client) => client.audit.list({ query })),
        { signal },
      );
    },
    getNextPageParam: (page: ReadonlyArray<Audit.Entry>) =>
      page.length < auditPageSize ? undefined : page.at(-1)?.cursor,
  });
export const auditFacets = options(keys.auditFacets, (client) => client.audit.facets());

/** A server's tools as agx hub lists them for you, fetched from the server when asked. */
export const serverTools = (resourceId: Resource.ResourceId) =>
  queryOptions({
    ...options(keys.serverToolsOf(resourceId), (client) => client.servers.tools({ params: { resourceId }, query: {} })),
    // Listing reaches the upstream server: once per visit is enough, Refresh asks again.
    staleTime: Number.POSITIVE_INFINITY,
  });

/** What agx hub found at a URL, cached per URL: the second step of adding a server reads it again for its hints. */
export const probe = (url: string) =>
  queryOptions({
    ...options(keys.probe(url), (client) => client.servers.probe({ payload: { url } })),
    staleTime: 10 * 60 * 1000,
  });

export const secretRequest = (requestId: SecretRequest.SecretRequestId) =>
  options(keys.secretRequest(requestId), (client) => client.secretRequests.get({ params: { requestId } }));

export const oauthClient = (oauthClientId: string) =>
  options(keys.oauthClient(oauthClientId), (client) => client.oauth.client({ params: { oauthClientId } }));

/** A skill version's files with their text: the locked one, or the one of `commit`. */
export const skillContents = (sourceId: Skill.SkillSourceId, skillName: string, commit: Skill.CommitSha | undefined) =>
  options([...keys.skill(sourceId, skillName), "contents", commit ?? "locked"], (client) =>
    client.skills.contents({
      params: { sourceId, skillName },
      query: commit === undefined ? {} : { commit },
    }),
  );

export const skillHistory = (sourceId: Skill.SkillSourceId, skillName: string) =>
  options([...keys.skill(sourceId, skillName), "history"], (client) =>
    client.skills.history({ params: { sourceId, skillName } }),
  );

export const skillUpstream = (sourceId: Skill.SkillSourceId, skillName: string) =>
  options([...keys.skill(sourceId, skillName), "upstream"], (client) =>
    client.skills.upstream({ params: { sourceId, skillName } }),
  );

export const skillSource = (sourceId: Skill.SkillSourceId) =>
  options(keys.skillSource(sourceId), (client) => client.skills.get({ params: { sourceId } }));

/** The default system prompts agx launchers captured, by harness, version and model. */
export const capturedPrompts = options(keys.capturedPrompts, (client) => client.systemPrompts.captured());

/** A captured default prompt with its text. A new capture of its harness version and model replaces it in place. */
export const capturedPrompt = (capturedId: SystemPrompt.CapturedId) =>
  options(keys.capturedPrompt(capturedId), (client) => client.systemPrompts.capturedText({ params: { capturedId } }));

/**
 * The text of the captured prompt `summary` lists, known by its digest: a new capture under the same ID has another
 * digest, so this text never goes stale.
 */
export const capturedPromptText = (summary: Pick<SystemPrompt.CapturedSummary, "id" | "digest">) =>
  queryOptions({
    ...options([...keys.capturedPrompt(summary.id), summary.digest], (client) =>
      client.systemPrompts.capturedText({ params: { capturedId: summary.id } }),
    ),
    staleTime: Number.POSITIVE_INFINITY,
  });
