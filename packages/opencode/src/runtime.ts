import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AgxClient from "agx-client/AgxClient";
import * as AgxConnection from "agx-client/AgxConnection";
import * as SessionProviderClient from "agx-client/SessionProviderClient";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Layer from "effect/Layer";

import { Configuration } from "./Configuration.ts";
import { SkillDeployerLive } from "./SkillDeployer.ts";

export const runtime = (configuration: Configuration["Service"]) =>
  Layer.mergeAll(
    AgxClient.AgxClientLive,
    SessionProviderClient.SessionProviderClientLive,
    AgxConnection.AgxConnectionLive(configuration.connection),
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
