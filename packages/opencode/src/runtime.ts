import * as NodeServices from "@effect/platform-node/NodeServices";
import { AgxClientLive } from "agx-client/AgxClient";
import { AgxConnectionLive } from "agx-client/AgxConnection";
import { SessionProviderClientLive } from "agx-client/SessionProviderClient";
import { Digest, SecureRandom } from "effect/crypto";
import * as Layer from "effect/Layer";

import { Configuration } from "./Configuration.ts";
import { SkillDeployerLive } from "./SkillDeployer.ts";

export const runtime = (configuration: Configuration["Service"]) =>
  Layer.mergeAll(
    AgxClientLive,
    SessionProviderClientLive,
    AgxConnectionLive(configuration.connection),
    SkillDeployerLive,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeServices.layer,
        Digest.layerWebCrypto,
        SecureRandom.layerWebCrypto,
        Layer.succeed(Configuration, configuration),
      ),
    ),
  );
