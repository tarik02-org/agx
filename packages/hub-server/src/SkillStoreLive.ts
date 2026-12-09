import * as Resource from "@agx-hub/domain/Resource";
import type * as Session from "@agx-hub/domain/Session";
import type * as Skill from "@agx-hub/domain/Skill";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as BlobStore from "./BlobStore.ts";
import * as EventBus from "./EventBus.ts";
import { ResourceStore } from "./ResourceStore.ts";
import * as SkillTree from "./SkillTree.ts";
import { SkillStore } from "./SkillStore.ts";
import type { File } from "./SkillStore.ts";

export const makeSkillStore = Effect.fn("makeSkillStore")(function* () {
  const resources = yield* ResourceStore;
  const blobs = yield* BlobStore.BlobStore;
  const events = yield* EventBus.EventBus;

  const putFiles = Effect.fn("SkillStore.putFiles")(function* (files: ReadonlyArray<File>) {
    const stored = yield* Effect.forEach(files, (file) =>
      Effect.map(blobs.put(file.bytes), (hash): Skill.ManifestFile => ({
        path: file.path,
        hash,
        size: file.bytes.byteLength,
        executable: file.executable,
      })),
    ).pipe(Effect.orDie);
    const manifest = yield* Schema.encodeEffect(SkillTree.ManifestJson)(SkillTree.manifestOf(stored));
    const hash: string = yield* blobs.put(new TextEncoder().encode(manifest)).pipe(Effect.orDie);
    return hash;
  });

  const insertSkillResource = Effect.fn("SkillStore.insertSkillResource")(function* (
    organizationId: Session.OrganizationId,
    sourceId: Skill.SkillSourceId,
    skill: { readonly name: string; readonly description: string },
    ownerId: Session.UserId | null,
  ) {
    const taken = yield* resources.ids(organizationId);
    const resourceId = Resource.skillResourceId(sourceId, skill.name, new Set(taken));
    const inserted = yield* resources.insert({
      organizationId,
      id: resourceId,
      name: skill.name,
      description: skill.description.slice(0, 2000),
      spec: Resource.ResourceSpec.cases.Skill.make({ sourceId, skillName: skill.name, servedName: skill.name }),
      ownerId,
      draft: false,
      tags: [],
    });
    if (!inserted) {
      return yield* Effect.die(`Resource ${resourceId} was taken while a skill was imported`);
    }
    return resourceId;
  });

  const announce = (organizationId: Session.OrganizationId, sourceId: Skill.SkillSourceId) =>
    events.publish(EventBus.Event.cases.SkillSourceUpdated.make({ organizationId, sourceId }));

  return SkillStore.of({ putFiles, insertSkillResource, announce });
});

export const SkillStoreLive: Layer.Layer<SkillStore, never, ResourceStore | BlobStore.BlobStore | EventBus.EventBus> =
  Layer.effect(SkillStore, makeSkillStore());
