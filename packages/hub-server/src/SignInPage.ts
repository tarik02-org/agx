/**
 * The page agx hub's OAuth callback answers once a sign-in to an upstream server ends. The sign-in runs in a window of
 * its own (a popup the starting page opened, a new tab, or a link a harness handed out), so the page says how it went
 * there and announces it on `Credential.signInChannel` for the agx hub pages open in the same browser; the page that
 * started it stops waiting. A successful sign-in's window closes itself where the browser lets it.
 */
import * as Credential from "@agx-hub/domain/Credential";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

// Effect has no HTML escaping; these five cover text and double-quoted attribute values.
const escapes = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);
const escape = (text: string) => text.replaceAll(/[&<>"']/g, (char) => escapes.get(char) ?? char);

const encodeEnded = Schema.encodeEffect(Schema.fromJsonString(Credential.SignInEnded));

const style = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100svh; display: grid; place-items: center; }
  main { max-width: 28rem; padding: 2rem; display: grid; gap: 0.75rem; }
  h1 { margin: 0; font-size: 1.25rem; }
  p { margin: 0; line-height: 1.5; }
  .muted { opacity: 0.7; font-size: 0.875rem; }
  a { color: inherit; }
`;

/**
 * The callback page for how a sign-in ended. `back` is the agx hub page to go on from (the sign-in's `returnTo`, a
 * path). The script announces `ended`, drops the code and state from the address bar, and closes a successful
 * sign-in's window.
 */
export const render = Effect.fn("SignInPage.render")(function* (ended: Credential.SignInEnded, back: string) {
  // `<` escaped keeps the JSON from ending the script element whatever the strings hold.
  const json = (yield* encodeEnded(ended).pipe(Effect.orDie)).replaceAll("<", String.raw`\u003c`);
  const signedIn = Credential.SignInEnded.guards.SignedIn(ended);
  const { title, body } = Credential.SignInEnded.match(ended, {
    SignedIn: ({ name }) => ({ title: `Signed in to ${name}`, body: "<p>You can close this window.</p>" }),
    SignInFailed: ({ message }) => ({
      title: "Signing in failed",
      body: `<p>${escape(message)}</p><p>Close this window and try again from agx hub.</p>`,
    }),
  });
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · agx hub</title>
<style>${style}</style>
</head>
<body>
<main>
<h1>${escape(title)}</h1>
${body}
<p class="muted"><a href="${escape(back)}">Back to agx hub</a></p>
</main>
<script>
const ended = ${json};
try {
  const channel = new BroadcastChannel("${Credential.signInChannel}");
  channel.postMessage(ended);
  channel.close();
} catch {}
history.replaceState(null, "", location.pathname);
if (${signedIn}) {
  setTimeout(() => window.close(), 800);
}
</script>
</body>
</html>
`;
  return HttpServerResponse.text(html, {
    status: signedIn ? 200 : 400,
    contentType: "text/html; charset=utf-8",
    // The address holds a spent authorization code: keep it out of caches and of the Referer of the link back.
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
});
