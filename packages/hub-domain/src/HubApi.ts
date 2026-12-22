import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Bundle from "./Bundle.ts";
import * as Client from "./Client.ts";
import * as ContextSignal from "./ContextSignal.ts";
import * as Credential from "./Credential.ts";
import * as Memory from "./Memory.ts";
import * as NamedContext from "./NamedContext.ts";
import * as OAuthConsent from "./OAuthConsent.ts";
import * as Organization from "./Organization.ts";
import * as Resource from "./Resource.ts";
import * as Rule from "./Rule.ts";
import * as SecretRequest from "./SecretRequest.ts";
import * as Selection from "./Selection.ts";
import * as ServerProbe from "./ServerProbe.ts";
import * as Session from "./Session.ts";
import * as Skill from "./Skill.ts";
import * as Team from "./Team.ts";
import * as Approval from "./Approval.ts";
import * as Audit from "./Audit.ts";

export const Health = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
});

export type Health = typeof Health.Type;

export const SystemGroup = HttpApiGroup.make("system")
  .add(HttpApiEndpoint.get("health", "/health", { success: Health }))
  .add(HttpApiEndpoint.get("signInOptions", "/sign-in/options", { success: Session.SignInOptions }));

export const SessionGroup = HttpApiGroup.make("session")
  .add(HttpApiEndpoint.get("me", "/me", { success: Session.Me }))
  .middleware(Session.Authentication);

