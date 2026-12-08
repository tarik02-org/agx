import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpStaticServer from "effect/http/HttpStaticServer";

/** Paths the server answers itself: an unknown one is a 404, never the app's shell. */
const serverPaths = ["/api/", "/mcp", "/oauth/", "/.well-known/"];

/** Vite's build output: file names carry a content hash, so they never change. */
const assetsPrefix = "/assets/";

const immutable = "public, max-age=31536000, immutable";
/** The shell names the current assets, so browsers revalidate it every time. */
const revalidate = "no-cache";

/**
 * The web app's built files (`packages/hub-web/dist/client`), from `AGX_HUB_WEB_DIR`, relative to the working directory.
 * The default suits `pnpm --filter @agx-hub/server start` in a checkout after `pnpm --filter @agx-hub/web build`.
 */
const webDir = Config.String("AGX_HUB_WEB_DIR").pipe(Config.withDefault("../web/dist/client"));

/**
 * Serves the single-page app on every `GET` no other route takes: hashed assets cached for good, other files and the
 * `index.html` fallback for app paths revalidated. Without a build in `AGX_HUB_WEB_DIR` it serves nothing and says so,
 * so the API runs on its own (development uses the Vite dev server).
 */
export const routes = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(yield* webDir);
    const built = yield* fs.exists(path.join(root, "index.html")).pipe(Effect.orElseSucceed(() => false));
    if (!built) {
      yield* Effect.logWarning(`No web app build in ${root}; serving the API only`);
      return Layer.empty;
    }
    yield* Effect.logInfo(`Serving the web app from ${root}`);
    const assets = yield* HttpStaticServer.make({ root, spa: false, cacheControl: immutable });
    const app = yield* HttpStaticServer.make({ root, spa: true, cacheControl: revalidate });
    return HttpRouter.use((router) =>
      router.add(
        "GET",
        "/*",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const pathname = Option.getOrElse(
            Option.map(HttpServerRequest.toURL(request), (url) => url.pathname),
            () => request.url,
          );
          if (serverPaths.some((prefix) => pathname.startsWith(prefix))) {
            return yield* new HttpServerError.HttpServerError({
              reason: new HttpServerError.RouteNotFound({ request }),
            });
          }
          return yield* pathname.startsWith(assetsPrefix) ? assets : app;
        }).pipe(Effect.catch(HttpServerRespondable.toResponse)),
      ),
    );
  }),
);
