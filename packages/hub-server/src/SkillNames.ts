/**
 * The names a selection's skills are served under. Skills are addressed by name (`skill://<name>/…`, `hub_get_skill`), and
 * each skill resource serves its skill under its served name (`Resource.servedNameOf`). When selected resources serve
 * different skills under one name, only one is served: the resource a more specific rule turned on, then the older
 * one. The selection engine ranks the resources and reports each one left out as a `SkillNameConflict` issue;
 * `SkillsServing` serves what is left.
 *
 * A served name other than the skill's own is served everywhere a name is: the entry's frontmatter and the `SKILL.md`
 * itself (`renameSkillMd`), since clients check that the two agree, with that file's digest and size. The same skill of
 * the same source served under one name by two resources is one skill, served once.
 */
import type * as Resource from "@agx-hub/domain/Resource";

/** A selected skill resource's skill and the name it is served under. */
export interface NamedRef {
  readonly resourceId: Resource.ResourceId;
  readonly sourceId: string;
  readonly skillName: string;
  readonly servedName: string;
}

/** A resource left out because `keptBy` serves another skill under the same name. */
export interface Conflict {
  readonly servedName: string;
  readonly resourceId: Resource.ResourceId;
  readonly keptBy: Resource.ResourceId;
}

/** The skills served, one per name, and the resources left out. */
export interface Resolved {
  readonly served: ReadonlyArray<NamedRef>;
  readonly conflicts: ReadonlyArray<Conflict>;
}

/**
 * The skills `ranked` serves, one per served name, and the resources left out. `ranked` lists the strongest claim to a
 * name first; refs to the skill already served under that name are dropped without a conflict.
 */
export const resolveNames = (ranked: ReadonlyArray<NamedRef>): Resolved => {
  const kept = new Map<string, NamedRef>();
  const conflicts: Array<Conflict> = [];
  for (const ref of ranked) {
    const owner = kept.get(ref.servedName);
    if (owner === undefined) {
      kept.set(ref.servedName, ref);
    } else if (owner.sourceId !== ref.sourceId || owner.skillName !== ref.skillName) {
      conflicts.push({ servedName: ref.servedName, resourceId: ref.resourceId, keptBy: owner.resourceId });
    }
  }
  return { served: [...kept.values()], conflicts };
};
