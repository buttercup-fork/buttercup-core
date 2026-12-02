import { randomUUID } from "node:crypto";
import { expect } from "chai";
import {
    Credentials,
    ErrorCode,
    MemoryDatasource,
    MemoryStorageInterface,
    TextDatasource,
    Vault,
    VaultFormatA,
    VaultManager,
    VaultSource,
    getErrorCode,
    registerDatasource
} from "../../dist/node/index.js";

// Changing the master password must never leave a vault source that no
// password unlocks, whatever happens to the write (B-856). Each test checks
// the source itself after locking it, and a source made from the stored
// record, as after a restart.

const OLD = "old-password";
const NEW = "new-password";
const NEWER = "newer-password";
const PASSWORDS = [OLD, NEW, NEWER];
const NEVER = new Promise(() => {});

// What happens to the datasource's requests, set by each test
let hooks = {};

function registerType(type, flags) {
    registerDatasource(
        type,
        class extends MemoryDatasource {
            constructor(credentials) {
                super(credentials);
                this.type = type;
            }

            // Uses content that is already there, eg. an offline copy, like the
            // datasources for remote vaults
            async load(credentials) {
                if (this.hasContent) {
                    return TextDatasource.prototype.load.call(this, credentials);
                }
                await hooks.load?.(this);
                return super.load(credentials);
            }

            // Encrypts first, like a request that has been sent
            async save(history, credentials) {
                const encrypted = await TextDatasource.prototype.save.call(
                    this,
                    history,
                    credentials
                );
                await hooks.beforeWrite?.(this);
                globalThis[this._property].vault = encrypted;
                await hooks.afterWrite?.(this);
                return encrypted;
            }
        },
        flags
    );
}

registerType("password-change-closed", {});
registerType("password-change-open", { open: true });

function sleep(delay) {
    return new Promise((resolve) => setTimeout(resolve, delay));
}

function createGate() {
    const gate = {};
    gate.reached = new Promise((resolve) => {
        gate.reach = resolve;
    });
    gate.opened = new Promise((resolve) => {
        gate.open = resolve;
    });
    /** Use as a hook: says that it was reached, then waits to be opened */
    gate.wait = () => {
        gate.reach();
        return gate.opened;
    };
    return gate;
}

async function getError(promise) {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    return null;
}

function fail(message) {
    return () => Promise.reject(new Error(message));
}

async function opens(promise) {
    return (await getError(promise)) === null;
}

function getTitles(source) {
    return source.vault
        .getAllEntries()
        .map((entry) => entry.getProperty("title"))
        .sort();
}

async function openContent(content, password) {
    const credentials = Credentials.fromPassword(password);
    const datasource = new TextDatasource(credentials);
    datasource.setContent(content);
    const { Format, history } = await datasource.load(credentials);
    return Vault.createFromHistory(history, Format);
}

/** Change a vault in the way that another device would */
async function editContent(content, password, edit) {
    const vault = await openContent(content, password);
    edit(vault);
    const credentials = Credentials.fromPassword(password);
    return new TextDatasource(credentials).save(vault.format.history, credentials);
}

/** The IDs of the deleted entries that a Format B vault remembers */
async function getDeletedEntries(content, password) {
    const vault = await openContent(content, password);
    return Object.keys(vault.format.source.del.e);
}

