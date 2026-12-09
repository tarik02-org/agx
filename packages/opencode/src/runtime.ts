import * as NodeServices from "@effect/platform-node/NodeServices";
import { AgxClientLive } from "agx-client/AgxClientLive";
import { AgxConnectionLive } from "agx-client/AgxConnectionLive";
import { SessionProviderClientLive } from "agx-client/SessionProviderClientLive";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";

import { Configuration } from "./Configuration.ts";
import { SkillDeployerLive } from "./SkillDeployerLive.ts";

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
