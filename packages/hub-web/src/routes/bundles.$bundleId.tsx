import * as Bundle from "@agx-hub/domain/Bundle";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Trash2 } from "lucide-react";
import * as Api from "#/api/Api.ts";
import * as Bundles from "#/api/Bundles.ts";
import { runtime } from "#/api/runtime.ts";
import { BundleForm, bundleDeleted } from "#/components/bundle-form.tsx";
import { useManages, useNames } from "#/components/config.tsx";
import { ConfirmDialog } from "#/components/confirm.tsx";
import { ErrorAlert, LoadAlert } from "#/components/errors.tsx";
import { Loading, PageHeader, pageTitle } from "#/components/page.tsx";
import { useSearchDialogs } from "#/components/route-dialog.tsx";
import { RuleSearch } from "#/components/rules.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent } from "#/components/ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { WhoGetsIt } from "#/components/who-gets-it.tsx";

const BundleTab = Schema.Literals(["details", "who"]);

const BundleDialogs = Schema.Struct({ delete: Schema.optional(Schema.Literal("bundle")) });

const BundleSearch = Schema.Struct({
  tab: Schema.optional(BundleTab),
  ...BundleDialogs.fields,
  /** The rule dialogs of the Who gets it tab. */
  ...RuleSearch.fields,
});

export const Route = createFileRoute("/bundles/$bundleId")({
  head: () => ({ meta: [{ title: pageTitle("Bundle") }] }),
  validateSearch: Schema.toStandardSchemaV1(BundleSearch),
  component: BundlePage,
});

const crumbs = [{ label: "Bundles", link: { to: "/bundles" } }] as const;

function BundlePage() {
  const { bundleId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const goTo = useNavigate();
  const queryClient = useQueryClient();
  const dialogs = useSearchDialogs(BundleDialogs);
  const bundles = useQuery(Api.bundles);
  const names = useNames();
  const manages = useManages();
  const bundle = bundles.data?.find((candidate) => candidate.id === bundleId);

  if (bundle === undefined) {
    return (
      <>
        <PageHeader title="Bundle" crumbs={crumbs} />
        {bundles.isPending ? (
          <Loading />
        ) : bundles.isError ? (
          <LoadAlert query={bundles} what="the bundle" />
        ) : (
          <ErrorAlert
            error={new Bundle.BundleNotFound({ bundleId: Bundle.BundleId.make(bundleId) })}
            title="Could not open the bundle"
          />
        )}
      </>
    );
  }
  const tab = search.tab ?? "details";
  return (
    <>
      <PageHeader
        title={bundle.name}
        crumbs={crumbs}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">Bundle</Badge>
            <span className="font-mono">{bundle.id}</span>
            {bundle.description === "" ? null : <span>{bundle.description}</span>}
          </span>
        }
      >
        {manages ? (
          <Button variant="ghost" onClick={() => dialogs.open({ delete: "bundle" })}>
            <Trash2 />
            Delete
          </Button>
        ) : null}
      </PageHeader>
      <Tabs
        value={tab}
        onValueChange={(value) =>
          void navigate({ search: (prev) => ({ ...prev, tab: value === "who" ? "who" : "details" }), replace: true })
        }
      >
        <TabsList className="mb-4">
          <TabsTrigger value="details" className="px-3">
            Details
          </TabsTrigger>
          <TabsTrigger value="who" className="px-3">
            Who gets it
          </TabsTrigger>
        </TabsList>
        <TabsContent value="details">
          <Card>
            <CardContent>
              <BundleForm
                key={bundle.updatedAt.epochMilliseconds}
                bundle={bundle}
                names={names}
                editable={manages}
                onSaved={() => undefined}
              />
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="who">
          <Card>
            <CardContent>
              <WhoGetsIt target={Bundle.Item.cases.Bundle.make({ bundleId: bundle.id })} manages={manages} />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        value={manages && dialogs.value.delete === "bundle" ? bundle : undefined}
        onClose={dialogs.close}
        title={(shown) => `Delete ${shown.name}?`}
        description={() => "Bundles and rules that name it stop handing it out. This cannot be undone."}
        confirmLabel="Delete bundle"
        pendingLabel="Deleting…"
        errorTitle={(shown) => `Could not delete ${shown.name}`}
        onConfirm={(shown) => runtime.runPromise(Bundles.remove(shown.id))}
        // Away first: refreshing the bundles while its page is open would show it missing.
        onDone={() =>
          void goTo({ to: "/bundles", replace: true }).then(() =>
            Promise.all(bundleDeleted.map((queryKey) => queryClient.invalidateQueries({ queryKey }))),
          )
        }
      />
    </>
  );
}
