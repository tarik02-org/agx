import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as ApiToken from "./ApiToken.ts";
import * as Bundle from "./Bundle.ts";
import * as ContextTag from "./ContextTag.ts";
import * as Credential from "./Credential.ts";
import * as Machine from "./Machine.ts";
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
import * as ToolCall from "./ToolCall.ts";

export const Health = Schema.Struct({
  status: Schema.Literal("ok"),
  version: Schema.String,
});

export interface Health extends Schema.Schema.Type<typeof Health> {}

export const SystemGroup = HttpApiGroup.make("system")
  .add(HttpApiEndpoint.get("health", "/health", { success: Health }))
  .add(HttpApiEndpoint.get("signInOptions", "/sign-in/options", { success: Session.SignInOptions }));

export const SessionGroup = HttpApiGroup.make("session")
  .add(HttpApiEndpoint.get("me", "/me", { success: Session.Me }))
  .middleware(Session.Authentication);

export const MachinesGroup = HttpApiGroup.make("machines")
  .add(
    HttpApiEndpoint.get("list", "/machines", {
      query: Machine.MachinesQuery,
      success: Schema.Array(Machine.Machine),
      error: [Organization.NoOrganization, Session.Forbidden, Organization.MemberNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/machines", {
      payload: Machine.CreateMachine,
      success: Machine.Machine,
      error: [Machine.MachineNameTaken, Organization.NoOrganization],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/machines/:machineId", {
      params: { machineId: Machine.MachineId },
      payload: Machine.UpdateMachine,
      success: Machine.Machine,
      error: [Machine.MachineNotFound, Machine.MachineNameTaken],
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/machines/:machineId", {
      params: { machineId: Machine.MachineId },
      error: Machine.MachineNotFound,
    }),
  )
  .middleware(Session.Authentication);

export const TokensGroup = HttpApiGroup.make("tokens")
  .add(HttpApiEndpoint.get("list", "/tokens", { success: Schema.Array(ApiToken.ApiToken) }))
  .add(
    HttpApiEndpoint.post("create", "/tokens", {
      payload: ApiToken.CreateApiToken,
      success: ApiToken.CreatedApiToken,
      error: [Machine.MachineNotFound, Machine.MachineNameTaken, Organization.NoOrganization],
    }),
  )
  .add(
    HttpApiEndpoint.patch("update", "/tokens/:tokenId", {
      params: { tokenId: ApiToken.ApiTokenId },
      payload: ApiToken.UpdateApiToken,
      success: ApiToken.ApiToken,
      error: ApiToken.ApiTokenNotFound,
    }),
  )
  .add(
    HttpApiEndpoint.delete("revoke", "/tokens/:tokenId", {
      params: { tokenId: ApiToken.ApiTokenId },
      error: ApiToken.ApiTokenNotFound,
    }),
  )
  .add(HttpApiEndpoint.get("grants", "/oauth/grants", { success: Schema.Array(ApiToken.OAuthGrant) }))
  .add(
    HttpApiEndpoint.patch("updateGrant", "/oauth/grants/:machineId/:clientId", {
      params: { machineId: Machine.MachineId, clientId: Schema.String },
      payload: ApiToken.UpdateOAuthGrant,
      success: ApiToken.OAuthGrant,
      error: ApiToken.OAuthGrantNotFound,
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
    HttpApiEndpoint.patch("update", "/organization", {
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
    HttpApiEndpoint.patch("updateMember", "/organization/members/:memberId", {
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
  .add(
    HttpApiEndpoint.get("invitations", "/organization/invitations", {
      success: Schema.Array(Organization.Invitation),
      error: [Organization.NoOrganization, Session.Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("invite", "/organization/invitations", {
      payload: Organization.CreateInvitation,
      success: Organization.Invitation,
      error: [Organization.NoOrganization, Session.Forbidden, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.delete("cancelInvitation", "/organization/invitations/:invitationId", {
      params: { invitationId: Organization.InvitationId },
      error: [Organization.InvitationNotFound, Session.Forbidden],
    }),
  )
  .add(
    HttpApiEndpoint.post("resendInvitation", "/organization/invitations/:invitationId/resend", {
      params: { invitationId: Organization.InvitationId },
      success: Organization.Invitation,
      error: [Organization.NoOrganization, Organization.InvitationNotFound, Session.Forbidden, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.post("acceptInvitation", "/invitations/:invitationId/accept", {
      params: { invitationId: Organization.InvitationId },
      error: [Organization.InvitationNotFound, Session.InvalidRequest],
    }),
  )
  .middleware(Session.Authentication);

/** Read without a session: the invitation page shows who invited whom before the invitee signs in. */
export const InvitationsGroup = HttpApiGroup.make("invitations").add(
  HttpApiEndpoint.get("get", "/invitations/:invitationId", {
    params: { invitationId: Organization.InvitationId },
    success: Organization.InvitationDetails,
    error: Organization.InvitationNotFound,
  }),
);

export const OAuthGroup = HttpApiGroup.make("oauth")
  .add(
    HttpApiEndpoint.get("client", "/oauth/clients/:clientId", {
      params: { clientId: Schema.String },
      success: OAuthConsent.OAuthClientInfo,
      error: Session.InvalidRequest,
    }),
  )
  .add(
    HttpApiEndpoint.post("consent", "/oauth/consent", {
      payload: OAuthConsent.ConsentDecision,
      success: OAuthConsent.ConsentRedirect,
      error: [Session.InvalidRequest, Machine.MachineNotFound, Machine.MachineNameTaken, Organization.NoOrganization],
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
      error: [...configErrors, Resource.ResourceIdTaken],
    }),
  )
  .add(
    HttpApiEndpoint.put("update", "/resources/:resourceId", {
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
        Team.TeamNotFound,
        Machine.MachineNotFound,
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
        Team.TeamNotFound,
        Machine.MachineNotFound,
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
        Team.TeamNotFound,
        Machine.MachineNotFound,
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
        Team.TeamNotFound,
        Machine.MachineNotFound,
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
    HttpApiEndpoint.patch("update", "/teams/:teamId", {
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
      error: [Organization.NoOrganization, Session.Forbidden, Organization.MemberNotFound, Machine.MachineNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("contextTags", "/selection/context-tags", {
      success: Schema.Array(ContextTag.KnownTag),
      error: Organization.NoOrganization,
    }),
  )
  .middleware(Session.Authentication);

/**
 * Credentials for upstream MCP servers: shared ones (owners and admins manage them) and the signed-in user's personal
 * connections, with the OAuth sign-in that fills either.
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
    HttpApiEndpoint.put("update", "/credentials/:credentialId", {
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
  .add(
    HttpApiEndpoint.get("connections", "/connections", {
      success: Schema.Array(Credential.ServerConnections),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.put("connect", "/connections/:resourceId/:connection", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      payload: Credential.PersonalSecretInput,
      success: Credential.ServerConnections,
      error: [Organization.NoOrganization, Resource.ResourceNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.patch("renameConnection", "/connections/:resourceId/:connection", {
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
    HttpApiEndpoint.put("reorderConnections", "/servers/:resourceId/connection-order", {
      params: { resourceId: Resource.ResourceId },
      payload: Credential.ReorderConnections,
      success: Credential.ServerConnections,
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("disconnect", "/connections/:resourceId/:connection", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("authorizeConnection", "/connections/:resourceId/:connection/authorize", {
      params: { resourceId: Resource.ResourceId, connection: Resource.ConnectionName },
      payload: Credential.StartAuthorization,
      success: Credential.Authorization,
      error: [Organization.NoOrganization, Resource.ResourceNotFound, Credential.OAuthFailed, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.post("complete", "/oauth/upstream/complete", {
      payload: Credential.CompleteAuthorization,
      success: Credential.Credential,
      error: [Organization.NoOrganization, Credential.OAuthFailed],
    }),
  )
  .add(
    HttpApiEndpoint.put("setClientSecret", "/servers/:resourceId/client-secret", {
      params: { resourceId: Resource.ResourceId },
      payload: Credential.ClientSecret,
      error: [...configErrors, Resource.ResourceNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("probe", "/servers/probe", {
      payload: ServerProbe.ProbeRequest,
      success: ServerProbe.ProbeResult,
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.get("tools", "/servers/:resourceId/tools", {
      params: { resourceId: Resource.ResourceId },
      query: Credential.ToolsQuery,
      success: Credential.ServerTools,
      error: [Organization.NoOrganization, Resource.ResourceNotFound],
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

/** The approvals the signed-in user's `ask` tool calls wait for, and the audit log of upstream tool calls. */
export const ToolCallsGroup = HttpApiGroup.make("toolCalls")
  .add(
    HttpApiEndpoint.get("approvals", "/approvals", {
      success: Schema.Array(ToolCall.Approval),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.post("decide", "/approvals/:approvalId", {
      params: { approvalId: ToolCall.ApprovalId },
      payload: ToolCall.Decision,
      success: ToolCall.Approval,
      error: [Organization.NoOrganization, ToolCall.ApprovalNotFound, Session.InvalidRequest],
    }),
  )
  .add(
    HttpApiEndpoint.get("audit", "/audit", {
      query: ToolCall.AuditQuery,
      success: Schema.Array(ToolCall.AuditEntry),
      error: Organization.NoOrganization,
    }),
  )
  .add(
    HttpApiEndpoint.get("auditFacets", "/audit/facets", {
      success: ToolCall.AuditFacets,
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
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
      query: Skill.SkillQuery,
      success: Skill.SkillContents,
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("history", "/skill-sources/:sourceId/skills/:skillName/history", {
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
      success: Skill.SkillHistory,
      error: [Organization.NoOrganization, Skill.SkillSourceNotFound, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.get("upstream", "/skill-sources/:sourceId/skills/:skillName/upstream", {
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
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
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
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
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
      payload: Skill.RestoreSkill,
      success: Skill.SkillDetail,
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceNotLocal, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteSkill", "/skill-sources/:sourceId/skills/:skillName", {
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
      error: [...configErrors, Skill.SkillSourceNotFound, Skill.SkillSourceNotLocal, Skill.SkillVersionNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.post("fork", "/skill-sources/:sourceId/skills/:skillName/fork", {
      params: { sourceId: Skill.SkillSourceId, skillName: Skill.SkillName },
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

export const HubApi = HttpApi.make("agx-hub")
  .add(SystemGroup)
  .add(SessionGroup)
  .add(MachinesGroup)
  .add(TokensGroup)
  .add(OrganizationGroup)
  .add(InvitationsGroup)
  .add(OAuthGroup)
  .add(ResourcesGroup)
  .add(BundlesGroup)
  .add(RulesGroup)
  .add(TeamsGroup)
  .add(SelectionGroup)
  .add(CredentialsGroup)
  .add(SecretRequestsGroup)
  .add(ToolCallsGroup)
  .add(SkillsGroup)
  .prefix("/api");
