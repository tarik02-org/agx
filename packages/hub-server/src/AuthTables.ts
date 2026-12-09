/**
 * How Better Auth's tables are named in agx hub's database: plural snake_case tables and snake_case columns, like
 * agx hub's own. `Auth` hands these to Better Auth, which migrates its tables under them.
 */
/** Better Auth's models and fields under agx hub's names; fields whose name is one word already keep it. */
export const names = {
  user: {
    modelName: "users",
    fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
  },
  session: {
    modelName: "sessions",
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      userId: "user_id",
    },
  },
  account: {
    modelName: "accounts",
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  verification: {
    modelName: "verifications",
    fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
  },
  organization: {
    session: { fields: { activeOrganizationId: "active_organization_id", activeTeamId: "active_team_id" } },
    organization: { modelName: "organizations", fields: { createdAt: "created_at" } },
    member: {
      modelName: "members",
      fields: { organizationId: "organization_id", userId: "user_id", createdAt: "created_at" },
    },
    invitation: {
      modelName: "invitations",
      fields: {
        organizationId: "organization_id",
        teamId: "team_id",
        expiresAt: "expires_at",
        createdAt: "created_at",
        inviterId: "inviter_id",
      },
    },
    team: {
      modelName: "teams",
      fields: {
        organizationId: "organization_id",
        memberCount: "member_count",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    teamMember: {
      modelName: "team_members",
      fields: { teamId: "team_id", userId: "user_id", membershipKey: "membership_key", createdAt: "created_at" },
    },
  },
  twoFactor: {
    user: { fields: { twoFactorEnabled: "two_factor_enabled" } },
    twoFactor: {
      modelName: "two_factors",
      fields: {
        backupCodes: "backup_codes",
        userId: "user_id",
        failedVerificationCount: "failed_verification_count",
        lockedUntil: "locked_until",
      },
    },
  },
  passkey: {
    passkey: {
      modelName: "passkeys",
      fields: {
        publicKey: "public_key",
        userId: "user_id",
        credentialID: "credential_id",
        deviceType: "device_type",
        backedUp: "backed_up",
        createdAt: "created_at",
      },
    },
  },
  oauthProvider: {
    oauthClient: {
      modelName: "oauth_clients",
      fields: {
        clientId: "client_id",
        clientSecret: "client_secret",
        clientDiscoveryId: "client_discovery_id",
        skipConsent: "skip_consent",
        enableEndSession: "enable_end_session",
        subjectType: "subject_type",
        clientCredentialsScopes: "client_credentials_scopes",
        userId: "user_id",
        createdAt: "created_at",
        updatedAt: "updated_at",
        softwareId: "software_id",
        softwareVersion: "software_version",
        softwareStatement: "software_statement",
        redirectUris: "redirect_uris",
        postLogoutRedirectUris: "post_logout_redirect_uris",
        backchannelLogoutUri: "backchannel_logout_uri",
        backchannelLogoutSessionRequired: "backchannel_logout_session_required",
        tokenEndpointAuthMethod: "token_endpoint_auth_method",
        applicationType: "application_type",
        jwksUri: "jwks_uri",
        grantTypes: "grant_types",
        responseTypes: "response_types",
        requirePKCE: "require_pkce",
        dpopBoundAccessTokens: "dpop_bound_access_tokens",
        referenceId: "reference_id",
      },
    },
    oauthAccessToken: {
      modelName: "oauth_access_tokens",
      fields: {
        clientId: "client_id",
        sessionId: "session_id",
        userId: "user_id",
        referenceId: "reference_id",
        authorizationCodeId: "authorization_code_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        refreshId: "refresh_id",
        expiresAt: "expires_at",
        createdAt: "created_at",
      },
    },
    oauthRefreshToken: {
      modelName: "oauth_refresh_tokens",
      fields: {
        clientId: "client_id",
        sessionId: "session_id",
        userId: "user_id",
        referenceId: "reference_id",
        authorizationCodeId: "authorization_code_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        expiresAt: "expires_at",
        createdAt: "created_at",
        rotatedAt: "rotated_at",
        rotationReplayResponse: "rotation_replay_response",
        rotationReplayExpiresAt: "rotation_replay_expires_at",
        authTime: "auth_time",
      },
    },
    oauthConsent: {
      modelName: "oauth_consents",
      fields: {
        clientId: "client_id",
        userId: "user_id",
        referenceId: "reference_id",
        requestedUserInfoClaims: "requested_user_info_claims",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    oauthResource: {
      modelName: "oauth_resources",
      fields: {
        accessTokenTtl: "access_token_ttl",
        refreshTokenTtl: "refresh_token_ttl",
        signingAlgorithm: "signing_algorithm",
        signingKeyId: "signing_key_id",
        allowedScopes: "allowed_scopes",
        customClaims: "custom_claims",
        dpopBoundAccessTokensRequired: "dpop_bound_access_tokens_required",
        createdAt: "created_at",
        updatedAt: "updated_at",
        policyVersion: "policy_version",
      },
    },
    oauthClientResource: {
      modelName: "oauth_client_resources",
      fields: { clientId: "client_id", resourceId: "resource_id", createdAt: "created_at" },
    },
    oauthClientAssertion: { modelName: "oauth_client_assertions", fields: { expiresAt: "expires_at" } },
  },
} as const;
