import * as Option from "effect/Option";
import * as Changesets from "./Changesets.ts";
import type * as Version from "./Version.ts";

/** The hub's image as pushed: where, under which tags, and its index's digest. */
export interface PushedImage {
  /** `ghcr.io/<owner>/agx-hub`. */
  readonly name: string;
  readonly tags: ReadonlyArray<string>;
  /** `sha256:…`. */
  readonly digest: string;
}

/** The release notes' section on the hub's image: how to pull it, by tag and pinned by digest. */
export const imageSection = (image: PushedImage): string => {
  const [tag = "latest"] = image.tags;
  return [
    "## agx hub image",
    "",
    "```sh",
    `docker pull ${image.name}:${tag}`,
    "```",
    "",
    `Pinned: \`${image.name}@${image.digest}\``,
    "",
    `Tags: ${image.tags.map((each) => `\`${each}\``).join(", ")}. Platforms: \`linux/amd64\`, \`linux/arm64\`.`,
  ].join("\n");
};

/**
 * A GitHub release's notes: a release's `CHANGELOG.md` entry, or what a nightly or preview was built from, then its
 * image.
 */
export const render = (plan: Version.Plan, changelog: string, image: PushedImage): string => {
  const intro = ((): string => {
    switch (plan.kind) {
      case "release":
        return Option.getOrElse(Changesets.entryOf(changelog, plan.version), () => `Version ${plan.version}.`);
      case "nightly":
        return `Built from ${plan.sha} on master. Version ${plan.version}; not a stable release.`;
      case "preview":
        return (
          `Built from ${plan.sha} of #${plan.pullRequest ?? 0}. Version ${plan.version}; not a release. ` +
          `Deleted when #${plan.pullRequest ?? 0} is closed.`
        );
    }
  })();
  return `${intro}\n\n${imageSection(image)}\n`;
};
