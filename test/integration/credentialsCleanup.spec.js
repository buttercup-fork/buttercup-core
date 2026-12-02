import { expect } from "chai";
import {
    Credentials,
    MemoryDatasource,
    VaultManager,
    VaultSource,
    registerDatasource
} from "../../dist/node/index.js";
import { getCredentials } from "../../dist/node/credentials/memory/credentials.js";
import { getMasterPassword } from "../../dist/node/credentials/memory/password.js";
import { collectGarbage, collectUntil } from "../resources/collectGarbage.js";

// B-604: core keeps each Credentials instance's data and master password in
// module stores. Nothing removed them, so they stayed for as long as the app
// ran. Now they go once nothing can reach the instance any more.

const PASSWORD = "b604-master";
const NEW_PASSWORD = "b604-new-master";
const SLOW_TYPE = `b604-slow-${Math.floor(Math.random() * 999999)}`;

let saveGate = null;

class SlowDatasource extends MemoryDatasource {
    constructor(credentials) {
        super(credentials);
        this.type = SLOW_TYPE;
    }

    async save(history, credentials) {
        const gate = saveGate;
        if (!gate) return super.save(history, credentials);
        gate.entered();
        await gate.released;
        gate.written = super.save(history, credentials);
        return gate.written;
    }
}

registerDatasource(SLOW_TYPE, SlowDatasource);

function createGate() {
    const gate = {};
    gate.hasEntered = new Promise((resolve) => {
        gate.entered = resolve;
    });
    gate.released = new Promise((resolve) => {
        gate.release = resolve;
    });
    return gate;
}

function isRemoved(id) {
    return getCredentials(id) === null && getMasterPassword(id) === null;
}

function allRemoved(ids) {
    return ids.every(isRemoved);
}

async function addSource(manager, type = "memory") {
    const property = `b604-${Math.floor(Math.random() * 999999999)}`;
    const credentials = Credentials.fromDatasource({ type, property }, PASSWORD);
    const source = new VaultSource("B-604", type, await credentials.toSecureString());
    await manager.addSource(source);
    return source;
}

async function addUnlockedSource(manager, type = "memory") {
    const source = await addSource(manager, type);
    await source.unlock(Credentials.fromPassword(PASSWORD), { initialiseRemote: true });
    return source;
}

/**
 * The ids of the credentials an unlocked source holds: its own, and its
 * datasource's copy. Both carry the master password
 */
function heldIDs(source) {
    return [source._credentials.id, source._datasource.credentials.id];
}

describe("Credentials are removed from memory once unused (B-604)", function () {
    afterEach(function () {
        saveGate = null;
    });

    it("keeps the credentials of an unlocked source", async function () {
        const source = await addUnlockedSource(new VaultManager());
        const ids = heldIDs(source);
        await collectGarbage();
        expect(ids.some(isRemoved)).to.be.false;
        source.vault.createGroup("Still usable");
        await source.save();
        expect(ids.some(isRemoved)).to.be.false;
    });

    it("removes the master password and credentials a source held once it is locked", async function () {
        const source = await addUnlockedSource(new VaultManager());
        const ids = heldIDs(source);
        expect(ids.some(isRemoved)).to.be.false;
        await source.lock();
        expect(await collectUntil(() => allRemoved(ids))).to.be.true;
    });

    it("removes them once a source removed while unlocked is no longer used", async function () {
        const manager = new VaultManager();
        const ids = await (async () => {
            const source = await addUnlockedSource(manager);
            const held = heldIDs(source);
            await manager.removeSource(source.id);
            return held;
        })();
        expect(await collectUntil(() => allRemoved(ids))).to.be.true;
    });

    it("removes the credentials passed to unlock() once the app no longer uses them", async function () {
        const source = await addSource(new VaultManager());
        let unlockCredentials = Credentials.fromPassword(PASSWORD);
        const { id } = unlockCredentials;
        await source.unlock(unlockCredentials, { initialiseRemote: true });
        unlockCredentials = null;
        expect(await collectUntil(() => isRemoved(id))).to.be.true;
        expect(source.status).to.equal(VaultSource.STATUS_UNLOCKED);
    });

    it("unlocks again after a lock, and with the new password after a password change and a lock", async function () {
        const source = await addUnlockedSource(new VaultManager());
        source.vault.createGroup("Kept");
        await source.save();
        await source.lock();
        await collectGarbage();
        await source.unlock(Credentials.fromPassword(PASSWORD));
        const oldIDs = heldIDs(source);
        await source.changeMasterPassword(PASSWORD, NEW_PASSWORD);
        await source.lock();
        expect(await collectUntil(() => allRemoved(oldIDs))).to.be.true;
        await source.unlock(Credentials.fromPassword(NEW_PASSWORD));
        expect(source.vault.findGroupsByTitle("Kept")).to.have.lengthOf(1);
        let oldPasswordError = null;
        await source.lock();
        await source.unlock(Credentials.fromPassword(PASSWORD)).catch((err) => {
            oldPasswordError = err;
        });
        expect(oldPasswordError).to.be.an("error");
    });

    it("lets a save that is still running after a forced lock finish writing", async function () {
        const source = await addUnlockedSource(new VaultManager(), SLOW_TYPE);
        const gate = (saveGate = createGate());
        source.vault.createGroup("Written in the background");
        const saving = source.save();
        saving.catch(() => {});
        await gate.hasEntered;
        await source.lock({ force: true });
        expect(source.status).to.equal(VaultSource.STATUS_LOCKED);
        // The running save still holds its credentials: collecting mustn't remove them
        await collectGarbage();
        gate.release();
        await gate.hasEntered;
        await collectUntil(() => !!gate.written);
        await gate.written;
        saveGate = null;
        await source.unlock(Credentials.fromPassword(PASSWORD));
        expect(source.vault.findGroupsByTitle("Written in the background")).to.have.lengthOf(1);
    });
});
