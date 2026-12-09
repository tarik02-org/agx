/**
 * Using one skill of a source: whether you have it on, and one click to add it to your setup (a skill resource of
 * yours, on for you) or turn on the one that exists.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { Check, Plus } from "lucide-react";
import * as Api from "#/api/Api.ts";

import { useMine, sharingChanges, useTurnOnForMe } from "#/components/sharing.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

function TurnOn({ resource }: { readonly resource: Resource.Resource }) {
  const mine = useMine(resource);
  const turnOn = useTurnOnForMe(resource);
  return mine ? (
    <Link
      to="/catalog/$resourceId"
      params={{ resourceId: resource.id }}
      search={{}}
      className={cn(buttonVariants({ variant: "outline" }))}
    >
      <Check />
      In your setup
    </Link>
  ) : (
    <>
      <Button disabled={turnOn.isPending} onClick={() => turnOn.mutate()}>
        <Plus />
        Turn on for me
      </Button>
    </>
  );
}

export function UseSkillButton({
  sourceId,
  skillName,
  description,
}: {
  readonly sourceId: string;
  readonly skillName: string;
  readonly description: string;
}) {
  const resources = useQuery(Api.resources);
  const existing = (resources.data ?? []).find(
    (resource) =>
      Resource.ResourceSpec.guards.Skill(resource.spec) &&
      resource.spec.sourceId === sourceId &&
      resource.spec.skillName === skillName,
  );
  const add = useMutation({
    mutationFn: () =>
      Api.run((api) =>
        Effect.gen(function* () {
          const taken = new Set((resources.data ?? []).map((resource) => resource.id));
          const created = yield* api.resources.create({
            payload: {
              id: Resource.ResourceId.make(Resource.uniqueSlug(Resource.slugify(skillName) || "skill", taken)),
              name: skillName,
              description: description.slice(0, 2000),
              spec: Resource.ResourceSpec.cases.Skill.make({ sourceId, skillName, servedName: skillName }),
              personal: true,
            },
          });
          return yield* api.resources.share({
            params: { resourceId: created.id },
            payload: Resource.ShareResource.cases.Me.make({}),
          });
        }),
      ),
    meta: { error: { title: "Could not add the skill" }, invalidates: sharingChanges },
  });
  if (existing !== undefined) {
    return <TurnOn resource={existing} />;
  }
  return (
    <>
      <Button disabled={add.isPending || resources.isPending} onClick={() => add.mutate()}>
        <Plus />
        {add.isPending ? "Adding…" : "Use this skill"}
      </Button>
    </>
  );
}
