import { createClient, getPatcher } from "webdav";
import { DropboxClient } from "@buttercup/dropbox-client";
import { OneDriveClient } from "@buttercup/onedrive-client";

/**
 * Make webdav use NodeJS' own fetch. On NodeJS webdav calls upstream's
 * `@buttercup/fetch` (node-fetch) wherever npm installs it: this package's
 * `overrides` don't reach the apps that install it from npm. node-fetch keeps
 * the sign-in on a redirect to another port of the same host; NodeJS' fetch
 * drops it on any redirect to another origin. webdav sends every request
 * through its patcher's "fetch", so this holds however the packages are
 * installed. An app that wants its own fetch patches it after `init()`.
 * @private
 */
export function useNativeFetchForWebDAV() {
    getPatcher().patch("fetch", (...args: unknown[]) =>
        globalThis.fetch(...(args as Parameters<typeof globalThis.fetch>))
    );
}

export function getNetResources() {
    useNativeFetchForWebDAV();
    return {
        "net/dropbox/v1/newClient": (token: string) => new DropboxClient(token),
        "net/onedrive/v1/newClient": (token: string, endpoint?: string) =>
            new OneDriveClient(token, { endpoint }),
        "net/webdav/v1/newClient": createClient
    };
}