for (const type of ["password-change-closed", "password-change-open"]) {
    describe(`changing the master password (${type})`, function () {
        beforeEach(async function () {
            hooks = {};
            this.config = { type, property: randomUUID() };
            this.sourceStorage = new MemoryStorageInterface();
            this.manager = new VaultManager({
                autoUpdate: false,
                sourceStorage: this.sourceStorage
            });
            const credentials = Credentials.fromDatasource({ ...this.config }, OLD);
            this.source = new VaultSource("Test", type, await credentials.toSecureString());
            await this.manager.addSource(this.source);
            await this.source.unlock(Credentials.fromPassword(OLD), { initialiseRemote: true });
            this.group = this.source.vault.getAllGroups()[0];
            this.group.createEntry("first");
            await this.source.save();
            await this.manager.dehydrate();

            this.key = `${VaultManager.STORAGE_KEY_PREFIX}${this.source.id}`;
            this.getRecord = () => this.sourceStorage.getValue(this.key);

            /** The passwords that open each copy of the credentials in a record */
            this.getRecordPasswords = async (record) => {
                const { credentials, pendingCredentials = [] } = JSON.parse(record);
                const copies = pendingCredentials.map((item) => item.credentials ?? item);
                const result = [];
                for (const copy of [credentials, ...copies]) {
                    for (const password of PASSWORDS) {
                        if (await opens(Credentials.fromSecureString(copy, password))) {
                            result.push(password);
                        }
                    }
                }
                return result;
            };

            /** The passwords that open the vault itself */
            this.getVaultPasswords = async () => {
                const result = [];
                for (const password of PASSWORDS) {
                    const datasource = new MemoryDatasource(
                        Credentials.fromDatasource({ ...this.config }, password)
                    );
                    if (await opens(datasource.load(datasource.credentials))) {
                        result.push(password);
                    }
                }
                return result;
            };

            this.restart = (record) => {
                const source = VaultSource.rehydrate(record);
                source._vaultManager = this.manager;
                return source;
            };

            /**
             * Check which password unlocks the source, and one made from a
             * stored record, and that each shows the entries
             */
            this.expectOnlyUnlocksWith = async (password, titles = ["first"], record = null) => {
                hooks = {};
                expect(await this.getVaultPasswords(), "the vault").to.deep.equal([password]);
                if (this.source.status === VaultSource.STATUS_UNLOCKED) {
                    await this.source.lock();
                }
                const stored = record ?? (await this.getRecord());
                const sources = { "same app": this.source, "restarted": this.restart(stored) };
                for (const [name, source] of Object.entries(sources)) {
                    for (const other of PASSWORDS.filter((item) => item !== password)) {
                        expect(
                            await opens(source.unlock(Credentials.fromPassword(other))),
                            `${name}: ${other}`
                        ).to.equal(false);
                    }
                    const error = await getError(source.unlock(Credentials.fromPassword(password)));
                    expect(error?.message ?? null, `${name}: ${password}`).to.equal(null);
                    expect(getTitles(source), `${name}: entries`).to.deep.equal(titles);
                    await source.lock();
                }
            };
        });

        afterEach(function () {
            hooks = {};
            delete globalThis[this.config.property];
        });

        describe("when nothing goes wrong", function () {
            it("uses the new password, and keeps no copy for the old one", async function () {
                await this.source.changeMasterPassword(OLD, NEW);
                await this.manager.dehydrate();
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([NEW]);
                expect(JSON.parse(record)).to.not.have.property("pendingCredentials");
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("has stored the new credentials once it's done", async function () {
                // Not left to the manager's "updated" listener
                this.source.removeAllListeners("updated");
                await this.source.changeMasterPassword(OLD, NEW);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
            });

            it("can be changed again, and back", async function () {
                await this.source.changeMasterPassword(OLD, NEW);
                await this.source.changeMasterPassword(NEW, OLD);
                await this.manager.dehydrate();
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("saves later edits with the new password", async function () {
                await this.source.changeMasterPassword(OLD, NEW);
                this.group.createEntry("second");
                await this.source.save();
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("emits its events", async function () {
                const events = [];
                this.source.on("passwordChanged", () => events.push("passwordChanged"));
                this.source.on("updated", () => events.push("updated"));
                await this.source.changeMasterPassword(OLD, NEW);
                expect(events).to.deep.equal(["updated", "passwordChanged", "updated"]);
            });

            it("doesn't change the record of a source without a pending change", async function () {
                expect(JSON.parse(await this.getRecord())).to.have.all.keys(
                    "v",
                    "id",
                    "name",
                    "type",
                    "status",
                    "colour",
                    "order",
                    "meta",
                    "credentials"
                );
            });
        });

        describe("when other changes are queued", function () {
            it("works with a save straight after it", async function () {
                this.group.createEntry("second");
                const change = this.source.changeMasterPassword(OLD, NEW);
                const save = this.source.save();
                expect(await getError(change)).to.equal(null);
                expect(await getError(save)).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("works with a save queued between its update and its write", async function () {
                let save = null;
                hooks.load = () => {
                    save ??= getError(this.source.save());
                };
                this.group.createEntry("second");
                const change = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(change).to.equal(null);
                expect(await save).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("works with a save queued while it writes", async function () {
                const gate = createGate();
                hooks.beforeWrite = gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                this.group.createEntry("second");
                const save = getError(this.source.save());
                gate.open();
                expect(await change).to.equal(null);
                expect(await save).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("keeps the old password if a lock is queued before its write", async function () {
                let lock = null;
                hooks.load = () => {
                    lock ??= getError(this.source.lock());
                };
                const change = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(change.message).to.match(/source is not unlocked/i);
                expect(await lock).to.equal(null);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("keeps the old password if a lock is running before its write", async function () {
                // The lock waits for this, with the change queued behind it
                const gate = createGate();
                const { toSecureString } = this.source._credentials;
                let lock = null;
                hooks.load = () => {
                    if (lock) return;
                    this.source._credentials.toSecureString = async function () {
                        await gate.wait();
                        return toSecureString.call(this);
                    };
                    lock = getError(this.source.lock());
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await sleep(100);
                expect(this.source.status).to.equal(VaultSource.STATUS_PENDING);
                gate.open();
                expect(await change).to.be.an("error");
                expect(await lock).to.equal(null);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("finishes before a lock that is queued while it writes", async function () {
                const gate = createGate();
                hooks.beforeWrite = gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                const lock = getError(this.source.lock());
                gate.open();
                await change;
                expect(await lock).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("makes one of two changes at the same time, and refuses the other", async function () {
                const errors = await Promise.all([
                    getError(this.source.changeMasterPassword(OLD, NEW)),
                    getError(this.source.changeMasterPassword(OLD, NEWER))
                ]);
                expect(errors[0]).to.equal(null);
                expect(errors[1]).to.be.an("error");
                expect(errors[1].message).to.match(/old password does not match/i);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
                await this.expectOnlyUnlocksWith(NEW);
            });
        });

        describe("when the vault wasn't written", function () {
            it("keeps the old password after a failed write", async function () {
                hooks.beforeWrite = fail("Offline");
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(error).to.be.an("error");
                expect(error.message).to.match(/offline/i);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("can still save with the old password after a failed write", async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                this.group.createEntry("second");
                await this.source.save();
                await this.expectOnlyUnlocksWith(OLD, ["first", "second"]);
            });

            it("can be tried again after a failed write", async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                await this.source.changeMasterPassword(OLD, NEW);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps one copy for a password that is tried several times", async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                await getError(this.source.changeMasterPassword(OLD, NEW));
                await this.manager.dehydrate();
                const passwords = await this.getRecordPasswords(await this.getRecord());
                expect(passwords).to.deep.equal([OLD, NEW]);
            });

            it("keeps the old password after a forced lock during the write", async function () {
                const gate = createGate();
                hooks.beforeWrite = () => {
                    gate.reach();
                    return NEVER;
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("keeps the old password after a forced lock before the write", async function () {
                const gate = createGate();
                let loads = 0;
                // The change's own update works. The next one, queued before
                // the change's write, never ends
                hooks.load = () => {
                    loads += 1;
                    if (loads === 1) {
                        this.source.save().catch(() => {});
                        return undefined;
                    }
                    gate.reach();
                    return NEVER;
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await sleep(100);
                await this.source.lock({ force: true });
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't write the vault if the credentials can't be stored", async function () {
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = fail("Disk full");
                // So that only the change itself stores the record
                this.source.removeAllListeners("updated");
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                this.sourceStorage.setValue = setValue;
                expect(error).to.be.an("error");
                expect(error.message).to.match(/disk full/i);
                expect(writes).to.equal(0);
                await this.manager.dehydrate();
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't write the vault after a forced lock while storing", async function () {
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                const gate = createGate();
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = async function (...args) {
                    await gate.wait();
                    return setValue.apply(this, args);
                };
                this.source.removeAllListeners("updated");
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                gate.open();
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                await sleep(300);
                this.sourceStorage.setValue = setValue;
                expect(writes).to.equal(0);
                // Nothing was sent, so this can't be the vault's password
                expect(await this.source.testMasterPassword(NEW)).to.equal(false);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't write the vault after a forced lock while removing the offline copy", async function () {
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                const gate = createGate();
                const storage = this.manager._cacheStorage;
                const { setValue } = storage;
                storage.setValue = async function (...args) {
                    await gate.wait();
                    return setValue.apply(this, args);
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                gate.open();
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                await sleep(300);
                storage.setValue = setValue;
                expect(writes).to.equal(0);
                expect(await this.source.testMasterPassword(NEW)).to.equal(false);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("has removed the offline copy before it writes", async function () {
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                let during = null;
                hooks.beforeWrite = async () => {
                    during = await this.source.checkOfflineCopy();
                };
                await this.source.changeMasterPassword(OLD, NEW);
                expect(during).to.equal(false);
            });

            it("keeps a newer offline copy after a forced lock while storing", async function () {
                const gate = createGate();
                const { setValue } = this.sourceStorage;
                this.source.removeAllListeners("updated");
                this.sourceStorage.setValue = async function (...args) {
                    this.setValue = setValue;
                    await gate.wait();
                    return setValue.apply(this, args);
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                await change;
                await this.source.unlock(Credentials.fromPassword(OLD));
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                gate.open();
                await sleep(300);
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't store anything after a forced lock while making the copy", async function () {
                const gate = createGate();
                this.source.removeAllListeners("updated");
                const { toSecureString } = Credentials.prototype;
                // The first one is the copy for the new password
                Credentials.prototype.toSecureString = async function () {
                    Credentials.prototype.toSecureString = toSecureString;
                    await gate.wait();
                    return toSecureString.call(this);
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                Credentials.prototype.toSecureString = toSecureString;
                await this.source.lock({ force: true });
                await change;
                gate.open();
                await sleep(300);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([OLD]);
                expect(await this.source.testMasterPassword(NEW)).to.equal(false);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't lose the old copy if it's still storing when the source is unlocked", async function () {
                // A dropped change that is still making its record must not
                // store one that has only the password being tried
                const gate = createGate();
                const createRecord = this.source._createRecord;
                this.source._createRecord = async function () {
                    this._createRecord = createRecord;
                    await gate.wait();
                    return createRecord.call(this);
                };
                this.source.removeAllListeners("updated");
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                await change;
                const load = createGate();
                hooks.load = load.wait;
                const unlock = getError(this.source.unlock(Credentials.fromPassword(NEW)));
                await load.reached;
                gate.open();
                await sleep(300);
                const record = await this.getRecord();
                load.open();
                expect(await unlock).to.be.an("error");
                await this.expectOnlyUnlocksWith(OLD, ["first"], record);
            });

            it("refuses a wrong old password, and changes nothing", async function () {
                const record = JSON.parse(await this.getRecord());
                const error = await getError(this.source.changeMasterPassword(NEWER, NEW));
                expect(error.message).to.match(/old password does not match/i);
                expect(JSON.parse(await this.getRecord())).to.deep.equal(record);
                await this.expectOnlyUnlocksWith(OLD);
            });
        });

        describe("when the vault was written, but nothing says so", function () {
            it("finishes the change if the vault opens with the new password", async function () {
                hooks.afterWrite = fail("Connection reset");
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("doesn't finish the change if the remote holds another vault", async function () {
                // Opens with the new password, but isn't this vault
                const other = { type: "memory", property: randomUUID() };
                const credentials = Credentials.fromDatasource({ ...other }, NEW);
                const otherSource = new VaultSource(
                    "Other",
                    other.type,
                    await credentials.toSecureString()
                );
                await this.manager.addSource(otherSource);
                await otherSource.unlock(Credentials.fromPassword(NEW), {
                    initialiseRemote: true
                });
                hooks.beforeWrite = () => {
                    const store = globalThis[this.config.property];
                    this.ownVault = store.vault;
                    store.vault = globalThis[other.property].vault;
                    throw new Error("Connection reset");
                };
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                globalThis[this.config.property].vault = this.ownVault;
                delete globalThis[other.property];
                expect(error).to.be.an("error");
                expect(error.message).to.match(/connection reset/i);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("doesn't finish the change if the vault is in another format", async function () {
                const other = new Vault(VaultFormatA);
                const { history } = other.format;
                const index = history.findIndex((command) => command.includes(other.id));
                history[index] = history[index].replace(other.id, this.source.vault.id);
                const credentials = Credentials.fromPassword(NEW);
                const content = await new TextDatasource(credentials).save(history, credentials);
                const store = globalThis[this.config.property];
                const own = store.vault;
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                    store.vault = content;
                    throw new Error("Connection reset");
                };
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(error.message).to.match(/connection reset/i);
                expect(writes).to.equal(1);
                expect(store.vault).to.equal(content);
                store.vault = own;
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("keeps the new password's credentials only while unlocked", async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                const getInstances = () =>
                    this.source._pendingCredentials.map((item) => item.credentials);
                expect(getInstances()).to.have.lengthOf(1);
                expect(getInstances()[0]).to.not.equal(null);
                await this.source.lock();
                expect(getInstances()).to.deep.equal([null]);
            });

            it("can be unlocked with the new password if it stays offline", async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(error).to.be.an("error");
                // The first error, not the one from checking
                expect(error.message).to.match(/connection reset/i);
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.expectOnlyUnlocksWith(NEW, ["first"], record);
            });

            it("can save again without locking, once it's online", async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                this.group.createEntry("second");
                expect(await getError(this.source.save())).to.equal(null);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("can update again without locking, once it's online", async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                expect(await getError(this.source.update())).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("can save again if sign-in details are refreshed at the same time", async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                const before = this.source._credentials;
                hooks = {
                    load: async (datasource) => {
                        hooks = {};
                        datasource.emit("updated");
                        await sleep(20);
                        // The refresh replaced the instance during the request
                        expect(this.source._credentials).to.not.equal(before);
                    }
                };
                // No edits: merging them would read the vault a second time,
                // and find the right password then
                expect(await getError(this.source.save())).to.equal(null);
                // Not written back with the old password
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("stores the next offline copy with the new password", async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                await this.source.save();
                await this.source.lock();
                hooks.load = fail("Offline");
                const error = await getError(
                    this.source.unlock(Credentials.fromPassword(NEW), { loadOfflineCopy: true })
                );
                expect(error?.message ?? null).to.equal(null);
                expect(getTitles(this.source)).to.deep.equal(["first"]);
            });

            it("can be unlocked with the new password after a forced lock", async function () {
                const gate = createGate();
                hooks.afterWrite = () => {
                    gate.reach();
                    return NEVER;
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.expectOnlyUnlocksWith(NEW, ["first"], record);
            });

            it("stays usable if the reply comes after a forced lock", async function () {
                const gate = createGate();
                hooks.afterWrite = gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                await change;
                gate.open();
                await sleep(100);
                expect(this.source.status).to.equal(VaultSource.STATUS_LOCKED);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps a newer offline copy if the reply comes after unlocking again", async function () {
                const gate = createGate();
                hooks.afterWrite = gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                await change;
                await this.source.unlock(Credentials.fromPassword(NEW));
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                gate.open();
                await sleep(300);
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("can be unlocked with the new password if the app closes", async function () {
                const gate = createGate();
                hooks.afterWrite = gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                const record = await this.getRecord();
                gate.open();
                expect(await change).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first"], record);
            });
        });

        describe("when the write arrives late", function () {
            beforeEach(async function () {
                // Sent, then a forced lock. The vault still has the old password
                this.gate = createGate();
                hooks.beforeWrite = this.gate.wait;
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await this.gate.reached;
                await this.source.lock({ force: true });
                await change;
                hooks = {};
                this.arrive = async () => {
                    this.gate.open();
                    await sleep(50);
                    expect(await this.getVaultPasswords()).to.deep.equal([NEW]);
                };
            });

            it("keeps the new copy when the old password opens the vault", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                await this.source.lock();
                await this.manager.dehydrate();
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.arrive();
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps both copies through a restart, until the write arrives", async function () {
                const first = this.restart(await this.getRecord());
                await first.unlock(Credentials.fromPassword(OLD));
                await first.lock();
                const record = await first.dehydrate();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.arrive();
                await this.expectOnlyUnlocksWith(NEW, ["first"], record);
            });

            it("removes the old copy when the new password opens the vault", async function () {
                await this.arrive();
                // Not left to the manager's "updated" listener
                this.source.removeAllListeners("updated");
                await this.source.unlock(Credentials.fromPassword(NEW));
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
                await this.source.lock();
                expect(await this.source.testMasterPassword(OLD)).to.equal(false);
            });

            it("keeps both copies if unlocking with the new password fails", async function () {
                await this.arrive();
                let during = null;
                hooks.load = async () => {
                    // In case the app closes now
                    during = await this.getRecord();
                    throw new Error("Offline");
                };
                const error = await getError(this.source.unlock(Credentials.fromPassword(NEW)));
                expect(error.message).to.match(/offline/i);
                expect(this.source.status).to.equal(VaultSource.STATUS_LOCKED);
                expect(await this.getRecordPasswords(during)).to.deep.equal([OLD, NEW]);
                // Before the next dehydration, which would hide a wrong record
                const after = await this.getRecord();
                expect(await this.getRecordPasswords(after)).to.deep.equal([OLD, NEW]);
                await this.manager.dehydrate();
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps both copies if unlocking fails after the vault was opened", async function () {
                await this.arrive();
                const { setValue } = this.manager._cacheStorage;
                this.manager._cacheStorage.setValue = fail("Disk full");
                const error = await getError(this.source.unlock(Credentials.fromPassword(NEW)));
                this.manager._cacheStorage.setValue = setValue;
                expect(error.message).to.match(/disk full/i);
                expect(this.source.status).to.equal(VaultSource.STATUS_LOCKED);
                expect(await this.source.testMasterPassword(OLD)).to.equal(true);
                expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps the new copy if trying again fails before the write", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = fail("Disk full");
                this.source.removeAllListeners("updated");
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                this.sourceStorage.setValue = setValue;
                expect(error.message).to.match(/disk full/i);
                await this.source.lock();
                await this.manager.dehydrate();
                // The first try can still arrive
                await this.arrive();
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps both copies when the new password doesn't open the vault", async function () {
                const error = await getError(this.source.unlock(Credentials.fromPassword(NEW)));
                expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                await this.manager.dehydrate();
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("reports a wrong password like before", async function () {
                const error = await getError(this.source.unlock(Credentials.fromPassword(NEWER)));
                expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                expect(error.message).to.match(/failed decrypting credentials/i);
            });

            it("accepts both passwords in testMasterPassword while locked", async function () {
                expect(await this.source.testMasterPassword(OLD)).to.equal(true);
                expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                expect(await this.source.testMasterPassword(NEWER)).to.equal(false);
            });

            it("only accepts the current password there while unlocked", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                expect(await this.source.testMasterPassword(OLD)).to.equal(true);
                expect(await this.source.testMasterPassword(NEW)).to.equal(false);
            });

            it("removes the new copy once a later change succeeds", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                await this.source.changeMasterPassword(OLD, NEWER);
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([NEWER]);
                await this.expectOnlyUnlocksWith(NEWER);
            });

            it("keeps the copies of every change that may still arrive", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEWER));
                hooks = {};
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW, NEWER]);
                await this.source.lock();
                // The first one arrives. The second one still could
                await this.arrive();
                await this.source.unlock(Credentials.fromPassword(NEW));
                await this.source.lock();
                await this.manager.dehydrate();
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([
                    NEW,
                    NEWER
                ]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("doesn't take an offline copy as proof of the vault's password", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                await this.source.lock();
                // An offline copy that only the new password opens
                const store = globalThis[this.config.property];
                const vaultContent = store.vault;
                await this.arrive();
                const cacheKey = `bcup_archivecache_${this.source.id}`;
                await this.manager._cacheStorage.setValue(cacheKey, store.vault);
                store.vault = vaultContent;
                const options = { loadOfflineCopy: true, storeOfflineCopy: false };
                const error = await getError(
                    this.source.unlock(Credentials.fromPassword(NEW), options)
                );
                expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                await this.manager.dehydrate();
                const passwords = await this.getRecordPasswords(await this.getRecord());
                expect(passwords).to.deep.equal([OLD, NEW]);
                await this.expectOnlyUnlocksWith(OLD);
            });

            it("keeps both copies of a password that was tried before another one", async function () {
                await this.source.unlock(Credentials.fromPassword(OLD));
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEWER));
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                await this.source.lock();
                // Can't be told apart from the second try, so the one between
                // them could still arrive
                await this.arrive();
                await this.source.unlock(Credentials.fromPassword(NEW));
                await this.source.lock();
                await this.manager.dehydrate();
                const passwords = await this.getRecordPasswords(await this.getRecord());
                expect(passwords).to.deep.equal([NEW, NEWER, NEW]);
                await this.expectOnlyUnlocksWith(NEW);
            });
        });

        describe("when the remote holds another vault with the new password", function () {
            beforeEach(async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                const other = { type: "memory", property: randomUUID() };
                const credentials = Credentials.fromDatasource({ ...other }, NEW);
                const source = new VaultSource(
                    "Other",
                    other.type,
                    await credentials.toSecureString()
                );
                await new VaultManager({ autoUpdate: false }).addSource(source);
                await source.unlock(Credentials.fromPassword(NEW), { initialiseRemote: true });
                this.otherVault = globalThis[other.property].vault;
                delete globalThis[other.property];
                const store = globalThis[this.config.property];
                this.ownVault = store.vault;
                store.vault = this.otherVault;
                /** The right vault comes back, and the other one wasn't changed */
                this.expectStillOld = async () => {
                    expect(store.vault).to.equal(this.otherVault);
                    const record = await this.getRecord();
                    expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                    store.vault = this.ownVault;
                    await this.expectOnlyUnlocksWith(OLD, ["first"], record);
                };
            });

            for (const method of ["save", "update"]) {
                it(`keeps both copies after ${method}()`, async function () {
                    const error = await getError(this.source[method]());
                    expect(getErrorCode(error)).to.equal(ErrorCode.VaultMismatch);
                    await this.expectStillOld();
                });
            }

            for (const method of ["localDiffersFromRemote", "mergeFromRemote"]) {
                it(`keeps both copies after ${method}()`, async function () {
                    const error = await getError(this.source[method]());
                    expect(error).to.be.an("error");
                    await this.expectStillOld();
                });
            }

            it("keeps both copies after unlock()", async function () {
                await this.source.lock();
                const error = await getError(this.source.unlock(Credentials.fromPassword(NEW)));
                expect(getErrorCode(error)).to.equal(ErrorCode.VaultMismatch);
                expect(this.source.status).to.equal(VaultSource.STATUS_LOCKED);
                await this.expectStillOld();
            });

            it("keeps both copies after unlock() in a restarted app", async function () {
                const record = await this.getRecord();
                const source = this.restart(record);
                const error = await getError(source.unlock(Credentials.fromPassword(NEW)));
                expect(getErrorCode(error)).to.equal(ErrorCode.VaultMismatch);
                expect(await this.getRecordPasswords(await source.dehydrate())).to.deep.equal([
                    OLD,
                    NEW
                ]);
                await this.expectStillOld();
            });

            it("doesn't use a pending password to create a new vault", async function () {
                await this.source.lock();
                const error = await getError(
                    this.source.unlock(Credentials.fromPassword(NEW), { initialiseRemote: true })
                );
                expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                await this.expectStillOld();
            });
        });

        describe("when the vault is read outside the queue", function () {
            beforeEach(async function () {
                // Written, but the reply was lost and then it was offline
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
            });

            for (const method of ["localDiffersFromRemote", "mergeFromRemote"]) {
                it(`doesn't switch in ${method}()`, async function () {
                    const error = await getError(this.source[method]());
                    expect(getErrorCode(error)).to.equal(ErrorCode.DecryptionFailed);
                    expect(await this.source.testMasterPassword(OLD)).to.equal(true);
                    const record = await this.getRecord();
                    expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                    await this.expectOnlyUnlocksWith(NEW, ["first"], record);
                });

                it(`stays usable after ${method}() together with write()`, async function () {
                    const results = await Promise.all([
                        getError(this.source[method]()),
                        getError(this.source.write())
                    ]);
                    expect(results[1]).to.equal(null);
                    await sleep(300);
                    // write() doesn't read the vault, so it keeps its password
                    await this.expectOnlyUnlocksWith(OLD, ["first"], await this.getRecord());
                });
            }
        });

        describe("when an earlier try with the same password is written", function () {
            beforeEach(async function () {
                // The server still has the first try
                this.store = globalThis[this.config.property];
                this.source._datasource.once("encryptedContent", ({ content }) => {
                    this.firstTry = content;
                });
                hooks.beforeWrite = fail("Timeout");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                /**
                 * The next write fails, just after the first try is written.
                 * `afterwards` is the hook for the writes after it
                 */
                this.arriveDuringNextWrite = (afterwards = null) => {
                    hooks.beforeWrite = () => {
                        hooks.beforeWrite = afterwards;
                        this.store.vault = this.firstTry;
                        throw new Error("Vault is locked");
                    };
                };
            });

            it("keeps edits made since then", async function () {
                this.group.createEntry("second");
                this.arriveDuringNextWrite();
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("keeps edits saved since then", async function () {
                this.group.createEntry("second");
                await this.source.save();
                this.arriveDuringNextWrite();
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("fails, and keeps the edits, if they can't be written either", async function () {
                this.group.createEntry("second");
                this.arriveDuringNextWrite(fail("Disk full"));
                const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(error).to.be.an("error");
                expect(error.message).to.match(/disk full/i);
                expect(this.source.vault.format.dirty).to.equal(true);
                expect(getTitles(this.source)).to.deep.equal(["first", "second"]);
                const record = await this.getRecord();
                expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                hooks = {};
                expect(await getError(this.source.save())).to.equal(null);
                expect(this.source.vault.format.dirty).to.equal(false);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("doesn't write twice if the content is the same", async function () {
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                hooks.afterWrite = fail("Connection reset");
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                expect(writes).to.equal(1);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps edits saved since then if update() finds it", async function () {
                this.group.createEntry("second");
                await this.source.save();
                this.store.vault = this.firstTry;
                expect(await getError(this.source.update())).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("reports it if update() can't write those edits", async function () {
                this.group.createEntry("second");
                await this.source.save();
                this.store.vault = this.firstTry;
                hooks.beforeWrite = fail("Disk full");
                const error = await getError(this.source.update());
                expect(error).to.be.an("error");
                expect(error.message).to.match(/disk full/i);
                expect(this.source.vault.format.dirty).to.equal(true);
                hooks = {};
                await this.source.save();
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            for (const method of ["save", "update"]) {
                it(`keeps edits saved since then if the read after the switch fails in ${method}()`, async function () {
                    this.group.createEntry("second");
                    await this.source.save();
                    this.store.vault = this.firstTry;
                    let loads = 0;
                    hooks.load = () => {
                        loads += 1;
                        // After one with each password, so it has switched
                        if (loads === 3) throw new Error("Offline");
                    };
                    const error = await getError(this.source[method]());
                    expect(error.message).to.match(/offline/i);
                    expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                    expect(this.source.vault.format.dirty).to.equal(true);
                    hooks = {};
                    // Finds no other password this time
                    expect(await getError(this.source.update())).to.equal(null);
                    expect(this.source.vault.format.dirty).to.equal(false);
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });

                it(`keeps edits saved since then if the write after the switch fails in ${method}()`, async function () {
                    this.group.createEntry("second");
                    await this.source.save();
                    this.store.vault = this.firstTry;
                    hooks.beforeWrite = fail("Disk full");
                    const error = await getError(this.source[method]());
                    expect(error.message).to.match(/disk full/i);
                    expect(this.source.vault.format.dirty).to.equal(true);
                    // Not forgotten if it fails again
                    expect(await getError(this.source.update())).to.be.an("error");
                    expect(this.source.vault.format.dirty).to.equal(true);
                    hooks = {};
                    expect(await getError(this.source.update())).to.equal(null);
                    expect(this.source.vault.format.dirty).to.equal(false);
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });
            }

            it("still has unsaved changes after mergeFromRemote(), until they're saved", async function () {
                this.group.createEntry("second");
                await this.source.save();
                this.store.vault = this.firstTry;
                hooks.beforeWrite = fail("Disk full");
                await getError(this.source.update());
                hooks = {};
                await this.source.mergeFromRemote();
                expect(this.source.vault.format.dirty).to.equal(true);
                await this.source.save();
                expect(this.source.vault.format.dirty).to.equal(false);
                // Saved, so merging leaves nothing to save any more
                await this.source.mergeFromRemote();
                expect(this.source.vault.format.dirty).to.equal(false);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            for (const method of ["update", "save", "write"]) {
                it(`doesn't write in later updates once ${method}() has saved the edits`, async function () {
                    this.group.createEntry("second");
                    await this.source.save();
                    this.store.vault = this.firstTry;
                    hooks.beforeWrite = fail("Disk full");
                    await getError(this.source.update());
                    hooks = {};
                    await this.source[method]();
                    let writes = 0;
                    hooks.beforeWrite = () => {
                        writes += 1;
                    };
                    // Differs from the open vault again, without another switch
                    const saved = this.store.vault;
                    this.group.createEntry("third");
                    await this.source.update();
                    expect(writes).to.equal(0);
                    expect(this.store.vault).to.equal(saved);
                });
            }

            it("doesn't write in later updates once the change has saved the edits", async function () {
                this.group.createEntry("second");
                this.arriveDuringNextWrite();
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                this.group.createEntry("third");
                await this.source.update();
                expect(writes).to.equal(0);
            });

            it("doesn't write after a forced lock while it reads the vault again", async function () {
                this.group.createEntry("second");
                const gate = createGate();
                let writes = 0;
                this.arriveDuringNextWrite(() => {
                    writes += 1;
                });
                const { beforeWrite } = hooks;
                hooks.beforeWrite = () => {
                    hooks.load = gate.wait;
                    return beforeWrite();
                };
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                hooks.load = null;
                gate.open();
                await sleep(300);
                expect(writes).to.equal(0);
                expect(this.store.vault).to.equal(this.firstTry);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("still writes the edits if the vault has the old password again", async function () {
                const { vault: before } = this.store;
                this.group.createEntry("second");
                this.arriveDuringNextWrite(fail("Disk full"));
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                this.store.vault = before;
                expect(await getError(this.source.update())).to.equal(null);
                expect(this.source.vault.format.dirty).to.equal(false);
                await this.expectOnlyUnlocksWith(OLD, ["first", "second"]);
            });

            for (const stage of ["merging", "writing"]) {
                it(`isn't confused by an update that a forced lock dropped while ${stage}`, async function () {
                    /** Leaves an edit that only writing a merge would save */
                    const leaveEdit = async (password, newPassword) => {
                        let content = null;
                        this.source._datasource.once("encryptedContent", (event) => {
                            content = event.content;
                        });
                        hooks.beforeWrite = fail("Timeout");
                        await getError(this.source.changeMasterPassword(password, newPassword));
                        hooks = {};
                        const [group] = this.source.vault.getAllGroups();
                        group.createEntry(`saved with ${password}`);
                        await this.source.save();
                        this.store.vault = content;
                        hooks.beforeWrite = fail("Disk full");
                        await getError(this.source.update());
                        hooks = {};
                        expect(this.source.vault.format.dirty).to.equal(true);
                    };
                    await leaveEdit(OLD, NEW);
                    const gate = createGate();
                    const datasource = this.source._datasource;
                    const { load } = datasource;
                    let loads = 0;
                    datasource.load = async function (credentials) {
                        loads += 1;
                        const result = await load.call(this, credentials);
                        // It merges straight away, without comparing first
                        if (stage === "merging" && loads === 1) await gate.wait();
                        return result;
                    };
                    if (stage === "writing") datasource.save = gate.wait;
                    const update = getError(this.source.update());
                    await gate.reached;
                    await this.source.lock({ force: true });
                    expect(getErrorCode(await update)).to.equal(ErrorCode.SourceLocked);
                    await this.source.unlock(Credentials.fromPassword(NEW));
                    await leaveEdit(NEW, NEWER);
                    let writes = 0;
                    hooks.beforeWrite = () => {
                        writes += 1;
                    };
                    gate.open();
                    await sleep(300);
                    expect(writes).to.equal(0);
                    expect(this.source.vault.format.dirty).to.equal(true);
                    expect(await getError(this.source.update())).to.equal(null);
                    expect(writes).to.equal(1);
                    await this.expectOnlyUnlocksWith(NEWER, ["first", `saved with ${NEW}`]);
                });
            }

            it("keeps what another device saved with the new password", async function () {
                // It opened the first try
                const credentials = Credentials.fromPassword(NEW);
                const datasource = new TextDatasource(credentials);
                datasource.setContent(this.firstTry);
                const { Format, history } = await datasource.load(credentials);
                const vault = Vault.createFromHistory(history, Format);
                vault.getAllGroups()[0].createEntry("other device");
                this.firstTry = await datasource.save(vault.format.history, credentials);
                this.group.createEntry("second");
                this.arriveDuringNextWrite();
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "other device", "second"]);
            });

            it("updates the stored copies of linked values before it writes", async function () {
                const target = this.group.createEntry("target").setProperty("password", "one");
                const linked = this.group.createEntry("linked");
                linked.linkProperty("password", target);
                target.setProperty("password", "two");
                this.arriveDuringNextWrite();
                expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
                const credentials = Credentials.fromPassword(NEW);
                const datasource = new TextDatasource(credentials);
                datasource.setContent(this.store.vault);
                const { Format, history } = await datasource.load(credentials);
                const vault = Vault.createFromHistory(history, Format);
                // A broken link shows its stored copy
                vault.findEntryByID(target.id).delete();
                expect(vault.findEntryByID(linked.id).getProperty("password")).to.equal("two");
            });

            it("doesn't write after locking and unlocking", async function () {
                this.store.vault = this.firstTry;
                let loads = 0;
                hooks.load = () => {
                    loads += 1;
                    if (loads === 3) throw new Error("Offline");
                };
                await getError(this.source.update());
                hooks = {};
                await this.source.lock();
                await this.source.unlock(Credentials.fromPassword(NEW));
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                this.source.vault.getAllGroups()[0].createEntry("unsaved");
                await this.source.update();
                expect(writes).to.equal(0);
            });

            it("writes once if update() finds no differences", async function () {
                // They don't show everything, eg. deletions
                this.store.vault = this.firstTry;
                let writes = 0;
                hooks.beforeWrite = () => {
                    writes += 1;
                };
                expect(await getError(this.source.update())).to.equal(null);
                expect(writes).to.equal(1);
                expect(this.source.canBeUpdated()).to.equal(true);
                expect(await getError(this.source.update())).to.equal(null);
                expect(writes).to.equal(1);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps another device's edits in a later update(), and says so", async function () {
                this.group.createEntry("second");
                await this.source.save();
                this.store.vault = this.firstTry;
                hooks.beforeWrite = fail("Disk full");
                await getError(this.source.update());
                hooks = {};
                this.store.vault = await editContent(this.store.vault, NEW, (vault) => {
                    vault.getAllGroups()[0].createEntry("other device");
                });
                let events = 0;
                this.source.on("updated", () => {
                    events += 1;
                });
                expect(await getError(this.source.update())).to.equal(null);
                expect(events).to.equal(1);
                await this.expectOnlyUnlocksWith(NEW, ["first", "other device", "second"]);
            });

            it("still has unsaved changes if that write fails", async function () {
                this.store.vault = this.firstTry;
                hooks.beforeWrite = fail("Disk full");
                const error = await getError(this.source.update());
                expect(error).to.be.an("error");
                expect(error.message).to.match(/disk full/i);
                expect(this.source.vault.format.dirty).to.equal(true);
                hooks = {};
                expect(await getError(this.source.update())).to.equal(null);
                expect(this.source.vault.format.dirty).to.equal(false);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps a deletion that was saved since then", async function () {
                const entry = this.group.createEntry("deleted");
                const { id } = entry;
                await this.source.save();
                const { vault: otherCopy } = this.store;
                entry.delete(true);
                await this.source.save();
                this.store.vault = this.firstTry;
                expect(await getError(this.source.update())).to.equal(null);
                expect(await getDeletedEntries(this.store.vault, NEW)).to.deep.equal([id]);
                // So a copy that still has the entry doesn't bring it back
                await this.source.lock();
                await this.source.unlock(Credentials.fromPassword(NEW));
                await this.source.mergeFromCredentials(
                    Credentials.fromDatasource({ type: "text", content: otherCopy }, OLD)
                );
                expect(getTitles(this.source)).to.deep.equal(["first"]);
            });

            it("keeps a deletion that wasn't saved", async function () {
                // Of an entry from another device, which update() had merged
                this.store.vault = await editContent(this.store.vault, OLD, (vault) => {
                    vault.getAllGroups()[0].createEntry("deleted");
                });
                await this.source.update();
                const entry = this.source.vault
                    .getAllEntries()
                    .find((item) => item.getProperty("title") === "deleted");
                const { id } = entry;
                entry.delete(true);
                this.store.vault = this.firstTry;
                expect(await getError(this.source.update())).to.equal(null);
                expect(await getDeletedEntries(this.store.vault, NEW)).to.deep.equal([id]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps another device's deletion in save()", async function () {
                // It opened the first try
                let id = null;
                this.store.vault = await editContent(this.firstTry, NEW, (vault) => {
                    const entry = vault.getAllGroups()[0].createEntry("deleted");
                    id = entry.id;
                    entry.delete(true);
                });
                expect(await getError(this.source.save())).to.equal(null);
                expect(await getDeletedEntries(this.store.vault, NEW)).to.deep.equal([id]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("doesn't save with the old password if it can't tell which one is right", async function () {
                this.group.createEntry("second");
                let loads = 0;
                hooks.load = () => {
                    loads += 1;
                    if (loads === 1) throw new Error("Offline");
                };
                this.store.vault = this.firstTry;
                const error = await getError(this.source.save());
                expect(error).to.be.an("error");
                expect(error.message).to.match(/offline/i);
                expect(this.store.vault).to.equal(this.firstTry);
                expect(loads).to.equal(1);
                hooks = {};
                expect(await getError(this.source.save())).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });
        });

        describe("when a later request finds out that the change was made", function () {
            beforeEach(async function () {
                hooks.afterWrite = () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                };
                await getError(this.source.changeMasterPassword(OLD, NEW));
                hooks = {};
                this.events = [];
                this.source.on("passwordChanged", () => this.events.push("passwordChanged"));
            });

            for (const method of ["save", "update"]) {
                it(`says so once, in ${method}()`, async function () {
                    await this.source[method]();
                    await this.source[method]();
                    expect(this.events).to.deep.equal(["passwordChanged"]);
                    expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                });
            }

            it("says so once, in unlock()", async function () {
                await this.source.lock();
                await this.source.unlock(Credentials.fromPassword(NEW));
                expect(this.source.status).to.equal(VaultSource.STATUS_UNLOCKED);
                await this.source.lock();
                await this.source.unlock(Credentials.fromPassword(NEW));
                expect(this.events).to.deep.equal(["passwordChanged"]);
            });

            for (const event of ["passwordChanged", "updated"]) {
                it(`doesn't fail if a listener for "${event}" does`, async function () {
                    this.source.once(event, () => {
                        throw new Error("Listener");
                    });
                    this.group.createEntry("second");
                    expect(await getError(this.source.save())).to.equal(null);
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });
            }

            it("still stores the result later if storing it and a listener fail", async function () {
                // The manager tries again after "updated"
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = function () {
                    this.setValue = setValue;
                    return Promise.reject(new Error("Disk full"));
                };
                this.source.on("passwordChanged", () => {
                    throw new Error("Listener");
                });
                let updated = 0;
                this.source.on("updated", () => {
                    updated += 1;
                });
                await this.source._enqueueStateChange((assertCurrent) =>
                    this.source._settlePassword(assertCurrent)
                );
                expect(updated).to.equal(1);
                await this.manager.dehydrate();
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([NEW]);
            });

            it("says so if a forced lock interrupts storing the result", async function () {
                const gate = createGate();
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = async function (...args) {
                    this.setValue = setValue;
                    await gate.wait();
                    return setValue.apply(this, args);
                };
                const update = getError(this.source.update());
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await update)).to.equal(ErrorCode.SourceLocked);
                // Even if it's never stored
                expect(this.events).to.deep.equal(["passwordChanged"]);
                await this.source.unlock(Credentials.fromPassword(NEW));
                let loads = 0;
                hooks.load = () => {
                    loads += 1;
                };
                gate.open();
                await sleep(300);
                // The update stops there
                expect(loads).to.equal(0);
                expect(this.events).to.deep.equal(["passwordChanged"]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("keeps a newer offline copy if a listener locks the source by force", async function () {
                const gate = createGate();
                const { setValue } = this.sourceStorage;
                this.source.removeAllListeners("updated");
                this.sourceStorage.setValue = async function (...args) {
                    this.setValue = setValue;
                    await gate.wait();
                    return setValue.apply(this, args);
                };
                let lock = null;
                this.source.once("passwordChanged", () => {
                    lock = this.source.lock({ force: true });
                });
                const update = getError(this.source.update());
                await gate.reached;
                await lock;
                expect(getErrorCode(await update)).to.equal(ErrorCode.SourceLocked);
                await this.source.unlock(Credentials.fromPassword(NEW));
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                gate.open();
                await sleep(300);
                expect(await this.source.checkOfflineCopy()).to.equal(true);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("removes the old offline copy", async function () {
                const key = `bcup_archivecache_${this.source.id}`;
                await this.manager._cacheStorage.setValue(key, "old copy");
                await this.source.update();
                expect(await this.source.checkOfflineCopy()).to.equal(false);
            });

            it("says why it can't find out which password is right", async function () {
                let loads = 0;
                hooks.load = () => {
                    loads += 1;
                    if (loads === 2) throw new Error("Offline");
                };
                const error = await getError(this.source.save());
                expect(error.message).to.match(/offline/i);
                expect(this.events).to.deep.equal([]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            it("still finds out after a lock that failed", async function () {
                this.source.once("locked", () => {
                    throw new Error("Listener");
                });
                expect(await getError(this.source.lock())).to.be.an("error");
                expect(this.source.status).to.equal(VaultSource.STATUS_UNLOCKED);
                this.group.createEntry("second");
                expect(await getError(this.source.save())).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            it("changes nothing if a read from before a forced lock ends after another change", async function () {
                const content = globalThis[this.config.property].vault;
                const gate = createGate();
                const datasource = this.source._datasource;
                const { load } = datasource;
                let loads = 0;
                datasource.load = async function (credentials) {
                    loads += 1;
                    if (loads !== 2) return load.call(this, credentials);
                    // Answers with what the vault was when this was sent
                    const copy = new TextDatasource(Credentials.fromPassword(NEW));
                    copy.setContent(content);
                    const result = await copy.load(Credentials.fromPassword(NEW));
                    await gate.wait();
                    return result;
                };
                const save = getError(this.source.save());
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await save)).to.equal(ErrorCode.SourceLocked);
                await this.source.unlock(Credentials.fromPassword(NEW));
                await this.source.changeMasterPassword(NEW, NEWER);
                gate.open();
                await sleep(300);
                expect(await this.source.testMasterPassword(NEWER)).to.equal(true);
                expect(await this.getRecordPasswords(await this.getRecord())).to.deep.equal([
                    NEWER
                ]);
                await this.expectOnlyUnlocksWith(NEWER);
            });

            it("doesn't fail if only removing the old offline copy fails", async function () {
                const { setValue } = this.manager._cacheStorage;
                this.manager._cacheStorage.setValue = fail("Disk full");
                expect(await getError(this.source.update())).to.equal(null);
                this.manager._cacheStorage.setValue = setValue;
                expect(this.events).to.deep.equal(["passwordChanged"]);
                await this.expectOnlyUnlocksWith(NEW);
            });

            for (const [number, password] of [
                [1, "current"],
                [2, "new"]
            ]) {
                it(`changes nothing after a forced lock during the read with the ${password} password`, async function () {
                    const gate = createGate();
                    let loads = 0;
                    hooks.load = () => {
                        loads += 1;
                        return loads === number ? gate.wait() : undefined;
                    };
                    const save = getError(this.source.save());
                    await gate.reached;
                    await this.source.lock({ force: true });
                    expect(getErrorCode(await save)).to.equal(ErrorCode.SourceLocked);
                    hooks = {};
                    const record = await this.getRecord();
                    // Stored after the lock, eg. by unlocking again
                    const key = `bcup_archivecache_${this.source.id}`;
                    await this.manager._cacheStorage.setValue(key, "newer copy");
                    gate.open();
                    await sleep(300);
                    expect(this.events).to.deep.equal([]);
                    expect(await this.getRecord()).to.equal(record);
                    expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
                    expect(await this.source.getOfflineContent()).to.equal("newer copy");
                    // Nor does the next update write anything
                    await this.source.unlock(Credentials.fromPassword(NEW));
                    let writes = 0;
                    hooks.beforeWrite = () => {
                        writes += 1;
                    };
                    this.source.vault.getAllGroups()[0].createEntry("unsaved");
                    await this.source.update();
                    expect(writes).to.equal(0);
                    await this.expectOnlyUnlocksWith(NEW);
                });
            }

            it("removes the old offline copy even if storing the source fails", async function () {
                const key = `bcup_archivecache_${this.source.id}`;
                await this.manager._cacheStorage.setValue(key, "old copy");
                const { setValue } = this.sourceStorage;
                this.sourceStorage.setValue = fail("Disk full");
                this.source.removeAllListeners("updated");
                expect(await getError(this.source.update())).to.equal(null);
                this.sourceStorage.setValue = setValue;
                expect(await this.source.checkOfflineCopy()).to.equal(false);
                await this.expectOnlyUnlocksWith(NEW);
            });
        });

        it("uses the right one of several changes when saving", async function () {
            hooks.beforeWrite = fail("Offline");
            await getError(this.source.changeMasterPassword(OLD, NEW));
            hooks = {
                afterWrite: () => {
                    hooks.load = fail("Offline");
                    throw new Error("Connection reset");
                }
            };
            await getError(this.source.changeMasterPassword(OLD, NEWER));
            hooks = {};
            this.group.createEntry("second");
            expect(await getError(this.source.save())).to.equal(null);
            await this.expectOnlyUnlocksWith(NEWER, ["first", "second"]);
        });

        it("succeeds if only storing the result fails", async function () {
            const { setValue } = this.sourceStorage;
            hooks.afterWrite = () => {
                this.sourceStorage.setValue = fail("Disk full");
                this.source.removeAllListeners("updated");
            };
            expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
            this.sourceStorage.setValue = setValue;
            await this.expectOnlyUnlocksWith(NEW);
        });

        it("has no unsaved changes after it worked", async function () {
            // No edit: merging it in the change's update would clear this too
            this.source.vault.format.dirty = true;
            await this.source.changeMasterPassword(OLD, NEW);
            expect(this.source.canBeUpdated()).to.equal(true);
        });

        it("keeps a newer offline copy if storing the result is slow", async function () {
            const gate = createGate();
            const { setValue } = this.sourceStorage;
            hooks.afterWrite = () => {
                this.source.removeAllListeners("updated");
                this.sourceStorage.setValue = async function (...args) {
                    this.setValue = setValue;
                    await gate.wait();
                    return setValue.apply(this, args);
                };
            };
            const change = getError(this.source.changeMasterPassword(OLD, NEW));
            await gate.reached;
            await this.source.lock({ force: true });
            await change;
            hooks = {};
            await this.source.unlock(Credentials.fromPassword(NEW));
            expect(await this.source.checkOfflineCopy()).to.equal(true);
            gate.open();
            await sleep(300);
            expect(await this.source.checkOfflineCopy()).to.equal(true);
        });

        it("doesn't store a source that is removed while its record is made", async function () {
            const gate = createGate();
            const createRecord = this.source._createRecord;
            this.source._createRecord = async function () {
                this._createRecord = createRecord;
                const record = await createRecord.call(this);
                await gate.wait();
                return record;
            };
            this.source.removeAllListeners("updated");
            const change = getError(this.source.changeMasterPassword(OLD, NEW));
            await gate.reached;
            await this.manager.removeSource(this.source.id);
            gate.open();
            await change;
            await sleep(50);
            expect(await this.sourceStorage.getAllKeys()).to.not.include(this.key);
        });

        it("makes a record from credentials and copies that belong together", async function () {
            hooks.beforeWrite = fail("Offline");
            await getError(this.source.changeMasterPassword(OLD, NEW));
            const gate = createGate();
            const credentials = this.source._credentials;
            const { toSecureString } = credentials;
            credentials.toSecureString = async function () {
                await gate.wait();
                return toSecureString.call(this);
            };
            const creating = this.source._createRecord();
            await gate.reached;
            this.source._usePendingCredentials(this.source._pendingCredentials[0]);
            gate.open();
            expect(await this.getRecordPasswords(await creating)).to.deep.equal([OLD, NEW]);
        });

        it("succeeds if only updating the insights fails", async function () {
            this.source._datasource.updateInsights = fail("No insights");
            expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
            await this.expectOnlyUnlocksWith(NEW);
        });

        for (const step of ["storing the result", "updating the insights"]) {
            it(`says that it worked if a forced lock interrupts ${step}`, async function () {
                const events = [];
                this.source.on("passwordChanged", () => events.push("passwordChanged"));
                const gate = createGate();
                const { setValue } = this.sourceStorage;
                if (step === "storing the result") {
                    hooks.afterWrite = () => {
                        this.sourceStorage.setValue = async function (...args) {
                            this.setValue = setValue;
                            await gate.wait();
                            return setValue.apply(this, args);
                        };
                    };
                } else {
                    this.source._datasource.updateInsights = gate.wait;
                }
                const change = getError(this.source.changeMasterPassword(OLD, NEW));
                await gate.reached;
                await this.source.lock({ force: true });
                expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
                expect(events).to.deep.equal(["passwordChanged"]);
                gate.open();
                await sleep(300);
                expect(events).to.deep.equal(["passwordChanged"]);
                await this.expectOnlyUnlocksWith(NEW);
            });
        }

        it("doesn't say that it worked if a forced lock comes before the switch", async function () {
            const events = [];
            this.source.on("passwordChanged", () => events.push("passwordChanged"));
            const gate = createGate();
            hooks.beforeWrite = gate.wait;
            const change = getError(this.source.changeMasterPassword(OLD, NEW));
            await gate.reached;
            await this.source.lock({ force: true });
            expect(getErrorCode(await change)).to.equal(ErrorCode.SourceLocked);
            hooks = {};
            gate.open();
            await sleep(300);
            expect(events).to.deep.equal([]);
            // It was written, so unlocking finds out
            await this.source.unlock(Credentials.fromPassword(NEW));
            expect(events).to.deep.equal(["passwordChanged"]);
            await this.expectOnlyUnlocksWith(NEW);
        });

        for (const method of ["save", "update"]) {
            it(`keeps the credentials of a later change if ${method}() finds an earlier one`, async function () {
                const tries = [];
                this.source._datasource.on("encryptedContent", ({ content }) =>
                    tries.push(content)
                );
                hooks.beforeWrite = fail("Timeout");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                await getError(this.source.changeMasterPassword(OLD, NEWER));
                hooks = {};
                const [first, second] = tries;
                const store = globalThis[this.config.property];
                store.vault = first;
                expect(await getError(this.source[method]())).to.equal(null);
                expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                store.vault = second;
                await this.expectOnlyUnlocksWith(NEWER);
            });
        }

        describe("when an edit still has to be written", function () {
            beforeEach(function () {
                this.store = globalThis[this.config.property];
                /** Leaves an edit that only the next update() or save() writes */
                this.leaveEdit = async () => {
                    let firstTry = null;
                    this.source._datasource.once("encryptedContent", ({ content }) => {
                        firstTry = content;
                    });
                    hooks.beforeWrite = fail("Timeout");
                    await getError(this.source.changeMasterPassword(OLD, NEW));
                    hooks = {};
                    this.source.vault.getAllGroups()[0].createEntry("second");
                    await this.source.save();
                    this.store.vault = firstTry;
                    hooks.beforeWrite = fail("Disk full");
                    await getError(this.source.update());
                    hooks = {};
                    expect(this.source.vault.format.dirty).to.equal(true);
                };
            });

            for (const method of ["save", "write"]) {
                it(`still writes it after a slow reply to ${method}() from before a forced lock`, async function () {
                    const gate = createGate();
                    hooks.afterWrite = gate.wait;
                    const slow = getError(this.source[method]());
                    await gate.reached;
                    await this.source.lock({ force: true });
                    expect(getErrorCode(await slow)).to.equal(ErrorCode.SourceLocked);
                    hooks = {};
                    await this.source.unlock(Credentials.fromPassword(OLD));
                    await this.leaveEdit();
                    gate.open();
                    await sleep(100);
                    expect(await getError(this.source.update())).to.equal(null);
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });
            }

            it("still writes it after a lock that failed", async function () {
                await this.leaveEdit();
                this.source.once("locked", () => {
                    throw new Error("Listener");
                });
                expect(await getError(this.source.lock())).to.be.an("error");
                expect(await getError(this.source.update())).to.equal(null);
                await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
            });

            describe("and the vault is converted", function () {
                beforeEach(async function () {
                    const vault = Vault.createWithDefaults(VaultFormatA);
                    vault.getAllGroups()[0].createEntry("first");
                    const credentials = Credentials.fromPassword(OLD);
                    await this.source.lock();
                    this.store.vault = await new TextDatasource(credentials).save(
                        vault.format.history,
                        credentials
                    );
                    await this.source.unlock(Credentials.fromPassword(OLD));
                    /** Writing the converted vault saves the edit */
                    this.expectUnsavedUntilWritten = async () => {
                        expect(this.source.vault.format.getFormat().getFormatID()).to.equal("b");
                        expect(this.source.vault.format.dirty).to.equal(true);
                        hooks.beforeWrite = fail("Disk full");
                        expect(await getError(this.source.write())).to.be.an("error");
                        expect(this.source.vault.format.dirty).to.equal(true);
                        hooks = {};
                        await this.source.write();
                        expect(this.source.vault.format.dirty).to.equal(false);
                    };
                });

                it("has no unsaved changes if nothing has to be written", async function () {
                    await this.source.convert("b");
                    expect(this.source.vault.format.dirty).to.equal(false);
                });

                it("still has unsaved changes", async function () {
                    await this.leaveEdit();
                    await this.source.convert("b");
                    await this.expectUnsavedUntilWritten();
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });

                it("still has unsaved changes if that happens while it finds the password", async function () {
                    let firstTry = null;
                    this.source._datasource.once("encryptedContent", ({ content }) => {
                        firstTry = content;
                    });
                    hooks.beforeWrite = fail("Timeout");
                    await getError(this.source.changeMasterPassword(OLD, NEW));
                    hooks = {};
                    this.source.vault.getAllGroups()[0].createEntry("second");
                    await this.source.save();
                    this.store.vault = firstTry;
                    hooks.load = () => {
                        hooks = {};
                        return this.source.convert("b");
                    };
                    expect(await getError(this.source.update())).to.be.an("error");
                    expect(await this.source.testMasterPassword(NEW)).to.equal(true);
                    await this.expectUnsavedUntilWritten();
                    await this.expectOnlyUnlocksWith(NEW, ["first", "second"]);
                });

                it("still has unsaved changes if that happens while a change reads the vault again", async function () {
                    let firstTry = null;
                    this.source._datasource.once("encryptedContent", ({ content }) => {
                        firstTry = content;
                    });
                    hooks.beforeWrite = fail("Timeout");
                    await getError(this.source.changeMasterPassword(OLD, NEW));
                    this.source.vault.getAllGroups()[0].createEntry("second");
                    hooks.beforeWrite = () => {
                        this.store.vault = firstTry;
                        hooks.beforeWrite = fail("Disk full");
                        hooks.load = () => {
                            hooks.load = null;
                            return this.source.convert("b");
                        };
                        throw new Error("Vault is locked");
                    };
                    const error = await getError(this.source.changeMasterPassword(OLD, NEW));
                    expect(error.message).to.match(/disk full/i);
                    expect(this.source.vault.format.getFormat().getFormatID()).to.equal("b");
                    expect(this.source.vault.format.dirty).to.equal(true);
                    expect(getTitles(this.source)).to.deep.equal(["first", "second"]);
                });
            });
        });

        describe("when the service's own password changes too", function () {
            beforeEach(function () {
                this.calls = [];
                const datasource = this.source._datasource;
                datasource.supportsPasswordChange = () => true;
                datasource.changePassword = async (credentials, preflight) => {
                    this.calls.push(preflight ? "check" : "change");
                    return true;
                };
            });

            it("changes it after the vault was written", async function () {
                hooks.beforeWrite = () => {
                    this.calls.push("write");
                };
                await this.source.changeMasterPassword(OLD, NEW);
                expect(this.calls).to.deep.equal(["check", "write", "change"]);
            });

            it("changes it if only the reply was lost", async function () {
                hooks.afterWrite = fail("Connection reset");
                await this.source.changeMasterPassword(OLD, NEW);
                expect(this.calls).to.deep.equal(["check", "change"]);
            });

            it("doesn't change it if the vault wasn't written", async function () {
                hooks.beforeWrite = fail("Offline");
                await getError(this.source.changeMasterPassword(OLD, NEW));
                expect(this.calls).to.deep.equal(["check"]);
            });
        });

        it("stores both copies before it writes, with the old one as the main one", async function () {
            let record = null;
            hooks.beforeWrite = async () => {
                record = await this.getRecord();
            };
            await this.source.changeMasterPassword(OLD, NEW);
            expect(await this.getRecordPasswords(record)).to.deep.equal([OLD, NEW]);
            // All that versions without pending credentials read
            const { credentials } = JSON.parse(record);
            expect(await opens(Credentials.fromSecureString(credentials, OLD))).to.equal(true);
        });

        it("leaves no offline copy for the old password", async function () {
            // Stores an offline copy between the change's update and its write
            let save = null;
            hooks.load = () => {
                save ??= getError(this.source.save());
            };
            this.group.createEntry("second");
            expect(await getError(this.source.changeMasterPassword(OLD, NEW))).to.equal(null);
            await save;
            const content = await this.source.getOfflineContent();
            if (content) {
                const datasource = new TextDatasource(Credentials.fromPassword(OLD));
                datasource.setContent(content);
                expect(await opens(datasource.load(Credentials.fromPassword(OLD)))).to.equal(false);
            }
        });

        it("doesn't store a source again that was removed during the change", async function () {
            const gate = createGate();
            hooks.beforeWrite = gate.wait;
            const change = getError(this.source.changeMasterPassword(OLD, NEW));
            await gate.reached;
            await this.manager.removeSource(this.source.id);
            gate.open();
            await change;
            await sleep(50);
            expect(await this.sourceStorage.getAllKeys()).to.not.include(this.key);
        });

        it("keeps new sign-in details that arrive during the change", async function () {
            hooks.beforeWrite = async (datasource) => {
                hooks.beforeWrite = null;
                setClosedEnv(true);
                const data = datasource.credentials.getCredentialsData();
                datasource.credentials.setCredentialsData({
                    ...data,
                    datasource: { ...data.datasource, token: "refreshed" }
                });
                setClosedEnv(false);
                datasource.emit("updated");
                await sleep(20);
            };
            await this.source.changeMasterPassword(OLD, NEW);
            await this.manager.dehydrate();
            const { credentials } = JSON.parse(await this.getRecord());
            const stored = await Credentials.fromSecureString(credentials, NEW);
            setClosedEnv(true);
            const { token } = stored.getCredentialsData().datasource;
            setClosedEnv(false);
            expect(token).to.equal("refreshed");
            await this.expectOnlyUnlocksWith(NEW);
        });

        it("stores new sign-in details that arrive while its record is made", async function () {
            const gate = createGate();
            const createRecord = this.source._createRecord;
            this.source._createRecord = async function () {
                this._createRecord = createRecord;
                const record = await createRecord.call(this);
                await gate.wait();
                return record;
            };
            this.source.removeAllListeners("updated");
            let record = null;
            hooks.beforeWrite = async () => {
                record = await this.getRecord();
            };
            const change = getError(this.source.changeMasterPassword(OLD, NEW));
            await gate.reached;
            const datasource = this.source._datasource;
            setClosedEnv(true);
            const data = datasource.credentials.getCredentialsData();
            datasource.credentials.setCredentialsData({
                ...data,
                datasource: { ...data.datasource, token: "refreshed" }
            });
            setClosedEnv(false);
            datasource.emit("updated");
            await sleep(20);
            gate.open();
            expect(await change).to.equal(null);
            const { credentials } = JSON.parse(record);
            const stored = await Credentials.fromSecureString(credentials, OLD);
            setClosedEnv(true);
            const { token } = stored.getCredentialsData().datasource;
            setClosedEnv(false);
            expect(token).to.equal("refreshed");
        });

        it("stays usable if sign-in details are refreshed after a failed change", async function () {
            hooks.beforeWrite = fail("Offline");
            await getError(this.source.changeMasterPassword(OLD, NEW));
            hooks = {};
            this.source._datasource.emit("updated");
            await sleep(200);
            await this.manager.dehydrate();
            await this.expectOnlyUnlocksWith(OLD);
        });

        it("ignores pending credentials it can't read in a stored record", async function () {
            const record = JSON.parse(await this.getRecord());
            const newCopy = await Credentials.fromDatasource(
                { ...this.config },
                NEW
            ).toSecureString();
            for (const pendingCredentials of [
                [newCopy],
                [{ credentials: newCopy }],
                [{ credentials: newCopy, vaultID: 1 }],
                null,
                "text",
                {},
                [1, null, {}, "text"],
                [{ credentials: "damaged", vaultID: "id" }],
                [{ credentials: record.credentials }, { vaultID: "id" }]
            ]) {
                const source = this.restart(JSON.stringify({ ...record, pendingCredentials }));
                const error = await getError(source.unlock(Credentials.fromPassword(NEW)));
                expect(error.message).to.match(/failed decrypting credentials/i);
                await source.unlock(Credentials.fromPassword(OLD));
                await source.lock();
            }
        });
    });
}
