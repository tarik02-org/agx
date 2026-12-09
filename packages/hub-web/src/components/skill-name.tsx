/**
 * How the app names a skill: `$name`, the way a person invokes it in a harness. A source's skill shows its own name;
 * a skill resource, what harnesses get, shows the name it is served under.
 */
import * as Resource from "@agx-hub/domain/Resource";
import { cn } from "#/lib/utils.ts";

export const skillLabel = (name: string): string => `$${name}`;

export function SkillName({ name, className }: { readonly name: string; readonly className?: string | undefined }) {
  return <span className={cn("font-mono", className)}>{skillLabel(name)}</span>;
}

/** The name harnesses get a skill resource's skill under; `undefined` for other kinds and unlinked skills. */
export const servedSkillName = (resource: Resource.Resource): string | undefined => {
  const skill = Resource.skillSpecOf(resource.spec);
  return skill === undefined ? undefined : (Resource.servedNameOf(skill) ?? undefined);
};

/** A resource's label as text: a skill resource as `$served`, anything else by its name. */
export const resourceLabel = (resource: Resource.Resource): string => {
  const served = servedSkillName(resource);
  return served === undefined ? resource.name : skillLabel(served);
};

/** A resource's label: a skill resource as `$served` in monospace, anything else by its name. */
export function ResourceName({
  resource,
  className,
}: {
  readonly resource: Resource.Resource;
  readonly className?: string | undefined;
}) {
  const served = servedSkillName(resource);
  return served === undefined ? (
    <span className={className}>{resource.name}</span>
  ) : (
    <SkillName name={served} className={className} />
  );
}
