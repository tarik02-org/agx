import * as Skill from "@agx-hub/domain/Skill";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Pencil, Plus, RefreshCw, Trash2, Undo2 } from "lucide-react";
import { useState } from "react";
import * as Api from "#/api/Api.ts";
import { decodeParams } from "#/lib/route-params.ts";
import { runtime } from "#/api/runtime.ts";
import * as Skills from "#/api/Skills.ts";
import { useChangesSource } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { filled, formSchema, submitHandler, useAppForm } from "#/components/form.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import {
  CommitLabel,
  formatBytes,
  OriginLabel,
  PolicyLabel,
  ProblemList,
  StatusBadge,
  VersionNote,
} from "#/components/skills.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { SkillName } from "#/components/skill-name.tsx";
import { CredentialSearch, GitSourceFields, gitSourceFields, subpathOf } from "#/components/skill-source-fields.tsx";
import { Card, CardContent, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { DialogBody, DialogDescription, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "#/components/ui/table.tsx";

const SourceDialogs = Schema.Struct({
  /** The edit dialog of the source (its name; a Git source's directory, policy, ref and credential) is open. */
  edit: Schema.optional(Schema.Literal("source")),
  /** The delete confirmation of the source is open. */
  delete: Schema.optional(Schema.Literal("source")),
  /** The confirmation of moving the lock to this import's commit is open. */
  rollback: Schema.optional(Schema.String),
});

/** Over the edit dialog: the new-credential dialog of its Credential field. */
const SourceSearch = Schema.Struct({ ...SourceDialogs.fields, ...CredentialSearch.fields });

const SourceParams = Schema.Struct({ sourceId: Skill.SkillSourceId });

export const Route = createFileRoute("/skills/$sourceId/")({
  params: { parse: decodeParams(SourceParams) },
  // Annotated: inferring the parsed parameters from `head` too leaves them untyped.
  head: ({ params }: { readonly params: typeof SourceParams.Type }) => ({
    meta: [{ title: pageTitle(params.sourceId) }],
  }),
  validateSearch: Schema.toStandardSchemaV1(SourceSearch),
  component: SkillSourceDetail,
});

function SkillSourceDetail() {
  const { sourceId } = Route.useParams();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const dialogs = useSearchDialogs(SourceDialogs);
  const search = dialogs.value;
  const changes = useChangesSource();
  const detail = useQuery(Api.skillSource(sourceId));
  const manages = detail.data !== undefined && changes(detail.data.source.ownerId);
  const credentials = useQuery(Api.credentials);
  const credentialName = (id: string) => credentials.data?.find((credential) => credential.id === id)?.name ?? id;
  const check = useMutation({
    mutationFn: () => runtime.runPromise(Skills.check(sourceId)),
    meta: { error: { title: "Could not check for updates" }, invalidates: [Api.keys.skillSources] },
  });
  const closeDialog = dialogs.close;
  const openDialog = dialogs.open;

  const source = detail.data?.source;
  const local = source !== undefined && Skill.isLocal(source);
  return (
    <>
      <PageHeader
        title={source?.name ?? sourceId}
        description={
          (local
            ? "A local source: its skills are kept and edited in agx hub, every save a new version."
            : "A skill source, its lock and its import history.") +
          (source?.ownerId === null || source === undefined
            ? ""
            : " It is personal: its skills are its owner's until an owner or admin shares them.")
        }
        crumbs={[{ label: "Skills", link: { to: "/skills" } }]}
      >
        {manages && local ? (
          <Button onClick={() => void navigate({ to: "/skills/new", search: { source: sourceId } })}>
            <Plus />
            New skill
          </Button>
        ) : null}
      </PageHeader>
      <LoadAlert query={detail} what="the skill source" />
      {detail.isPending ? <Loading /> : null}
      {source === undefined ? null : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-3">
                {local ? "Latest version" : "Lock"}
                <StatusBadge source={source} />
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3 text-sm">
              <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1">
                {source.git === null ? (
                  <>
                    <dt className="text-muted-foreground">Kind</dt>
                    <dd>
                      <PolicyLabel source={source} />
                    </dd>
                    <dt className="text-muted-foreground">Served</dt>
                    <dd>
                      <CommitLabel commit={source.lockedCommit} />
                    </dd>
                  </>
                ) : (
                  <>
                    <dt className="text-muted-foreground">Repository</dt>
                    <dd className="font-mono text-xs break-all">{source.git.repositoryUrl}</dd>
                    <dt className="text-muted-foreground">Directory</dt>
                    <dd className="font-mono text-xs">{source.git.subpath === "" ? "(root)" : source.git.subpath}</dd>
                    <dt className="text-muted-foreground">Updates</dt>
                    <dd>
                      <PolicyLabel source={source} />
                    </dd>
                    <dt className="text-muted-foreground">Locked at</dt>
                    <dd>
                      <CommitLabel commit={source.lockedCommit} />
                      {source.lockedRef === null ? null : (
                        <span className="ml-2 font-mono text-xs text-muted-foreground">{source.lockedRef}</span>
                      )}
                    </dd>
                    {source.git.credentialId === null ? null : (
                      <>
                        <dt className="text-muted-foreground">Credential</dt>
                        <dd>{credentialName(source.git.credentialId)}</dd>
                      </>
                    )}
                    <dt className="text-muted-foreground">Latest</dt>
                    <dd>
                      <CommitLabel commit={source.latestCommit} />
                      {source.git.policy === "pinned" &&
                      source.latestCommit !== null &&
                      source.latestCommit !== source.lockedCommit ? (
                        <span className="ml-2 text-muted-foreground">
                          {source.git.ref} now points here; the pin stays on the locked commit
                        </span>
                      ) : null}
                    </dd>
                    <dt className="text-muted-foreground">Last check</dt>
                    <dd>
                      {source.lastCheckedAt === null ? "never" : formatDate(source.lastCheckedAt)}
                      {source.lastCheckError === null ? null : (
                        <span className="ml-2 text-muted-foreground">failed: {source.lastCheckError}</span>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              {manages ? (
                <div className="flex flex-wrap gap-2">
                  {local ? null : (
                    <Button variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>
                      <RefreshCw />
                      {check.isPending ? "Checking…" : "Check now"}
                    </Button>
                  )}
                  <Button variant="outline" onClick={() => openDialog({ edit: "source" })}>
                    <Pencil />
                    Edit
                  </Button>
                  <Button variant="ghost" onClick={() => openDialog({ delete: "source" })}>
                    <Trash2 />
                    Delete
                  </Button>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card className="py-0">
            {source.skills.length === 0 ? (
              <p className="px-4 py-6 text-sm text-muted-foreground">
                No skills yet.{local && manages ? " Create one, or fork one from another source's skill page." : null}
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Skill</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className="pr-4">Files</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {source.skills.map((skill) => (
                    <TableRow key={skill.name}>
                      <TableCell className="pl-4">
                        <Link
                          to="/skills/$sourceId/$skillName"
                          params={{ sourceId, skillName: skill.name }}
                          className="font-medium hover:underline"
                        >
                          <SkillName name={skill.name} />
                        </Link>
                        <div className="font-mono text-xs text-muted-foreground">
                          {skill.origin === null ? skill.path : <OriginLabel origin={skill.origin} />}
                        </div>
                      </TableCell>
                      <TableCell className="max-w-md whitespace-normal">
                        <div className="line-clamp-2">{skill.description}</div>
                      </TableCell>
                      <TableCell className="pr-4 text-xs text-muted-foreground">
                        {skill.files} · {formatBytes(skill.bytes)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>

          <section>
            <h2 className="mb-2 text-sm font-medium">History</h2>
            <Card className="py-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">{local ? "Version" : "Commit"}</TableHead>
                    <TableHead>{local ? "Change" : "From"}</TableHead>
                    <TableHead>{local ? "Saved" : "Imported"}</TableHead>
                    <TableHead>Skills</TableHead>
                    {manages && !local ? <TableHead className="w-0 pr-4" /> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(detail.data?.imports ?? []).map((entry) => (
                    <TableRow key={entry.commit}>
                      <TableCell className="pl-4">
                        <CommitLabel commit={entry.commit} />
                        {entry.commit === source.lockedCommit ? (
                          <Badge className="ml-2" variant="default">
                            {local ? "latest" : "locked"}
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <VersionNote author={entry.author} message={entry.message} resolvedRef={entry.resolvedRef} />
                      </TableCell>
                      <TableCell className="text-xs">{formatDate(entry.importedAt)}</TableCell>
                      <TableCell className="whitespace-normal">
                        {entry.skills.length}
                        <ProblemList problems={entry.problems} />
                      </TableCell>
                      {manages && !local ? (
                        <TableCell className="pr-4">
                          {entry.commit === source.lockedCommit ? null : (
                            <Button size="sm" variant="outline" onClick={() => openDialog({ rollback: entry.commit })}>
                              <Undo2 />
                              {entry.commit === source.latestCommit ? "Use latest" : "Roll back"}
                            </Button>
                          )}
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </section>
        </div>
      )}
      <RouteDialog
        value={manages ? (search.edit === undefined ? undefined : source) : undefined}
        onClose={closeDialog}
        className="sm:max-w-2xl"
      >
        {(shown) => <EditSource source={shown} onSaved={closeDialog} />}
      </RouteDialog>
      <ConfirmDialog
        value={manages && search.delete === "source" ? source : undefined}
        onClose={closeDialog}
        // Away first: refreshing the source while its page is open would show it missing.
        onDone={() =>
          void navigate({ to: "/skills", replace: true }).then(() => {
            queryClient.removeQueries({ queryKey: Api.keys.skillSource(sourceId) });
            return Promise.all([
              queryClient.invalidateQueries({ queryKey: Api.keys.skillSources }),
              queryClient.invalidateQueries({ queryKey: Api.keys.resources }),
            ]);
          })
        }
        title={(shown) => `Delete ${shown.name}?`}
        description={(shown) =>
          Skill.isLocal(shown)
            ? "Its skills and every saved version go with it; resources that serve them stop working."
            : "Its import history goes with it; resources that serve its skills stop working."
        }
        confirmLabel="Delete source"
        pendingLabel="Deleting…"
        errorTitle={(shown) => `Could not delete ${shown.name}`}
        onConfirm={() => runtime.runPromise(Skills.remove(sourceId))}
      />
      <ConfirmDialog
        value={manages && !local ? detail.data.imports.find((entry) => entry.commit === search.rollback) : undefined}
        onClose={closeDialog}
        destructive={false}
        title={(entry) =>
          entry.commit === source?.latestCommit
            ? "Lock the latest import?"
            : `Roll back to ${entry.commit.slice(0, 12)}?`
        }
        description={() =>
          "Harnesses are served this version's skills from now on. The source keeps following its update policy, so a later check may move it again."
        }
        confirmLabel={source?.latestCommit === search.rollback ? "Use latest" : "Roll back"}
        pendingLabel="Changing…"
        errorTitle={() => "Could not change the locked version"}
        onConfirm={(entry) => runtime.runPromise(Skills.rollback(sourceId, entry.commit))}
        invalidates={[Api.keys.skillSources]}
      />
    </>
  );
}

const isSubpath = Schema.is(Skill.Subpath);

const EditSourceForm = formSchema(
  {
    name: Schema.String,
    subpath: Schema.String,
    policy: Skill.UpdatePolicy,
    ref: Schema.String,
    /** A shared bearer or headers credential's ID; `""` for a public repository. */
    credential: Schema.String,
  },
  (value) => [
    [["name"], filled(value.name), "Give it a name"],
    [["subpath"], isSubpath(subpathOf(value.subpath)), "Use a relative directory, without .. or leading slashes"],
    [["ref"], filled(value.ref), "Name the branch, range or commit"],
  ],
);

/**
 * Edits a source. A Git source's directory, policy and ref are imported at once and the lock moves there, as a check
 * would; a credential alone is tried against the repository. A failed import changes nothing.
 */
function EditSource({ source, onSaved }: { readonly source: Skill.SkillSource; readonly onSaved: () => void }) {
  const git = source.git;
  const save = useMutation({
    meta: { error: { title: "Could not save the source" }, invalidates: [Api.keys.skillSources] },
    // The server imports only what changed; the fields that stayed are sent as they are.
    mutationFn: (value: typeof EditSourceForm.Type) => {
      const payload: Skill.UpdateSkillSource =
        git === null
          ? { name: value.name.trim() }
          : {
              name: value.name.trim(),
              subpath: subpathOf(value.subpath),
              policy: value.policy,
              ref: value.ref.trim(),
              credentialId: value.credential === "" ? null : value.credential,
            };
      return runtime.runPromise(Skills.update(source.id, payload));
    },
  });
  const [defaultValues] = useState<typeof EditSourceForm.Type>(() => ({
    name: source.name,
    subpath: git?.subpath ?? "",
    policy: git?.policy ?? "branch",
    ref: git?.ref ?? "",
    credential: git?.credentialId ?? "",
  }));
  const form = useAppForm({
    defaultValues,
    validators: { onChange: EditSourceForm },
    onSubmit: ({ value }) => save.mutateAsync(value).then(onSaved, () => undefined),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader
        actions={
          <form.AppForm>
            <form.SubmitButton pendingLabel={git === null ? "Saving…" : "Saving and importing…"}>
              Save
            </form.SubmitButton>
          </form.AppForm>
        }
      >
        <DialogTitle className="break-words">Edit {source.name}</DialogTitle>
        {git === null ? null : (
          <DialogDescription>
            A new directory, policy or ref is imported when you save, and harnesses are served what it finds, also for a
            pinned source. The repository stays; add another source for another one.
          </DialogDescription>
        )}
      </DialogHeader>
      <DialogBody>
        <form.AppField name="name">
          {(field) => <field.TextField label="Name" maxLength={200} autoFocus />}
        </form.AppField>
        {git === null ? null : (
          <>
            <div className="grid gap-1.5 text-sm">
              <span className="font-medium">Repository</span>
              <span className="font-mono text-xs break-all text-muted-foreground">{git.repositoryUrl}</span>
            </div>
            <GitSourceFields form={form} fields={gitSourceFields} saved={git} />
          </>
        )}
      </DialogBody>
    </form>
  );
}
