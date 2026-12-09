import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Credential from "./Credential.ts";
import * as Repository from "./Repository.ts";
import { GitHubClientLive } from "./GitHubClientLive.ts";
import { GitHubUploadsLive } from "./GitHubUploadsLive.ts";
import { RegistryClientLive } from "./RegistryClientLive.ts";
import { CurrentRepository } from "./CurrentRepository.ts";

/**
 * The repository, GitHub's API and its container registry, built when a subcommand that needs them runs, so `--help`
 * needs no token.
 */
export const PublishingLive = Layer.unwrap(
  Effect.gen(function* () {
    const repository = yield* Repository.config;
    const token = yield* Repository.token;
    const baseUrl = yield* Config.String("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com"));
    const credential = Credential.Credential.Bearer({ token });
    return Layer.mergeAll(
      Layer.succeed(CurrentRepository, repository),
      GitHubClientLive({ baseUrl, credential }),
      GitHubUploadsLive({ credential }),
      // ghcr.io's token service takes the GitHub token as a password, under any user name.
      RegistryClientLive({
        baseUrl: `https://${Repository.registry}`,
        credential: Credential.Credential.Basic({ username: "agx-release", password: token }),
      }),
    );
  }),
);
