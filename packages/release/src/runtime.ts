import * as Layer from "effect/Layer";
import { GitHubLive } from "./GitHubLive.ts";
import { RegistryLive } from "./RegistryLive.ts";

/** GitHub and its container registry, built when a subcommand that needs them runs, so `--help` needs no token. */
export const PublishingLive = Layer.mergeAll(GitHubLive, RegistryLive);
