import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "chai";
import sinon from "sinon";
import { dirSync } from "tmp";
import {
    AttachmentManager,
    Credentials,
    Entry,
    ErrorCode,
    MemoryStorageInterface,
    Vault,
    VaultFormatA,
    VaultFormatB,
    VaultManager,
    VaultSource,
    consumeVaultFacade,
    createVaultFacade,
    getErrorCode,
    setDefaultFormat
} from "../../dist/node/index.js";
import { decryptAttachment, encryptAttachment } from "../../dist/node/tools/attachments.js";

const HOUR = 60 * 60 * 1000;
// What web builds made before B-518
const UNSAFE_KEY = "A".repeat(48);

// Every device has its own manager and source, and they share one vault file (B-755)
async function openDevice(path, initialiseRemote = false) {
    const credentials = Credentials.fromDatasource({ type: "file", path }, "test");
    const manager = new VaultManager({
        autoUpdate: false,
        cacheStorage: new MemoryStorageInterface(),
        sourceStorage: new MemoryStorageInterface()
    });
    const source = new VaultSource("Device", "file", await credentials.toSecureString());
    await manager.addSource(source);
    await source.unlock(Credentials.fromDatasource({ type: "file", path }, "test"), {
        initialiseRemote
    });
    return source;
}

function getEntry(source, title) {
    return source.vault.getAllEntries().find((entry) => entry.getProperty("title") === title);
}

async function attach(source, title, text) {
    const id = AttachmentManager.newAttachmentID();
    await source.attachmentManager.setAttachment(
        getEntry(source, title),
        id,
        Buffer.from(text),
        `${title}.txt`,
        "text/plain"
    );
    return id;
}

async function read(source, title, id) {
    const data = await source.attachmentManager.getAttachment(getEntry(source, title), id);
    return Buffer.from(data).toString("utf8");
}

async function readErrorCode(source, title, id) {
    try {
        await read(source, title, id);
    } catch (err) {
        return getErrorCode(err);
    }
    return null;
}

// Whether a stored attachment file was made with a key
async function opensWith(data, key) {
    try {
        await decryptAttachment(data, Credentials.fromPassword(key));
        return true;
    } catch (err) {
        return false;
    }
}

const getKey = (source) => source.vault.getAttribute(Vault.Attribute.AttachmentsKey);

// The main key and the kept keys, by attribute name
function getKeyAttributes(source) {
    const attributes = source.vault.getAttribute();
    return Object.fromEntries(
        Object.entries(attributes).filter(([name]) =>
            name.startsWith(Vault.Attribute.AttachmentsKey)
        )
    );
}

