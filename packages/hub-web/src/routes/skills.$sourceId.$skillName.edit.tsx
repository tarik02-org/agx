import * as Skill from "@agx-hub/domain/Skill";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CircleAlert, GitCompare, GitMerge, History, RotateCcw, Save, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { GitStatus } from "@pierre/trees";
import * as Api from "#/api/Api.ts";
import { decodeParams } from "#/lib/route-params.ts";
import * as Drafts from "#/api/Drafts.ts";
import { draftsRuntime, runtime } from "#/api/runtime.ts";
import type * as SkillDrafts from "#/api/SkillDrafts.ts";
import * as Skills from "#/api/Skills.ts";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { LoadAlert } from "#/components/errors.tsx";
import { pathsOf, SkillFiles } from "#/components/skill-files.tsx";
import { filled, formSchema, showOnField, submitHandler, useAppForm } from "#/components/form.tsx";
import { formatDate, Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { RouteDialog, useSearchDialogs } from "#/components/route-dialog.tsx";
import { LeaveGuard } from "#/components/leave-guard.tsx";
import { SkillDiff } from "#/components/lazy-code.tsx";
import { skillLabel } from "#/components/skill-name.tsx";
import { UpstreamBanner, UpstreamComparison, useUpstreamFiles } from "#/components/skill-upstream.tsx";
import { CommitLabel } from "#/components/skills.tsx";
import { Alert, AlertDescription, AlertTitle } from "#/components/ui/alert.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { DialogBody, DialogFooter, DialogHeader, DialogTitle } from "#/components/ui/dialog.tsx";
import { Tabs, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { changesBetween, draftFilesOf, filesOf, rebased, takeAll, takeOne, withFile } from "#/lib/skill-files.ts";
import type { Files } from "#/lib/skill-files.ts";

const View = Schema.Literals(["files", "changes", "upstream"]);
const decodeView = Schema.decodeUnknownOption(View);

const EditDialogs = Schema.Struct({
  /** The save dialog is open. */
  save: Schema.optional(Schema.Literal("version")),
  /** The confirmation of discarding every unsaved change is open. */
  discard: Schema.optional(Schema.Literal("changes")),
});

const EditSearch = Schema.Struct({
  view: Schema.optional(View),
  /** The file open in the editor; `SKILL.md` when absent. */
  file: Schema.optional(Schema.String),
  ...EditDialogs.fields,
});

const SkillParams = Schema.Struct({ sourceId: Skill.SkillSourceId, skillName: Schema.String });

export const Route = createFileRoute("/skills/$sourceId/$skillName/edit")({
  params: { parse: decodeParams(SkillParams) },
  // Annotated: inferring the parsed parameters from `head` too leaves them untyped.
  head: ({ params }: { readonly params: typeof SkillParams.Type }) => ({
    meta: [{ title: pageTitle(`Editing ${skillLabel(params.skillName)}`) }],
  }),
  validateSearch: Schema.toStandardSchemaV1(EditSearch),
  component: SkillEditor,
});

/** What the editor works on: the version it was opened from and the draft made of it. */
interface Session {
  readonly base: Skill.SkillContents;
  readonly draft: Files;
  /** The upstream commit whose files were taken in, which a save may record as the new fork point. */
  readonly taken: Skill.CommitSha | null;
}

const draftQueryKey = (sourceId: string, skillName: string) => ["skill-draft", sourceId, skillName] as const;

const filesOfDraft = (draft: SkillDrafts.StoredDraft): Files => new Map(draft.files.map((file) => [file.path, file]));

function SkillEditor() {
  const { sourceId, skillName } = Route.useParams();
  const head = useQuery({ ...Api.skillContents(sourceId, skillName, undefined), staleTime: Number.POSITIVE_INFINITY });
  const upstream = useQuery(Api.skillUpstream(sourceId, skillName));
  // A draft this browser kept from an earlier visit; read once per visit, then the editor owns it.
  const stored = useQuery({
    queryKey: draftQueryKey(sourceId, skillName),
    queryFn: () => draftsRuntime.runPromise(Drafts.find(sourceId, skillName)),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  const [session, setSession] = useState<Session | null>(null);
  const offered = stored.data !== undefined && Option.isSome(stored.data) ? stored.data.value : undefined;
  const [decided, setDecided] = useState(false);
  if (session === null && head.data !== undefined && stored.isSuccess && offered === undefined) {
    setSession({ base: head.data, draft: filesOf(head.data), taken: null });
  }

  // The same header as the skill's page, so its files stay where they were when editing starts.
  const header = (actions?: ReactNode) => (
    <PageHeader
      title={skillLabel(skillName)}
      crumbs={[
        { label: "Skills", link: { to: "/skills" } },
        { label: sourceId, link: { to: "/skills/$sourceId", params: { sourceId } } },
      ]}
    >
      {actions}
    </PageHeader>
  );
  return (
    <>
      {session === null ? header() : null}
      <LoadAlert query={head} what="the skill" />
      {session === null && head.data !== undefined && offered !== undefined && !decided ? (
        <DraftOffer
          sourceId={sourceId}
          skillName={skillName}
          head={head.data}
          draft={offered}
          onRestore={(files) => {
            setDecided(true);
            setSession({ base: head.data, draft: files, taken: offered.taken });
          }}
          onDiscard={() =>
            draftsRuntime.runPromise(Drafts.discard(sourceId, skillName)).then(() => {
              setDecided(true);
              setSession({ base: head.data, draft: filesOf(head.data), taken: null });
            })
          }
        />
      ) : null}
      {session === null ? (
        head.isPending || stored.isPending ? (
          <Loading />
        ) : null
      ) : (
        <Editor
          sourceId={sourceId}
          skillName={skillName}
          session={session}
          setSession={setSession}
          upstream={upstream.data ?? null}
          header={header}
        />
      )}
    </>
  );
}

/**
 * A draft this browser kept, offered back when the editor opens: restored as it was, or, when the skill was saved
 * again since it was started, its changes moved onto the newer version (with both sides' changes to review first).
 */
function DraftOffer({
  sourceId,
  skillName,
  head,
  draft,
  onRestore,
  onDiscard,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly head: Skill.SkillContents;
  readonly draft: SkillDrafts.StoredDraft;
  readonly onRestore: (files: Files) => void;
  readonly onDiscard: () => Promise<void>;
}) {
  const moved = draft.baseCommit !== head.version.commit;
  const oldBase = useQuery({ ...Api.skillContents(sourceId, skillName, draft.baseCommit), enabled: moved });
  const [reviewing, setReviewing] = useState(false);
  const [discarding, setDiscarding] = useState<true | undefined>(undefined);
  const headFiles = filesOf(head);
  const draftFiles = filesOfDraft(draft);
  const baseFiles = moved ? (oldBase.data === undefined ? undefined : filesOf(oldBase.data)) : headFiles;
  // Without the version the draft started from (gone, or failing to load), its files are restored over the newest.
  const result =
    baseFiles === undefined
      ? { files: draftFiles, conflicts: [] }
      : moved
        ? rebased(baseFiles, draftFiles, headFiles)
        : { files: draftFiles, conflicts: [] };
  const changes = changesBetween(baseFiles ?? headFiles, draftFiles).length;
  const waiting = moved && oldBase.isPending;

  return (
    <div className="grid gap-4">
      <Alert>
        <History />
        <AlertTitle>
          {moved ? "Your draft started from an older version" : "You have an unsaved draft of this skill"}
        </AlertTitle>
        <AlertDescription className="grid gap-2 [&_p:not(:last-child)]:mb-0">
          <p>
            Kept in this browser on {formatDate(draft.savedAt)}: {changes} change{changes === 1 ? "" : "s"} to version{" "}
            <CommitLabel commit={draft.baseCommit} />.
            {moved ? (
              <>
                {" "}
                The skill was saved again since, as <CommitLabel commit={head.version.commit} />; restoring applies your
                changes on top of it.
              </>
            ) : null}
          </p>
          {result.conflicts.length === 0 ? null : (
            <p>
              Both your draft and the newer version changed{" "}
              {result.conflicts.map((path, index) => (
                <span key={path}>
                  {index === 0 ? "" : ", "}
                  <span className="font-mono text-xs">{path}</span>
                </span>
              ))}
              ; your side is kept there. Review the differences before you save.
            </p>
          )}
          {moved && oldBase.isError ? (
            <p>
              The version your draft started from could not be loaded, so its files replace the newer ones as they are.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2 pt-1">
            <Button size="sm" disabled={waiting} onClick={() => onRestore(result.files)}>
              <RotateCcw />
              Restore draft
            </Button>
            {moved && baseFiles !== undefined ? (
              <Button size="sm" variant="outline" onClick={() => setReviewing(!reviewing)}>
                <GitCompare />
                {reviewing ? "Hide differences" : "Review differences"}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => setDiscarding(true)}>
              <Trash2 />
              Discard draft
            </Button>
          </div>
        </AlertDescription>
      </Alert>
      {reviewing && baseFiles !== undefined ? (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
          <section className="grid gap-2">
            <h2 className="text-sm font-medium">
              Your draft&apos;s changes to <CommitLabel commit={draft.baseCommit} />
            </h2>
            <SkillDiff before={baseFiles} after={draftFiles} empty="The draft changes nothing." fill={false} />
          </section>
          <section className="grid gap-2">
            <h2 className="text-sm font-medium">
              Saved since, up to <CommitLabel commit={head.version.commit} />
            </h2>
            <SkillDiff before={baseFiles} after={headFiles} empty="Nothing changed since." fill={false} />
          </section>
        </div>
      ) : null}
      <ConfirmDialog
        value={discarding}
        onClose={() => setDiscarding(undefined)}
        title={() => "Discard the draft?"}
        description={() => "Its changes are gone for good; the editor opens on the saved version."}
        confirmLabel="Discard draft"
        pendingLabel="Discarding…"
        errorTitle={() => "Could not discard the draft"}
        onConfirm={onDiscard}
      />
    </div>
  );
}

const statusOf = (kind: "added" | "modified" | "deleted"): GitStatus => kind;

/** How long the editor waits after the last change before it keeps the draft. */
const draftDelay = Duration.millis(400);

/**
 * Keeps the draft in this browser while it differs from what it was opened from, and drops it once it no longer does
 * (or the draft was saved). A write waits for a pause in typing; leaving the editor writes what is still pending.
 * Answers whether a write is pending (so a reload may still lose it) and whether keeping drafts failed.
 */
function useKeptDraft(
  input: SkillDrafts.DraftInput | null,
  sourceId: string,
  skillName: string,
  saved: { readonly current: boolean },
) {
  const [failure, setFailure] = useState<SkillDrafts.SkillDraftError | null>(null);
  const pending = useRef<SkillDrafts.DraftInput | null>(null);
  useEffect(() => {
    const report = (effect: Effect.Effect<void, SkillDrafts.SkillDraftError, SkillDrafts.SkillDrafts>) =>
      effect.pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.sync(() => setFailure(error)),
          onSuccess: () => Effect.sync(() => setFailure(null)),
        }),
      );
    if (input === null) {
      pending.current = null;
      return draftsRuntime.runCallback(report(Drafts.discard(sourceId, skillName)));
    }
    pending.current = input;
    return draftsRuntime.runCallback(
      Effect.sleep(draftDelay).pipe(
        Effect.andThen(report(Drafts.keep(input))),
        Effect.ensuring(
          Effect.sync(() => {
            if (pending.current === input) {
              pending.current = null;
            }
          }),
        ),
      ),
    );
  }, [input, sourceId, skillName]);
  // On unmount: a pending write is cut short by the next change, but leaving must still write it.
  useEffect(
    () => () => {
      const last = pending.current;
      if (last !== null && !saved.current) {
        draftsRuntime.runFork(Drafts.keep(last));
      }
    },
    [saved],
  );
  return { pending: () => pending.current !== null, failure };
}

function Editor({
  sourceId,
  skillName,
  session,
  setSession,
  upstream,
  header,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly session: Session;
  readonly setSession: (session: Session) => void;
  readonly upstream: Skill.UpstreamStatus | null;
  /** The page's header, with the editor's actions. */
  readonly header: (actions: ReactNode) => ReactNode;
}) {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const dialogs = useSearchDialogs(EditDialogs);
  const { base, draft } = session;
  const baseFiles = useMemo(() => filesOf(base), [base]);
  const changes = changesBetween(baseFiles, draft);
  const dirty = changes.length > 0 || session.taken !== null;
  const view = search.view ?? "files";
  const upstreamFiles = useUpstreamFiles(upstream);

  // A save clears the way (and drops the draft) before it navigates.
  const saved = useRef(false);
  const draftInput = useMemo<SkillDrafts.DraftInput | null>(
    () =>
      dirty
        ? { sourceId, skillName, baseCommit: base.version.commit, taken: session.taken, files: [...draft.values()] }
        : null,
    [dirty, sourceId, skillName, base, session.taken, draft],
  );
  const kept = useKeptDraft(draftInput, sourceId, skillName, saved);

  const setDraft = (next: Files, taken: Skill.CommitSha | null = session.taken) =>
    setSession({ ...session, draft: next, taken });

  const paths = pathsOf(draft, baseFiles);
  const selected = search.file !== undefined && paths.includes(search.file) ? search.file : "SKILL.md";
  const select = (path: string) =>
    void navigate({ search: (prev) => ({ ...prev, file: path === "SKILL.md" ? undefined : path }) });
  const status = new Map(changes.map((change) => [change.path, statusOf(change.kind)]));

  const validate = useMutation({
    mutationFn: (skillMd: string) => runtime.runPromise(Skills.validate({ name: skillName, skillMd })),
  });
  const checkSkillMd = () => {
    const skillMd = draft.get("SKILL.md")?.text;
    if (skillMd !== undefined && skillMd !== null) {
      validate.mutate(skillMd);
    }
  };
  const problems = validate.data?.problems ?? [];

  const closeDialog = dialogs.close;
  const openDialog = dialogs.open;

  const current = upstream?.current?.commit ?? null;
  const takeEverything = () => {
    if (current !== null && upstream !== null) {
      setDraft(takeAll(upstreamFiles.currentFiles, skillName, upstream.origin.skillName), current);
    }
  };

  return (
    <>
      {header(
        <>
          <span className="flex items-center">
            {dirty ? (
              <Badge variant="secondary">
                {changes.length} unsaved change{changes.length === 1 ? "" : "s"}
              </Badge>
            ) : (
              <Badge variant="outline">editing, no changes</Badge>
            )}
          </span>
          {dirty ? (
            <Button variant="ghost" onClick={() => openDialog({ discard: "changes" })}>
              <RotateCcw />
              Discard
            </Button>
          ) : (
            <Button
              variant="ghost"
              onClick={() => void navigate({ to: "/skills/$sourceId/$skillName", params: { sourceId, skillName } })}
            >
              <X />
              Close
            </Button>
          )}
          <Button
            disabled={!dirty}
            onClick={() => {
              checkSkillMd();
              openDialog({ save: "version" });
            }}
          >
            <Save />
            Save…
          </Button>
        </>,
      )}
      <div className="grid min-w-0 gap-4">
        {kept.failure === null ? null : (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertTitle>This browser does not keep your draft</AlertTitle>
            <AlertDescription>{kept.failure.message}. Save a version before you leave or reload.</AlertDescription>
          </Alert>
        )}
        <UpstreamBanner status={upstream}>
          {upstream?.changed === true && view !== "upstream" ? (
            <Button
              className="mt-2"
              size="sm"
              variant="outline"
              onClick={() => void navigate({ search: (prev) => ({ ...prev, view: "upstream" }) })}
            >
              <GitMerge />
              Review and take upstream changes
            </Button>
          ) : null}
        </UpstreamBanner>
        {problems.length === 0 ? null : <ProblemsAlert problems={problems} />}
        <Tabs
          value={view}
          onValueChange={(value) =>
            void navigate({
              search: (prev) => ({
                ...prev,
                view: Option.getOrUndefined(Option.filter(decodeView(value), (picked) => picked !== "files")),
              }),
            })
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <TabsList>
              <TabsTrigger value="files">Files</TabsTrigger>
              <TabsTrigger value="changes">Unsaved changes ({changes.length})</TabsTrigger>
              {upstream === null ? null : <TabsTrigger value="upstream">Upstream</TabsTrigger>}
            </TabsList>
            <span className="ml-auto text-sm text-muted-foreground">
              From version <CommitLabel commit={base.version.commit} />
            </span>
          </div>
        </Tabs>

        {view === "files" ? (
          <SkillFiles
            draft={draft}
            baseFiles={baseFiles}
            setDraft={(next) => setDraft(next)}
            selected={selected}
            select={select}
            status={status}
            editorKey={base.version.commit}
            onSkillMdBlur={checkSkillMd}
          />
        ) : null}
        {view === "changes" ? (
          <SkillDiff
            before={baseFiles}
            after={draft}
            empty="No unsaved changes."
            actions={(change) => (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDraft(withFile(draft, change.path, baseFiles.get(change.path) ?? null))}
              >
                <RotateCcw />
                Revert
              </Button>
            )}
          />
        ) : null}
        {view === "upstream" && upstream !== null ? (
          <div className="grid gap-3">
            {upstream.current === null ? null : (
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" disabled={upstreamFiles.current.data === undefined} onClick={takeEverything}>
                  <GitMerge />
                  Take all of upstream
                </Button>
                <span className="text-xs text-muted-foreground">
                  Replaces the draft with upstream at <CommitLabel commit={upstream.current.commit} />; nothing is saved
                  until you save.
                </span>
              </div>
            )}
            <UpstreamComparison
              status={upstream}
              fork={draft}
              take={(change) =>
                current === null ? null : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setDraft(
                        takeOne(draft, upstreamFiles.currentFiles, change.path, skillName, upstream.origin.skillName),
                        current,
                      )
                    }
                  >
                    <GitMerge />
                    Take upstream
                  </Button>
                )
              }
            />
          </div>
        ) : null}

        <RouteDialog value={search.save} onClose={closeDialog} className="sm:max-w-lg">
          {() => (
            <SaveVersion
              sourceId={sourceId}
              skillName={skillName}
              session={session}
              problems={problems}
              checking={validate.isPending}
              onSaved={() => {
                saved.current = true;
                return draftsRuntime.runPromise(Drafts.discard(sourceId, skillName)).catch(() => undefined);
              }}
            />
          )}
        </RouteDialog>
        <ConfirmDialog
          value={search.discard === "changes" && dirty ? session : undefined}
          onClose={closeDialog}
          title={() => "Discard every unsaved change?"}
          description={() => "The draft goes back to the version it was opened from, and this browser forgets it."}
          confirmLabel="Discard changes"
          errorTitle={() => "Could not discard the changes"}
          onConfirm={() => setSession({ ...session, draft: baseFiles, taken: null })}
        />
        {/* Leaving the editor asks first: the draft stays in this browser, unless it could not be kept. */}
        <LeaveGuard
          blocking={() => dirty && !saved.current}
          beforeUnload={() => dirty && !saved.current && (kept.pending() || kept.failure !== null)}
          title="Leave the editor?"
          description={
            kept.failure === null
              ? `Your ${changes.length} unsaved change${changes.length === 1 ? "" : "s"} stay as a draft in this browser; open the editor again to restore them.`
              : "This browser could not keep a draft, so leaving loses your unsaved changes."
          }
          stayLabel="Keep editing"
          actions={(leave) => (
            <>
              <Button
                variant={kept.failure === null ? "outline" : "destructive"}
                onClick={() => {
                  saved.current = true;
                  void draftsRuntime
                    .runPromise(Drafts.discard(sourceId, skillName))
                    .catch(() => undefined)
                    .then(leave);
                }}
              >
                Discard and leave
              </Button>
              {kept.failure === null ? <Button onClick={leave}>Keep draft and leave</Button> : null}
            </>
          )}
        />
      </div>
    </>
  );
}

function ProblemsAlert({ problems }: { readonly problems: ReadonlyArray<string> }) {
  return (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>SKILL.md would not be served</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-4">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

const SaveForm = formSchema({ message: Schema.String, markMerged: Schema.Boolean }, (value) => [
  [["message"], filled(value.message), "Describe the change"],
]);

/** Saves the draft as a new version, with a message; for a fork, optionally recording the upstream taken. */
function SaveVersion({
  sourceId,
  skillName,
  session,
  problems,
  checking,
  onSaved,
}: {
  readonly sourceId: Skill.SkillSourceId;
  readonly skillName: string;
  readonly session: Session;
  readonly problems: ReadonlyArray<string>;
  readonly checking: boolean;
  /** Runs once the version is saved, before the page moves on. */
  readonly onSaved: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const navigate = Route.useNavigate();
  const save = useMutation({
    meta: { error: { title: "Could not save" } },
    mutationFn: (value: typeof SaveForm.Type) =>
      runtime.runPromise(
        Skills.save(sourceId, skillName, {
          baseCommit: session.base.version.commit,
          message: value.message.trim(),
          files: draftFilesOf(session.draft),
          originCommit: value.markMerged && session.taken !== null ? session.taken : undefined,
        }),
      ),
    // Not `meta.invalidates`: refreshing first would move the open editor's base under its draft before `onSaved`
    // lets go of it.
    onSuccess: () =>
      onSaved()
        .then(() => queryClient.invalidateQueries({ queryKey: Api.keys.skillSources }))
        .then(() =>
          navigate({ to: "/skills/$sourceId/$skillName", params: { sourceId, skillName }, search: { tab: "history" } }),
        ),
  });
  const form = useAppForm({
    defaultValues: { message: "", markMerged: session.taken !== null },
    validators: { onChange: SaveForm },
    onSubmit: ({ value, formApi }) => save.mutateAsync(value).then(() => undefined, showOnField(formApi, {})),
  });
  return (
    <form className="contents" noValidate onSubmit={submitHandler(form)}>
      <DialogHeader>
        <DialogTitle>Save a new version</DialogTitle>
      </DialogHeader>
      <DialogBody>
        {problems.length === 0 ? null : <ProblemsAlert problems={problems} />}
        <form.AppField name="message">
          {(field) => <field.TextField label="Message" placeholder="What changed, and why" maxLength={500} autoFocus />}
        </form.AppField>
        {session.taken === null ? null : (
          <form.AppField name="markMerged">
            {(field) => (
              <field.SwitchField
                label={`Record upstream ${session.taken?.slice(0, 12) ?? ""} as merged`}
                description="The fork point moves there, so the fork shows upstream changed only when it moves again."
              />
            )}
          </form.AppField>
        )}
      </DialogBody>
      <DialogFooter>
        <form.AppForm>
          <form.SubmitButton pendingLabel="Saving…" disabled={checking || problems.length > 0}>
            Save version
          </form.SubmitButton>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
