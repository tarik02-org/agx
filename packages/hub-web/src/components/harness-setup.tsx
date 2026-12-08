/**
 * How to point a harness at agx hub's one MCP endpoint, for the common ones and any MCP client. Harnesses that speak
 * MCP OAuth register themselves and send the user to agx hub to sign in and pick a client; others use an API token.
 */
import { Link } from "@tanstack/react-router";
import { CopyButton } from "#/components/copy-button.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";

/** agx hub's MCP endpoint, as harnesses reach it: this page's origin. */
const mcpUrl = (): string => `${window.location.origin}/mcp`;

/** Text with a copy button: one line, or a block. */
function CopyText({ text, block = false }: { readonly text: string; readonly block?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-2 rounded-lg bg-muted py-1 pr-1 pl-3">
      {block ? (
        <pre className="min-w-0 flex-1 overflow-x-auto py-1.5 font-mono text-xs leading-relaxed">{text}</pre>
      ) : (
        <code className="min-w-0 flex-1 truncate py-1.5 font-mono text-xs">{text}</code>
      )}
      <CopyButton text={text} icon variant="ghost" />
    </div>
  );
}

export function HarnessSetup() {
  const url = mcpUrl();
  return (
    <Tabs defaultValue="claude" className="grid gap-3">
      <TabsList className="w-full justify-start overflow-x-auto sm:w-fit">
        <TabsTrigger value="claude" className="px-3">
          Claude Code
        </TabsTrigger>
        <TabsTrigger value="codex" className="px-3">
          Codex
        </TabsTrigger>
        <TabsTrigger value="other" className="px-3">
          Other MCP clients
        </TabsTrigger>
      </TabsList>
      <TabsContent value="claude" className="grid gap-2 text-sm">
        <p className="text-muted-foreground">Run once in a terminal; the first use opens agx hub to sign in.</p>
        <CopyText text={`claude mcp add --transport http agx-hub ${url}`} />
      </TabsContent>
      <TabsContent value="codex" className="grid gap-2 text-sm">
        <p className="text-muted-foreground">
          Add to <span className="font-mono">~/.codex/config.toml</span>, then run{" "}
          <span className="font-mono">codex mcp login agx-hub</span> to sign in.
        </p>
        <CopyText block text={`[mcp_servers.agx-hub]\nurl = "${url}"`} />
      </TabsContent>
      <TabsContent value="other" className="grid gap-2 text-sm">
        <p className="text-muted-foreground">
          The usual JSON configuration. Clients without MCP OAuth send an{" "}
          <Link to="/clients" className="text-foreground underline underline-offset-4">
            API token
          </Link>{" "}
          of a client as <span className="font-mono">Authorization: Bearer agxh_…</span> instead.
        </p>
        <CopyText block text={`{\n  "mcpServers": {\n    "agx-hub": { "type": "http", "url": "${url}" }\n  }\n}`} />
      </TabsContent>
    </Tabs>
  );
}
