import * as Context from "effect/Context";
import type * as Repository from "./Repository.ts";

/** The repository a publishing command works on, read from `GITHUB_REPOSITORY` where its layers are built. */
export class CurrentRepository extends Context.Service<CurrentRepository, Repository.Repository>()(
  "agx-release/CurrentRepository",
) {}
