/**
 * Upgrades a database of agx hub before 0.3 to 0.3, once, before the 0.3 server first starts on it
 * (docs/hub/upgrading-0.3.md):
 *
 * ```sh
 * AGX_HUB_DATABASE_URL=… AGX_HUB_MASTER_KEY=… AGX_HUB_AUTH_SECRET=… AGX_HUB_SECRET=… \
 *   node packages/hub-server/scripts/upgrade-0.3.ts
 * ```
 *
 * `AGX_HUB_MASTER_KEY` and `AGX_HUB_AUTH_SECRET` are the secrets the database was used with; `AGX_HUB_SECRET` the one
 * 0.3 runs with. Everything happens in one transaction: on any failure nothing changes.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Redacted from "effect/Redacted";
import * as Database from "../src/Database.ts";
import * as RootSecret from "../src/RootSecret.ts";
import * as Upgrade from "./Upgrade.ts";

const program = Effect.gen(function* () {
  const masterKey = yield* Config.Redacted("AGX_HUB_MASTER_KEY");
  const bytes = yield* Effect.fromResult(Base64.decode(Redacted.value(masterKey).trim())).pipe(
    Effect.mapError((cause) => new Upgrade.UpgradeFailed({ step: "read AGX_HUB_MASTER_KEY as base64", cause })),
  );
  const authSecret = yield* Config.Redacted("AGX_HUB_AUTH_SECRET");
  const secret = yield* RootSecret.config;
  yield* Upgrade.upgrade({ masterKey: bytes, authSecret, secret });
  yield* Effect.logInfo("Upgraded the database to agx hub 0.3; start agx hub 0.3 with AGX_HUB_SECRET now");
}).pipe(Effect.provide(Database.layerClient));

NodeRuntime.runMain(program);
