import http from "node:http";
import { expect } from "chai";
// webdav's own dependency: what webdav uses on NodeJS when it gets upstream's
// @buttercup/fetch 0.2.1 (an npm user's tree without core's overrides)
import nodeFetch from "node-fetch";
import { getPatcher } from "webdav";
import { Credentials, WebDAVDatasource } from "../../../dist/node/index.js";
import { getNetResources } from "../../../dist/node/env/native/net.js";

// A WebDAV server that redirects to another port of the same host must not get
// the sign-in sent there. NodeJS' fetch drops it on any redirect to another
// origin; node-fetch keeps it when only the port changes. Core makes webdav use
// NodeJS' fetch through webdav's patcher, so this holds however npm installed
// the packages.

const USERNAME = "user";
const PASSWORD = "pass";

function listen(handler) {
    const server = http.createServer(handler);
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve(server));
    });
}

function close(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}

async function startServers() {
    const seen = [];
    const target = await listen((req, res) => {
        seen.push({ authorization: req.headers.authorization ?? null, url: req.url });
        res.writeHead(404);
        res.end();
    });
    const targetPort = target.address().port;
    const origin = await listen((req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}${req.url}` });
        res.end();
    });
    return { origin, seen, target };
}

async function loadThroughRedirect(servers) {
    const datasource = new WebDAVDatasource(
        Credentials.fromDatasource(
            {
                endpoint: `http://127.0.0.1:${servers.origin.address().port}/dav`,
                password: PASSWORD,
                path: "/test.bcup",
                username: USERNAME
            },
            "test"
        )
    );
    try {
        await datasource.load(Credentials.fromPassword("vault-pass"));
    } catch (err) {
        // The target answers 404: only what reached it matters here
    }
}

describe("WebDAV redirect to another port", function () {
    beforeEach(async function () {
        this.servers = await startServers();
    });

    afterEach(async function () {
        await close(this.servers.origin);
        await close(this.servers.target);
        // Leave webdav on NodeJS' fetch for the other specs, as init() set it
        getNetResources();
    });

    it("node-fetch alone sends the sign-in to the other port (what the fix prevents)", async function () {
        getPatcher().patch("fetch", nodeFetch);
        await loadThroughRedirect(this.servers);
        expect(this.servers.seen.length).to.be.above(0, "the redirect was not followed");
        expect(this.servers.seen[0].authorization).to.match(/^Basic /);
    });

    it("core's NodeJS setup sends no sign-in to the other port, even after webdav got node-fetch", async function () {
        getPatcher().patch("fetch", nodeFetch);
        getNetResources();
        await loadThroughRedirect(this.servers);
        expect(this.servers.seen.length).to.be.above(0, "the redirect was not followed");
        this.servers.seen.forEach((request) => {
            expect(request.authorization, `sign-in sent to ${request.url}`).to.equal(null);
        });
    });
});