describe("Attachments key with two devices (B-755)", function () {
    [
        ["Format A", VaultFormatA],
        ["Format B", VaultFormatB]
    ].forEach(([format, Format]) => {
        describe(`using ${format}`, function () {
            beforeEach(async function () {
                setDefaultFormat(Format);
                this.path = join(dirSync().name, "vault.bcup");
                const first = await openDevice(this.path, true);
                const group = first.vault.createGroup("Main");
                group.createEntry("One");
                group.createEntry("Two");
                await first.save();
                // Both devices open the vault before either adds an attachment
                this.deviceA = await openDevice(this.path);
                this.deviceB = await openDevice(this.path);
            });

            afterEach(function () {
                sinon.restore();
                setDefaultFormat();
            });

            async function expectBothReadable(path, idOne, idTwo) {
                const fresh = await openDevice(path);
                expect(await read(fresh, "One", idOne)).to.equal("from A");
                expect(await read(fresh, "Two", idTwo)).to.equal("from B");
            }

            it("shares one key when the second device syncs first", async function () {
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                await this.deviceB.update();
                const idTwo = await attach(this.deviceB, "Two", "from B");
                await this.deviceB.save();
                expect(getKey(this.deviceB)).to.equal(getKey(this.deviceA));
                await expectBothReadable(this.path, idOne, idTwo);
            });

            it("keeps both first attachments readable", async function () {
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                const idTwo = await attach(this.deviceB, "Two", "from B");
                await this.deviceB.save();
                await expectBothReadable(this.path, idOne, idTwo);
            });

            [
                ["ahead", HOUR],
                ["behind", -HOUR]
            ].forEach(([name, offset]) => {
                it(`keeps both readable when the first device's clock is ${name}`, async function () {
                    // getTimestamp() reads new Date(), so the whole clock has to move
                    const clock = sinon.useFakeTimers({
                        now: Date.now() + offset,
                        toFake: ["Date"]
                    });
                    const idOne = await attach(this.deviceA, "One", "from A");
                    await this.deviceA.save();
                    clock.restore();
                    const idTwo = await attach(this.deviceB, "Two", "from B");
                    await this.deviceB.save();
                    expect(await read(this.deviceB, "Two", idTwo)).to.equal("from B");
                    await expectBothReadable(this.path, idOne, idTwo);
                });
            });

            it("keeps both readable when saving the new key fails the first time", async function () {
                const save = sinon.stub(this.deviceB, "save").rejects(new Error("offline"));
                let error = null;
                try {
                    await attach(this.deviceB, "Two", "from B");
                } catch (err) {
                    error = err;
                }
                expect(error).to.have.property("message", "offline");
                save.restore();
                // Device A creates the key in the meantime
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                const idTwo = await attach(this.deviceB, "Two", "from B");
                await this.deviceB.save();
                await expectBothReadable(this.path, idOne, idTwo);
            });

            it("keeps both readable when both devices save at the same moment", async function () {
                // Neither device sees the other's save, so the second replaces the first's file
                const blind = sinon.stub(this.deviceB, "localDiffersFromRemote").resolves(false);
                const idOne = await attach(this.deviceA, "One", "from A");
                const idTwo = await attach(this.deviceB, "Two", "from B");
                blind.restore();
                await this.deviceA.save();
                await this.deviceB.save();
                await this.deviceA.save();
                await expectBothReadable(this.path, idOne, idTwo);
            });

            it("keeps the key when an older facade is saved", async function () {
                const stale = createVaultFacade(this.deviceA.vault);
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                const details = getEntry(this.deviceA, "One").getAttribute();
                const keys = getKeyAttributes(this.deviceA);
                consumeVaultFacade(this.deviceA.vault, stale);
                // Before saving: the merge in save() would bring deleted keys back
                expect(getKeyAttributes(this.deviceA)).to.deep.equal(keys);
                await this.deviceA.save();
                expect(getKeyAttributes(this.deviceA)).to.deep.equal(keys);
                // Whatever the facade did to the entry, the file still opens
                const fresh = await openDevice(this.path);
                const attribute = Object.keys(details).find((name) => name.includes(idOne));
                getEntry(fresh, "One").setAttribute(attribute, details[attribute]);
                expect(await read(fresh, "One", idOne)).to.equal("from A");
            });

            it("does not replace the key with the one in a facade", async function () {
                await attach(this.deviceA, "One", "from A");
                const keys = getKeyAttributes(this.deviceA);
                const facade = createVaultFacade(this.deviceA.vault);
                Object.keys(facade.attributes)
                    .filter((name) => name.startsWith(Vault.Attribute.AttachmentsKey))
                    .forEach((name) => {
                        facade.attributes[name] = "another-key";
                    });
                consumeVaultFacade(this.deviceA.vault, facade);
                expect(getKeyAttributes(this.deviceA)).to.deep.equal(keys);
            });

            it("does not import another vault's kept keys", async function () {
                await attach(this.deviceA, "One", "from A");
                const keys = getKeyAttributes(this.deviceA);
                const other = new Vault();
                other.setAttribute(Vault.Attribute.AttachmentsKey, "other-main");
                other.setAttribute(`${Vault.Attribute.AttachmentsKey}_other`, "other-kept");
                consumeVaultFacade(this.deviceA.vault, createVaultFacade(other), {
                    mergeMode: true
                });
                expect(getKeyAttributes(this.deviceA)).to.deep.equal(keys);
            });

            it("makes one key for attachments added at the same time", async function () {
                const save = sinon.spy(this.deviceA, "save");
                await Promise.all([
                    attach(this.deviceA, "One", "from A"),
                    attach(this.deviceA, "Two", "from A too")
                ]);
                expect(save.callCount).to.equal(1);
                expect(Object.keys(getKeyAttributes(this.deviceA))).to.have.lengthOf(2);
            });

            it("does not encrypt with a key that is not saved", async function () {
                sinon.stub(this.deviceA, "save").rejects(new Error("offline"));
                const put = sinon.spy(this.deviceA._datasource, "putAttachment");
                for (let attempt = 0; attempt < 2; attempt += 1) {
                    let error = null;
                    try {
                        await attach(this.deviceA, "One", "from A");
                    } catch (err) {
                        error = err;
                    }
                    expect(error).to.have.property("message", "offline");
                }
                expect(put.callCount).to.equal(0);
            });

            it("does not encrypt with an older version's key until its kept copy is saved", async function () {
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "old-key");
                await this.deviceA.save();
                const fresh = await openDevice(this.path);
                const save = sinon.stub(fresh, "save").rejects(new Error("offline"));
                const put = sinon.spy(fresh._datasource, "putAttachment");
                // The second attempt finds the kept copy, but it is still not saved
                for (let attempt = 0; attempt < 2; attempt += 1) {
                    let error = null;
                    try {
                        await attach(fresh, "One", "from A");
                    } catch (err) {
                        error = err;
                    }
                    expect(error).to.have.property("message", "offline");
                }
                expect(put.callCount).to.equal(0);
                save.restore();
                const id = await attach(fresh, "One", "from A");
                const keys = Object.values(getKeyAttributes(await openDevice(this.path)));
                expect(keys).to.deep.equal(["old-key", "old-key"]);
                expect(await read(fresh, "One", id)).to.equal("from A");
            });

            [
                ["a new key", null],
                ["an older version's key", "old-key"]
            ].forEach(([name, localKey]) => {
                it(`encrypts with the main key that saving brings in, not ${name}`, async function () {
                    if (localKey) {
                        this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, localKey);
                        await this.deviceA.save();
                        await this.deviceB.update();
                        expect(getKey(this.deviceB)).to.equal(localKey);
                    }
                    // What an older version can do to the shared file. write() doesn't merge
                    this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "shared-key");
                    await this.deviceA.write();
                    const id = await attach(this.deviceB, "Two", "from B");
                    const { vault, _datasource: datasource } = this.deviceB;
                    const data = await datasource.getAttachment(vault.id, id);
                    expect(await opensWith(data, "shared-key")).to.equal(true);
                    expect(getKey(this.deviceB)).to.equal("shared-key");
                    // The key from before the save is kept, but didn't encrypt the file
                    const others = Object.values(getKeyAttributes(this.deviceB)).filter(
                        (key) => key !== "shared-key"
                    );
                    expect(others).to.have.lengthOf(1);
                    if (localKey) expect(others[0]).to.equal(localKey);
                    expect(await opensWith(data, others[0])).to.equal(false);
                });
            });

            it("uses the key in the shared file, and keeps the other", async function () {
                await attach(this.deviceA, "One", "from A");
                const shared = getKey(this.deviceA);
                await attach(this.deviceB, "Two", "from B");
                expect(getKey(this.deviceB)).to.equal(shared);
                await this.deviceB.save();
                await this.deviceA.update();
                expect(getKey(this.deviceA)).to.equal(shared);
                // Both devices' keys are kept, and no more are added by later syncs
                const kept = getKeyAttributes(this.deviceA);
                expect(Object.keys(kept)).to.have.lengthOf(3);
                await this.deviceA.save();
                await this.deviceB.update();
                await this.deviceB.save();
                expect(getKeyAttributes(await openDevice(this.path))).to.deep.equal(kept);
            });

            it("keeps both readable after merging a conflict copy", async function () {
                const copyPath = join(dirSync().name, "vault.bcup");
                await copyFile(this.path, copyPath);
                const copy = await openDevice(copyPath);
                const idTwo = await attach(copy, "Two", "from B");
                await copy.save();
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                const key = getKey(this.deviceA);
                await this.deviceA.mergeFromCredentials(
                    Credentials.fromDatasource({ type: "file", path: copyPath }, "test")
                );
                expect(getKey(this.deviceA)).to.equal(key);
                // The copy's attachment file belongs next to the main vault
                const { vault } = this.deviceA;
                const data = await copy._datasource.getAttachment(vault.id, idTwo);
                await this.deviceA._datasource.putAttachment(vault.id, idTwo, data);
                await this.deviceA.save();
                await expectBothReadable(this.path, idOne, idTwo);
            });

            it("restores keys that an older version deleted", async function () {
                const idOne = await attach(this.deviceA, "One", "from A");
                await this.deviceA.save();
                await this.deviceB.update();
                const keys = getKeyAttributes(this.deviceA);
                Object.keys(keys).forEach((name) => this.deviceB.vault.deleteAttribute(name));
                // write() doesn't merge. This version's save() would restore them itself
                await this.deviceB.write();
                expect(getKeyAttributes(await openDevice(this.path))).to.deep.equal({});
                // Device A still has them
                getEntry(this.deviceA, "Two").setProperty("note", "changed");
                await this.deviceA.save();
                const fresh = await openDevice(this.path);
                expect(getKeyAttributes(fresh)).to.deep.equal(keys);
                expect(await read(fresh, "One", idOne)).to.equal("from A");
            });

            it("makes a new key when only a kept key is left", async function () {
                const idOne = await attach(this.deviceA, "One", "from A");
                const key = getKey(this.deviceA);
                await this.deviceA.save();
                this.deviceA.vault.deleteAttribute(Vault.Attribute.AttachmentsKey);
                await this.deviceA.write();
                const fresh = await openDevice(this.path);
                expect(await read(fresh, "One", idOne)).to.equal("from A");
                const idTwo = await attach(fresh, "Two", "from B");
                expect(getKey(fresh)).to.be.a("string").and.not.equal(key);
                await fresh.save();
                await expectBothReadable(this.path, idOne, idTwo);
            });

            it("does not replace a key that arrives while a new one is made", async function () {
                // Runs up to the wait for the random key
                const making = this.deviceA.attachmentManager._createAndSaveKey();
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "key-from-update");
                await making;
                expect(getKey(this.deviceA)).to.equal("key-from-update");
                expect(Object.values(getKeyAttributes(this.deviceA))).to.deep.equal([
                    "key-from-update",
                    "key-from-update"
                ]);
            });

            it("keeps both keys when they have the same kept name", async function () {
                const name = `${Vault.Attribute.AttachmentsKey}_${this.deviceA.vault.id}_same`;
                this.deviceA.vault.setAttribute(name, "key-one");
                await this.deviceA.save();
                this.deviceB.vault.setAttribute(name, "key-two");
                await this.deviceB.save();
                const keys = getKeyAttributes(await openDevice(this.path));
                expect(keys[name]).to.equal("key-one");
                expect(Object.values(keys).sort()).to.deep.equal(["key-one", "key-two"]);
            });

            it("keeps an older version's key before using it", async function () {
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "old-key");
                await this.deviceA.save();
                const fresh = await openDevice(this.path);
                const datasource = fresh._datasource;
                const put = datasource.putAttachment.bind(datasource);
                let saved = null;
                sinon.stub(datasource, "putAttachment").callsFake(async (...args) => {
                    saved = getKeyAttributes(await openDevice(this.path));
                    return put(...args);
                });
                const id = await attach(fresh, "One", "from A");
                expect(Object.values(saved)).to.deep.equal(["old-key", "old-key"]);
                await fresh.save();
                // What an older version that has not synced can do to the main key
                fresh.vault.setAttribute(Vault.Attribute.AttachmentsKey, "newer-key");
                await fresh.write();
                expect(await read(await openDevice(this.path), "One", id)).to.equal("from A");
            });

            it("does not make a key when reading", async function () {
                const id = AttachmentManager.newAttachmentID();
                getEntry(this.deviceA, "One").setAttribute(
                    `${Entry.Attributes.AttachmentPrefix}${id}`,
                    JSON.stringify({ id })
                );
                let error = null;
                try {
                    await read(this.deviceA, "One", id);
                } catch (err) {
                    error = err;
                }
                expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                expect(getKeyAttributes(this.deviceA)).to.deep.equal({});
            });

            it("leaves a vault with one key from an older version as it is", async function () {
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "old-key");
                await this.deviceA.save();
                await this.deviceB.update();
                getEntry(this.deviceB, "One").setProperty("note", "changed");
                await this.deviceB.save();
                getEntry(this.deviceA, "Two").setProperty("note", "changed");
                await this.deviceA.save();
                expect(getKeyAttributes(await openDevice(this.path))).to.deep.equal({
                    [Vault.Attribute.AttachmentsKey]: "old-key"
                });
            });

            it("keeps the key of an older version that loses the merge", async function () {
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "key-one");
                await this.deviceA.save();
                this.deviceB.vault.setAttribute(Vault.Attribute.AttachmentsKey, "key-two");
                await this.deviceB.save();
                const keys = getKeyAttributes(await openDevice(this.path));
                expect(keys[Vault.Attribute.AttachmentsKey]).to.equal("key-one");
                expect(Object.values(keys).sort()).to.deep.equal(["key-one", "key-one", "key-two"]);
            });

            [
                ["shared file", UNSAFE_KEY, "safe-key"],
                ["local vault", "safe-key", UNSAFE_KEY]
            ].forEach(([place, shared, local]) => {
                it(`never keeps or prefers an unsafe key (${place})`, async function () {
                    this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, shared);
                    await this.deviceA.save();
                    this.deviceB.vault.setAttribute(Vault.Attribute.AttachmentsKey, local);
                    await this.deviceB.save();
                    expect(getKeyAttributes(await openDevice(this.path))).to.deep.equal({
                        [Vault.Attribute.AttachmentsKey]: "safe-key"
                    });
                });
            });

            it("adds no kept key and no save for a vault whose only key is unsafe", async function () {
                this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, UNSAFE_KEY);
                await this.deviceA.save();
                const save = sinon.spy(this.deviceA, "save");
                const idOne = await attach(this.deviceA, "One", "from A");
                await attach(this.deviceA, "Two", "from A too");
                expect(save.callCount).to.equal(0);
                expect(getKeyAttributes(this.deviceA)).to.deep.equal({
                    [Vault.Attribute.AttachmentsKey]: UNSAFE_KEY
                });
                // Still used until B-523 is fixed
                expect(await read(this.deviceA, "One", idOne)).to.equal("from A");
            });

            it("never decrypts with an unsafe kept key", async function () {
                const id = await attach(this.deviceA, "One", "from A");
                const { vault, _datasource: datasource } = this.deviceA;
                // Named like this vault's own kept keys, so only the key itself rules it out
                vault.setAttribute(
                    `${Vault.Attribute.AttachmentsKey}_${vault.id}_forged`,
                    UNSAFE_KEY
                );
                // Anyone who can write to the storage can make this file
                const forged = await encryptAttachment(
                    Buffer.from("forged"),
                    Credentials.fromPassword(UNSAFE_KEY)
                );
                await datasource.putAttachment(vault.id, id, forged);
                expect(await readErrorCode(this.deviceA, "One", id)).to.equal(
                    ErrorCode.DecryptionFailed
                );
            });

            describe("with an unsafe main key and a safe kept key", function () {
                beforeEach(async function () {
                    this.idOne = await attach(this.deviceA, "One", "from A");
                    this.safeKey = getKey(this.deviceA);
                    await this.deviceA.save();
                    // What a merge by an older version can leave. write() doesn't merge
                    this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, UNSAFE_KEY);
                    await this.deviceA.write();
                    this.fresh = await openDevice(this.path);
                    expect(getKey(this.fresh)).to.equal(UNSAFE_KEY);
                });

                it("encrypts new attachments with a new key", async function () {
                    const idTwo = await attach(this.fresh, "Two", "from B");
                    const data = await this.fresh._datasource.getAttachment(
                        this.fresh.vault.id,
                        idTwo
                    );
                    expect(await opensWith(data, UNSAFE_KEY)).to.equal(false);
                    expect(await opensWith(data, this.safeKey)).to.equal(false);
                    const key = getKey(this.fresh);
                    expect(await opensWith(data, key)).to.equal(true);
                    await this.fresh.save();
                    expect(getKey(await openDevice(this.path))).to.equal(key);
                    await expectBothReadable(this.path, this.idOne, idTwo);
                });

                it("refuses a file made with the unsafe key", async function () {
                    expect(await read(this.fresh, "One", this.idOne)).to.equal("from A");
                    const forged = await encryptAttachment(
                        Buffer.from("forged"),
                        Credentials.fromPassword(UNSAFE_KEY)
                    );
                    await this.fresh._datasource.putAttachment(
                        this.fresh.vault.id,
                        this.idOne,
                        forged
                    );
                    expect(await readErrorCode(this.fresh, "One", this.idOne)).to.equal(
                        ErrorCode.DecryptionFailed
                    );
                });

                it("does not make the kept key the main key in a merge", async function () {
                    getEntry(this.fresh, "Two").setProperty("note", "changed");
                    await this.fresh.save();
                    expect(getKey(await openDevice(this.path))).to.equal(UNSAFE_KEY);
                });
            });

            // An import by 8.1.1 can bring in a kept key with this vault's ID, if
            // whoever made the imported vault knows the ID. They know the key too
            describe("with a kept key planted by an import", function () {
                beforeEach(async function () {
                    const name = `${Vault.Attribute.AttachmentsKey}_${this.deviceA.vault.id}_planted`;
                    this.deviceA.vault.setAttribute(name, "planted-key");
                    await this.deviceA.save();
                });

                it("does not encrypt with it", async function () {
                    const id = await attach(this.deviceA, "One", "from A");
                    const { vault, _datasource: datasource } = this.deviceA;
                    const data = await datasource.getAttachment(vault.id, id);
                    expect(await opensWith(data, "planted-key")).to.equal(false);
                    expect(await opensWith(data, getKey(this.deviceA))).to.equal(true);
                });

                it("does not make it the main key in a merge", async function () {
                    getEntry(this.deviceB, "One").setProperty("note", "changed");
                    await this.deviceB.save();
                    expect(getKey(await openDevice(this.path))).to.equal(undefined);
                });
            });

            if (Format === VaultFormatA) {
                it("merges a history with attributes set by a share", async function () {
                    const { vault } = this.deviceA;
                    vault.format.execute("$0a1b2c3d-0000-4000-8000-000000000000 saa shared value");
                    expect(vault.getAttribute("shared")).to.equal("value");
                    vault.deleteAttribute("shared");
                    await this.deviceA.save();
                    getEntry(this.deviceB, "One").setProperty("note", "changed");
                    await this.deviceB.save();
                    const fresh = await openDevice(this.path);
                    expect(getEntry(fresh, "One").getProperty("note")).to.equal("changed");
                    expect(fresh.vault.getAttribute("shared")).to.equal(undefined);
                });
            }

            describe("with a kept key from another vault", function () {
                beforeEach(async function () {
                    const other = await openDevice(join(dirSync().name, "other.bcup"), true);
                    other.vault.createGroup("Main").createEntry("One");
                    await attach(other, "One", "from the other vault");
                    this.otherKey = getKey(other);
                    // An import by 8.1.1 skips the main key only, so it copies the kept ones
                    this.foreign = getKeyAttributes(other);
                    delete this.foreign[Vault.Attribute.AttachmentsKey];
                    expect(Object.values(this.foreign)).to.deep.equal([this.otherKey]);
                    Object.keys(this.foreign).forEach((name) => {
                        this.deviceA.vault.setAttribute(name, this.foreign[name]);
                    });
                    await this.deviceA.save();
                });

                it("makes its own key", async function () {
                    const id = await attach(this.deviceA, "One", "from A");
                    expect(getKey(this.deviceA)).to.not.equal(this.otherKey);
                    const { vault, _datasource: datasource } = this.deviceA;
                    const data = await datasource.getAttachment(vault.id, id);
                    expect(await opensWith(data, this.otherKey)).to.equal(false);
                    expect(await read(this.deviceA, "One", id)).to.equal("from A");
                });

                it("does not decrypt with the other vault's key", async function () {
                    const id = await attach(this.deviceA, "One", "from A");
                    const { vault, _datasource: datasource } = this.deviceA;
                    // A new key of its own, so that the other one isn't the main key
                    vault.setAttribute(Vault.Attribute.AttachmentsKey, "own-key");
                    const swapped = await encryptAttachment(
                        Buffer.from("from the other vault"),
                        Credentials.fromPassword(this.otherKey)
                    );
                    await datasource.putAttachment(vault.id, id, swapped);
                    expect(await readErrorCode(this.deviceA, "One", id)).to.equal(
                        ErrorCode.DecryptionFailed
                    );
                });

                it("does not count it in a merge", async function () {
                    this.deviceA.vault.setAttribute(Vault.Attribute.AttachmentsKey, "old-key");
                    await this.deviceA.save();
                    getEntry(this.deviceB, "One").setProperty("note", "changed");
                    await this.deviceB.save();
                    expect(getKeyAttributes(await openDevice(this.path))).to.deep.equal({
                        ...this.foreign,
                        [Vault.Attribute.AttachmentsKey]: "old-key"
                    });
                });
            });
        });
    });
});
