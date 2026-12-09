import * as Audit from "@agx-hub/domain/Audit";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as MemberAccess from "./MemberAccess.ts";
import { AuditLog } from "./AuditLog.ts";
import type { Call } from "./AuditLog.ts";
import { AuditStore } from "./AuditStore.ts";
import type { Scope } from "./AuditStore.ts";

/** The calls a member may see: owners and admins the organization's, members their own (`userId`). */
const visibleTo = (member: MemberAccess.Member): Scope => ({
  organizationId: member.membership.id,
  userId: MemberAccess.isManager(member.membership) ? null : member.userId,
});

export const makeAuditLog = Effect.fn("makeAuditLog")(function* () {
  const store = yield* AuditStore;

  const record = Effect.fn("AuditLog.record")(function* (call: Call, outcome: Audit.Outcome, durationMs: number) {
    yield* store.insert({
      organizationId: call.organizationId,
      userId: call.userId,
      client: call.client,
      agent: call.agent ?? Audit.unknownAgent,
      resourceId: call.resourceId,
      tool: call.tool,
      outcome,
      durationMs: Math.max(0, Math.round(durationMs)),
    });
  });

  const list = Effect.fn("AuditLog.list")(function* (
    member: MemberAccess.Member,
    limit: number,
    filter: Audit.Filter = {},
  ) {
    return yield* store.list({ scope: visibleTo(member), limit, filter });
  });

  const facets = Effect.fn("AuditLog.facets")(function* (member: MemberAccess.Member) {
    return yield* store.facets(visibleTo(member));
  });

  return AuditLog.of({ record, list, facets });
});

export const AuditLogLive: Layer.Layer<AuditLog, never, AuditStore> = Layer.effect(AuditLog, makeAuditLog());