/** The signed-in user's clients (for owners and admins, another member's too) and their credentials. */
export const ClientsGroup = HttpApiGroup.make("clients")
  .add(
    HttpApiEndpoint.get("list", "/clients", {
      query: Client.ClientsQuery,
      success: Schema.Array(Client.Client),
      error: [Organization.NoOrganization, Session.Forbidden, Organization.MemberNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/clients", {
      payload: Client.CreateClient,
      success: Client.Client,
      error: [Client.ClientNameTaken, Organization.NoOrganization],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/clients/:clientId", {
      params: { clientId: Client.ClientId },
      payload: Client.UpdateClient,
      success: Client.Client,
      error: [Client.ClientNotFound, Client.ClientNameTaken],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/clients/:clientId", {
      params: { clientId: Client.ClientId },
      error: Client.ClientNotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("createApiToken", "/clients/:clientId/api-tokens", {
      params: { clientId: Client.ClientId },
      payload: Client.CreateApiToken,
      success: Client.CreatedApiToken,
      error: Client.ClientNotFound,
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeApiToken", "/clients/:clientId/api-tokens/:tokenId", {
      params: { clientId: Client.ClientId, tokenId: Client.ApiTokenId },
      error: [Client.ClientNotFound, Client.ApiTokenNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeOAuthGrant", "/clients/:clientId/oauth-grants/:oauthClientId", {
      params: { clientId: Client.ClientId, oauthClientId: Schema.String },
      error: [Client.ClientNotFound, Client.OAuthGrantNotFound],
    }),
  )
  .middleware(Session.Authentication);

export const OrganizationGroup = HttpApiGroup.make("organization")
  .add(
    HttpApiEndpoint.get("settings", "/organization", {
      success: Organization.Settings,
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/organization", {
      payload: Organization.UpdateOrganization,
      success: Organization.Settings,
      error: [Organization.NoOrganization, Session.Forbidden, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.get("members", "/organization/members", {
      success: Schema.Array(Organization.Member),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateMember", "/organization/members/:memberId", {
      params: { memberId: Organization.MemberId },
      payload: Organization.UpdateMember,
      success: Organization.Member,
      error: [Organization.NoOrganization, Organization.MemberNotFound, Session.Forbidden, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeMember", "/organization/members/:memberId", {
      params: { memberId: Organization.MemberId },
      error: [Organization.NoOrganization, Organization.MemberNotFound, Session.Forbidden, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

/**
 * The organization's invitations: owners and admins list, create, cancel and renew them; the invitee reads one (without
 * a session, to see who invited whom before signing in) and accepts it.
 */
export const InvitationsGroup = HttpApiGroup.make("invitations")
  .add(
    HttpApiEndpoint.get("list", "/invitations", {
      success: Schema.Array(Organization.Invitation),
      error: [Organization.NoOrganization, Session.Forbidden],
    }).middleware(Session.Authentication),
  )
  .add(
    HttpApiEndpoint.post("create", "/invitations", {
      payload: Organization.CreateInvitation,
      success: Organization.Invitation,
      error: [Organization.NoOrganization, Session.Forbidden, Session.InvalidRequest],
    }).middleware(Session.Authentication),
  )
  .add(
    HttpApiEndpoint.get("get", "/invitations/:invitationId", {
      params: { invitationId: Organization.InvitationId },
      success: Organization.InvitationDetails,
      error: Organization.InvitationNotFound,
    }),
  )
  .add(
    HttpApiEndpoint.delete("cancel", "/invitations/:invitationId", {
      params: { invitationId: Organization.InvitationId },
      error: [Organization.InvitationNotFound, Session.Forbidden],
    }).middleware(Session.Authentication),
  )
  .add(
    HttpApiEndpoint.post("resend", "/invitations/:invitationId/resend", {
      params: { invitationId: Organization.InvitationId },
      success: Organization.Invitation,
      error: [Organization.NoOrganization, Organization.InvitationNotFound, Session.Forbidden, Session.InvalidRequest],
    }).middleware(Session.Authentication),
  )
  .add(
    HttpApiEndpoint.post("accept", "/invitations/:invitationId/accept", {
      params: { invitationId: Organization.InvitationId },
      error: [Organization.InvitationNotFound, Session.InvalidRequest],
    }).middleware(Session.Authentication),
  );

/** The authorization server's consent page: the harness asking, and the user's answer. */
export const OAuthGroup = HttpApiGroup.make("oauth")
  .add(
    HttpApiEndpoint.get("client", "/oauth/clients/:oauthClientId", {
      params: { oauthClientId: Schema.String },
      success: OAuthConsent.OAuthClientInfo,
      error: Session.InvalidRequest,
    }),
  )
  .add(
    HttpApiEndpoint.post("consent", "/oauth/consent", {
      payload: OAuthConsent.ConsentDecision,
      success: OAuthConsent.ConsentRedirect,
      error: [Session.InvalidRequest, Client.ClientNotFound, Client.ClientNameTaken, Organization.NoOrganization],
    }),
  )
  .middleware(Session.Authentication);

/** Every configuration call needs an organization; changing org-wide configuration needs an owner or admin. */
const configErrors = [Organization.NoOrganization, Session.Forbidden] as const;

export const ResourcesGroup = HttpApiGroup.make("resources")
  .add(
    HttpApiEndpoint.get("list", "/resources", {
      success: Schema.Array(Resource.Resource),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/resources", {
      payload: Resource.CreateResource,
      success: Resource.Resource,
      error: [...configErrors, Resource.ResourceIdTaken, Resource.MemoryResourceExists],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/resources/:resourceId", {
      params: { resourceId: Resource.ResourceId },
      payload: Resource.UpdateResource,
      success: Resource.Resource,
      error: [...configErrors, Resource.ResourceNotFound, Resource.ResourceKindChanged],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/resources/:resourceId", {
      params: { resourceId: Resource.ResourceId },
      error: [...configErrors, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("share", "/resources/:resourceId/share", {
      params: { resourceId: Resource.ResourceId },
      payload: Resource.ShareResource,
      success: Resource.Resource,
      error: [...configErrors, Resource.ResourceNotFound, Session.InvalidRequest, Team.TeamNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("history", "/resources/:resourceId/history", {
      params: { resourceId: Resource.ResourceId },
      success: Resource.InstructionHistory,
      error: [Organization.NoOrganization, Resource.ResourceNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.post("rollback", "/resources/:resourceId/rollback", {
      params: { resourceId: Resource.ResourceId },
      payload: Resource.RollbackInstruction,
      success: Resource.Resource,
      error: [...configErrors, Resource.ResourceNotFound, Resource.InstructionVersionNotFound, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

export const BundlesGroup = HttpApiGroup.make("bundles")
  .add(
    HttpApiEndpoint.get("list", "/bundles", {
      success: Schema.Array(Bundle.Bundle),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/bundles", {
      payload: Bundle.CreateBundle,
      success: Bundle.Bundle,
      error: [
        ...configErrors,
        Bundle.BundleIdTaken,
        Bundle.BundleCycle,
        Bundle.BundleNotFound,
        Resource.ResourceNotFound,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/bundles/:bundleId", {
      params: { bundleId: Bundle.BundleId },
      payload: Bundle.UpdateBundle,
      success: Bundle.Bundle,
      error: [...configErrors, Bundle.BundleNotFound, Bundle.BundleCycle, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/bundles/:bundleId", {
      params: { bundleId: Bundle.BundleId },
      error: [...configErrors, Bundle.BundleNotFound],
    }),
  )
  .middleware(Session.Authentication);

export const ContextsGroup = HttpApiGroup.make("contexts")
  .add(
    HttpApiEndpoint.get("list", "/contexts", {
      success: Schema.Array(NamedContext.NamedContext),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/contexts", {
      payload: NamedContext.CreateNamedContext,
      success: NamedContext.NamedContext,
      error: [...configErrors, NamedContext.NamedContextIdTaken, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/contexts/:contextId", {
      params: { contextId: NamedContext.ContextId },
      payload: NamedContext.UpdateNamedContext,
      success: NamedContext.NamedContext,
      error: [...configErrors, NamedContext.NamedContextNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/contexts/:contextId", {
      params: { contextId: NamedContext.ContextId },
      error: [...configErrors, NamedContext.NamedContextNotFound, NamedContext.NamedContextInUse],
    }),
  )
  .middleware(Session.Authentication);

/**
 * The rules the signed-in user sees: the organization's, every team's, and their own. Owners and admins change org
 * and team rules, and see and change every member's rules (`people`); everyone changes their own.
 */
export const RulesGroup = HttpApiGroup.make("rules")
  .add(
    HttpApiEndpoint.get("list", "/rules", {
      success: Schema.Array(Rule.Rule),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.get("people", "/rules/people", {
      success: Schema.Array(Rule.Rule),
      error: configErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/rules", {
      payload: Rule.CreateRule,
      success: Rule.Rule,
      error: [
        ...configErrors,
        Session.InvalidRequest,
        Organization.MemberNotFound,
        Resource.ResourceNotFound,
        Bundle.BundleNotFound,
        NamedContext.NamedContextNotFound,
        Team.TeamNotFound,
        Client.ClientNotFound,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/rules/:ruleId", {
      params: { ruleId: Rule.RuleId },
      payload: Rule.UpdateRule,
      success: Rule.Rule,
      error: [
        ...configErrors,
        Session.InvalidRequest,
        Rule.RuleNotFound,
        Organization.MemberNotFound,
        Resource.ResourceNotFound,
        Bundle.BundleNotFound,
        NamedContext.NamedContextNotFound,
        Team.TeamNotFound,
        Client.ClientNotFound,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.patch("edit", "/rules/:ruleId", {
      params: { ruleId: Rule.RuleId },
      payload: Rule.EditRule,
      success: Rule.EditedRule,
      error: [
        ...configErrors,
        Session.InvalidRequest,
        Rule.RuleNotFound,
        Organization.MemberNotFound,
        Resource.ResourceNotFound,
        Bundle.BundleNotFound,
        NamedContext.NamedContextNotFound,
        Team.TeamNotFound,
        Client.ClientNotFound,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("setState", "/rules/state", {
      payload: Selection.SetState,
      success: Selection.StateSet,
      error: [
        ...configErrors,
        Session.InvalidRequest,
        Organization.MemberNotFound,
        Resource.ResourceNotFound,
        Bundle.BundleNotFound,
        NamedContext.NamedContextNotFound,
        Team.TeamNotFound,
        Client.ClientNotFound,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/rules/:ruleId", {
      params: { ruleId: Rule.RuleId },
      error: [...configErrors, Rule.RuleNotFound],
    }),
  )
  .middleware(Session.Authentication);

export const TeamsGroup = HttpApiGroup.make("teams")
  .add(
    HttpApiEndpoint.get("list", "/teams", {
      success: Schema.Array(Team.Team),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/teams", {
      payload: Team.CreateTeam,
      success: Team.Team,
      error: [...configErrors, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/teams/:teamId", {
      params: { teamId: Team.TeamId },
      payload: Team.UpdateTeam,
      success: Team.Team,
      error: [...configErrors, Team.TeamNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/teams/:teamId", {
      params: { teamId: Team.TeamId },
      error: [...configErrors, Team.TeamNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.post("addMember", "/teams/:teamId/members", {
      params: { teamId: Team.TeamId },
      payload: Team.AddTeamMember,
      success: Team.Team,
      error: [...configErrors, Team.TeamNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("removeMember", "/teams/:teamId/members/:userId", {
      params: { teamId: Team.TeamId, userId: Session.UserId },
      success: Team.Team,
      error: [...configErrors, Team.TeamNotFound, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

export const SelectionGroup = HttpApiGroup.make("selection")
  .add(
    HttpApiEndpoint.post("explain", "/selection/explain", {
      payload: Selection.ExplainRequest,
      success: Selection.Selection,
      error: [Organization.NoOrganization, Session.Forbidden, Organization.MemberNotFound, Client.ClientNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("contextSignals", "/selection/context-signals", {
      success: Schema.Array(ContextSignal.KnownSignal),
      error: Organization.NoOrganization,
    }),
  )
  .middleware(Session.Authentication);

/**
 * Upstream credentials: shared ones of the organization or a team (owners and admins manage them), and a member's own
 * Git credentials. An OAuth one is filled by signing in (`authorize`, then `UpstreamSignInsGroup`).
 */
export const CredentialsGroup = HttpApiGroup.make("credentials")
  .add(
    HttpApiEndpoint.get("list", "/credentials", { success: Schema.Array(Credential.Credential), error: configErrors }),
  )
  .add(
    HttpApiEndpoint.post("create", "/credentials", {
      payload: Credential.CreateCredential,
      success: Credential.Credential,
      error: [...configErrors, Session.InvalidRequest, Team.TeamNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/credentials/:credentialId", {
      params: { credentialId: Credential.CredentialId },
      payload: Credential.UpdateCredential,
      success: Credential.Credential,
      error: [...configErrors, Credential.CredentialNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/credentials/:credentialId", {
      params: { credentialId: Credential.CredentialId },
      error: [...configErrors, Credential.CredentialNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("authorize", "/credentials/:credentialId/authorize", {
      params: { credentialId: Credential.CredentialId },
      payload: Credential.StartAuthorization,
      success: Credential.Authorization,
      error: [...configErrors, Credential.CredentialNotFound, Credential.OAuthFailed, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

/** The signed-in user's connections: their own sign-ins to MCP servers, several per server under names. */
export const ConnectionsGroup = HttpApiGroup.make("connections")
  .add(
    HttpApiEndpoint.get("list", "/connections", {
      success: Schema.Array(Credential.ServerConnections),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.put("connect", "/resources/:resourceId/connections/:connection", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      payload: Credential.PersonalSecretInput,
      success: Credential.ServerConnections,
      error: [Organization.NoOrganization, Resource.ResourceNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.patch("rename", "/resources/:resourceId/connections/:connection", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      payload: Credential.RenameConnection,
      success: Credential.ServerConnections,
      error: [
        Organization.NoOrganization,
        Resource.ResourceNotFound,
        Credential.ConnectionNotFound,
        Credential.ConnectionNameTaken,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.put("reorder", "/resources/:resourceId/connection-order", {
      params: { resourceId: Resource.ResourceId },
      payload: Credential.ReorderConnections,
      success: Credential.ServerConnections,
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("disconnect", "/resources/:resourceId/connections/:connection", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("authorize", "/resources/:resourceId/connections/:connection/authorize", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      payload: Credential.StartAuthorization,
      success: Credential.Authorization,
      error: [Organization.NoOrganization, Resource.ResourceNotFound, Credential.OAuthFailed, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

/** The end of an upstream OAuth sign-in, a connection's or a shared credential's: the provider sent the browser back. */
export const UpstreamSignInsGroup = HttpApiGroup.make("upstreamSignIns")
  .add(
    HttpApiEndpoint.post("complete", "/upstream-sign-ins/complete", {
      payload: Credential.CompleteAuthorization,
      success: Credential.Credential,
      error: [Organization.NoOrganization, Credential.OAuthFailed],
    }),
  )
  .middleware(Session.Authentication);

/** What agx hub learns from an MCP server itself: a URL probed before adding it, an added server's tools. */
export const ServersGroup = HttpApiGroup.make("servers")
  .add(
    HttpApiEndpoint.post("probe", "/resources/probe", {
      payload: ServerProbe.ProbeRequest,
      success: ServerProbe.ProbeResult,
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.get("tools", "/resources/:resourceId/tools", {
      params: { resourceId: Resource.ResourceId },
      query: Credential.ToolsQuery,
      success: Credential.ServerTools,
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.put("setClientSecret", "/resources/:resourceId/client-secret", {
      params: { resourceId: Resource.ResourceId },
      payload: Credential.ClientSecret,
      error: [...configErrors, Resource.ResourceNotFound],
    }),
  )
  .middleware(Session.Authentication);

/**
 * The one-time links a harness hands its user to paste a token or headers for their connection to a server. Only the
 * user a link was made for opens it.
 */
export const SecretRequestsGroup = HttpApiGroup.make("secretRequests")
  .add(
    HttpApiEndpoint.get("get", "/secret-requests/:requestId", {
      params: { requestId: SecretRequest.SecretRequestId },
      success: SecretRequest.SecretRequest,
      error: [Organization.NoOrganization, SecretRequest.SecretRequestNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("submit", "/secret-requests/:requestId", {
      params: { requestId: SecretRequest.SecretRequestId },
      payload: Credential.PersonalSecretInput,
      success: Credential.ServerConnections,
      error: [
        Organization.NoOrganization,
        SecretRequest.SecretRequestNotFound,
        SecretRequest.SecretRequestClosed,
        Resource.ResourceNotFound,
        Session.InvalidRequest,
      ],
    }),
  )
  .middleware(Session.Authentication);

/** The approvals the signed-in user's `ask` tool calls, destructive management changes and access requests wait for. */
export const ApprovalsGroup = HttpApiGroup.make("approvals")
  .add(
    HttpApiEndpoint.get("list", "/approvals", {
      success: Schema.Array(Approval.Approval),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("decide", "/approvals/:approvalId/decision", {
      params: { approvalId: Approval.ApprovalId },
      payload: Approval.Decision,
      success: Approval.Approval,
      error: [Organization.NoOrganization, Approval.ApprovalNotFound, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

/** The audit log: owners and admins read the organization's events, members their own. */
export const AuditGroup = HttpApiGroup.make("audit")
  .add(
    HttpApiEndpoint.get("list", "/audit-events", {
      query: Audit.Query,
      success: Schema.Array(Audit.Entry),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.get("facets", "/audit-events/facets", {
      success: Audit.Facets,
      error: Organization.NoOrganization,
    }),
  )
  .middleware(Session.Authentication);

/**
 * Skill sources and what they hold. Everyone reads them; owners and admins add, edit, check, roll back and delete them, and
 * edit and fork skills into local sources.
 */
export const SkillsGroup = HttpApiGroup.make("skills")
  .add(
    HttpApiEndpoint.get("list", "/skill-sources", {
      success: Schema.Array(Skill.SkillSource),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("preview", "/skill-sources/preview", {
      payload: Skill.SourceSpec,
      success: Skill.SkillSourcePreview,
      error: [...configErrors, Skill.SkillImportFailed],
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/skill-sources", {
      payload: Skill.CreateSkillSource,
      success: Skill.SkillSource,
      error: [...configErrors, Skill.SkillSourceIdTaken, Skill.SkillImportFailed],
    }),
  )
  .add(
    HttpApiEndpoint.get("get", "/skill-sources/:sourceId", {
      params: { sourceId: Skill.SkillSourceId },
      success: Skill.SkillSourceDetail,
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/skill-sources/:sourceId", {
      params: { sourceId: Skill.SkillSourceId },
      payload: Skill.UpdateSkillSource,
      success: Skill.SkillSource,
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceNotGit, Skill.SkillImportFailed],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/skill-sources/:sourceId", {
      params: { sourceId: Skill.SkillSourceId },
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceInUse],
    }),
  )
  .add(
    HttpApiEndpoint.post("check", "/skill-sources/:sourceId/check", {
      params: { sourceId: Skill.SkillSourceId },
      success: Skill.SkillSource,
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillImportFailed, Skill.SkillSourceNotGit],
    }),
  )
  .add(
    HttpApiEndpoint.post("rollback", "/skill-sources/:sourceId/rollback", {
      params: { sourceId: Skill.SkillSourceId },
      payload: Skill.Rollback,
      success: Skill.SkillSource,
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound, Skill.SkillSourceNotGit],
    }),
  )
  .add(
    HttpApiEndpoint.get("contents", "/skill-sources/:sourceId/skills/:skillName/contents", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      query: Skill.SkillQuery,
      success: Skill.SkillContents,
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("history", "/skill-sources/:sourceId/skills/:skillName/history", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      success: Skill.SkillHistory,
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("upstream", "/skill-sources/:sourceId/skills/:skillName/upstream", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      success: Schema.NullOr(Skill.UpstreamStatus),
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("validate", "/skill-sources/validate", {
      payload: Skill.ValidateSkill,
      success: Skill.SkillValidation,
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("createSkill", "/skill-sources/skills", {
      payload: Skill.CreateLocalSkill,
      success: Skill.CreatedSkill,
      error: [
        ...configErrors,
        Session.InvalidRequest,
        Skill.SkillSourceNotFound,
        Skill.SkillSourceNotLocal,
        Skill.SkillSourceIdTaken,
        Skill.SkillExists,
        Skill.SkillInvalid,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("save", "/skill-sources/:sourceId/skills/:skillName/versions", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      payload: Skill.SaveSkill,
      success: Skill.SkillDetail,
      error: [
        ...configErrors,
        Skill.SkillSourceNotFound,
        Skill.SkillSourceNotLocal,
        Skill.SkillVersionNotFound,
        Skill.SkillEditConflict,
        Skill.SkillInvalid,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("restore", "/skill-sources/:sourceId/skills/:skillName/restore", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      payload: Skill.RestoreSkill,
      success: Skill.SkillDetail,
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceNotLocal, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteSkill", "/skill-sources/:sourceId/skills/:skillName", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceNotLocal, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("fork", "/skill-sources/:sourceId/skills/:skillName/fork", {
      params: { sourceId: Skill.SkillSourceId, skillName: Resource.SkillName },
      payload: Skill.ForkSkill,
      success: Skill.Forked,
      error: [
        ...configErrors,
        Skill.SkillSourceNotFound,
        Skill.SkillVersionNotFound,
        Skill.SkillSourceNotLocal,
        Skill.SkillSourceIdTaken,
        Skill.SkillExists,
        Skill.SkillInvalid,
      ],
    }),
  )
  .middleware(Session.Authentication);

const memoryErrors = [
  Organization.NoOrganization,
  Memory.MemoryNotFound,
  Memory.MemoryNameTaken,
  Memory.MemoryStale,
  Memory.MemoryInvalid,
] as const;

/** The signed-in person's memories, their history, and what a session would be told of them. */
export const MemoriesGroup = HttpApiGroup.make("memories")
  .add(
    HttpApiEndpoint.get("list", "/memories", {
      success: Schema.Array(Memory.Memory),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/memories", {
      payload: Memory.CreateMemory,
      success: Memory.Memory,
      error: [Organization.NoOrganization, Memory.MemoryNameTaken, Memory.MemoryInvalid],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/memories/:memoryId", {
      params: { memoryId: Memory.MemoryId },
      payload: Memory.UpdateMemory,
      success: Memory.Memory,
      error: memoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("delete", "/memories/:memoryId/delete", {
      params: { memoryId: Memory.MemoryId },
      payload: Schema.Struct({ version: Memory.Version }),
      error: memoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("versions", "/memories/:memoryId/versions", {
      params: { memoryId: Memory.MemoryId },
      success: Schema.Array(Memory.MemoryVersion),
      error: [Organization.NoOrganization, Memory.MemoryNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("restore", "/memories/:memoryId/restore", {
      params: { memoryId: Memory.MemoryId },
      payload: Schema.Struct({ version: Memory.Version }),
      success: Memory.Memory,
      error: memoryErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("catalog", "/memory-catalog", {
      payload: Memory.CatalogRequest,
      success: Memory.Catalog,
      error: [Organization.NoOrganization, Client.ClientNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("batches", "/memory-batches", {
      success: Schema.Array(Memory.Batch),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("undo", "/memory-batches/:batchId/undo", {
      params: { batchId: Memory.BatchId },
      success: Memory.Undone,
      error: [Organization.NoOrganization, Memory.BatchNotFound],
    }),
  )
  .middleware(Session.Authentication);

export const HubApi = HttpApi.make("agx-hub")
  .add(SystemGroup)
  .add(SessionGroup)
  .add(ClientsGroup)
  .add(OrganizationGroup)
  .add(InvitationsGroup)
  .add(OAuthGroup)
  .add(ResourcesGroup)
  .add(BundlesGroup)
  .add(ContextsGroup)
  .add(RulesGroup)
  .add(TeamsGroup)
  .add(SelectionGroup)
  .add(ServersGroup)
  .add(ConnectionsGroup)
  .add(CredentialsGroup)
  .add(UpstreamSignInsGroup)
  .add(SecretRequestsGroup)
  .add(ApprovalsGroup)
  .add(AuditGroup)
  .add(SkillsGroup)
  .add(MemoriesGroup)
  .prefix("/api");
