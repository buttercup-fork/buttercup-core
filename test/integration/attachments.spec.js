import { basename, dirname, join, resolve } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "chai";
import sinon from "sinon";
import { dirSync } from "tmp";
import {
    AttachmentManager,
    Credentials,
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
import { registerDatasourcePostProcessor } from "../../dist/node/datasources/register.js";
import { createFakeDropbox, createFakeGoogleDrive } from "../resources/fakeCloudStorage.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const IMAGE_PATH = resolve(__dirname, "../resources/attachments/image.png");

describe("AttachmentManager", function () {
    [
        ["Format A", VaultFormatA],
        ["Format B", VaultFormatB]
    ].forEach(([format, Format]) => {
        describe(`using ${format}`, function () {
            beforeEach(function () {
                setDefaultFormat(Format);
            });

            afterEach(function () {
                setDefaultFormat();
            });

            [
                {
                    type: "memory",
                    property: "test-vault"
                },
                {
                    type: "file",
                    path: join(dirSync().name, "vault.bcup")
                },
                {
                    type: "dropbox",
                    token: "fake-token",
                    path: "/Apps/Buttercup/vault.bcup"
                },
                {
                    type: "googledrive",
                    token: "fake-token",
                    refreshToken: "fake-refresh-token",
                    fileID: "vault-file"
                }
            ].forEach((datasourceConfig) => {
                describe(`using datasource type: ${datasourceConfig.type}`, function () {
                    beforeEach(async function () {
                        // Cloud datasources talk to in-memory fakes of their
                        // APIs, via their clients' patchable request method
                        this.fakeDropbox = createFakeDropbox();
                        this.fakeGoogleDrive = createFakeGoogleDrive({
                            seedFiles: { "vault-file": "" }
                        });
                        this.postProcessor = registerDatasourcePostProcessor((type, datasource) => {
                            if (type === "dropbox") {
                                datasource.client.patcher.patch(
                                    "request",
                                    this.fakeDropbox.request
                                );
                            } else if (type === "googledrive") {
                                datasource.client.patcher.patch(
                                    "request",
                                    this.fakeGoogleDrive.request
                                );
                            }
                        });
                        this.vaultManager = new VaultManager({
                            cacheStorage: new MemoryStorageInterface(),
                            sourceStorage: new MemoryStorageInterface()
                        });
                        this.sourceCredentials = Credentials.fromDatasource(
                            datasourceConfig,
                            "test"
                        );
                        const credsStr = await this.sourceCredentials.toSecureString();
                        this.source = new VaultSource(
                            "Attachments test",
                            datasourceConfig.type,
                            credsStr
                        );
                        await this.vaultManager.addSource(this.source);
                        await this.source.unlock(this.sourceCredentials, {
                            initialiseRemote: true
                        });
                        this.group = this.source.vault.createGroup("test");
                        this.entry = this.group
                            .createEntry("Account")
                            .setProperty("username", "user@test.com");
                    });

                    afterEach(function () {
                        this.postProcessor.remove();
                    });

                    it("uses the right format", function () {
                        expect(this.source.vault.format.getFormat()).to.equal(Format);
                    });

                    it("supports attachments", async function () {
                        expect(this.source.supportsAttachments()).to.be.true;
                    });

                    it("can add attachments", async function () {
                        const attachmentData = await readFile(IMAGE_PATH);
                        const attachmentID = AttachmentManager.newAttachmentID();
                        const fileInfo = await stat(IMAGE_PATH);
                        const nowDate = new Date();
                        await this.source.attachmentManager.setAttachment(
                            this.entry,
                            attachmentID,
                            attachmentData,
                            basename(IMAGE_PATH),
                            "image/png",
                            nowDate
                        );
                        const attachmentDataRead =
                            await this.source.attachmentManager.getAttachment(
                                this.entry,
                                attachmentID
                            );
                        expect(attachmentData.equals(attachmentDataRead)).to.be.true;
                        const details = await this.source.attachmentManager.getAttachmentDetails(
                            this.entry,
                            attachmentID
                        );
                        expect(details).to.deep.equal({
                            id: attachmentID,
                            name: "image.png",
                            type: "image/png",
                            sizeOriginal: 439968,
                            // GCM's auth tag (16 bytes) is smaller than CBC's
                            // HMAC-SHA256 (32 bytes), so the packed blob is
                            // correspondingly smaller than under CBC. The header's
                            // salt is 24 characters (12 before 8.0.0, B-605). The
                            // header also holds the rounds: 10 in the specs (test/index.js),
                            // so 4 bytes fewer than at the default 600,000 (as in
                            // test/web/attachments.spec.js).
                            sizeEncrypted: 440149,
                            created: nowDate.toUTCString(),
                            updated: nowDate.toUTCString()
                        });
                        expect(details.sizeOriginal).to.equal(fileInfo.size);
                    });

                    describe("attachments key", function () {
                        async function generateAttachment() {
                            const attachmentData = await readFile(IMAGE_PATH);
                            const attachmentID = AttachmentManager.newAttachmentID();
                            const fileInfo = await stat(IMAGE_PATH);
                            const nowDate = new Date();
                            await this.source.attachmentManager.setAttachment(
                                this.entry,
                                attachmentID,
                                attachmentData,
                                basename(IMAGE_PATH),
                                "image/png",
                                nowDate
                            );
                        }

                        it("sets a new attachment key", async function () {
                            let key = this.source.vault.getAttribute(
                                Vault.Attribute.AttachmentsKey
                            );
                            expect(key).to.be.undefined;
                            await generateAttachment.call(this);
                            key = this.source.vault.getAttribute(Vault.Attribute.AttachmentsKey);
                            expect(key).to.have.length.above(0);
                        });

                        it("uses the same key each time", async function () {
                            await generateAttachment.call(this);
                            const key1 = this.source.vault.getAttribute(
                                Vault.Attribute.AttachmentsKey
                            );
                            await generateAttachment.call(this);
                            const key2 = this.source.vault.getAttribute(
                                Vault.Attribute.AttachmentsKey
                            );
                            expect(key1).to.equal(key2);
                        });
                    });

                    describe("with an attachment added", function () {
                        beforeEach(async function () {
                            this.attachmentData = await readFile(IMAGE_PATH);
                            this.attachmentID = AttachmentManager.newAttachmentID();
                            this.attachmentID2 = AttachmentManager.newAttachmentID();
                            this.fileInfo = await stat(IMAGE_PATH);
                            await this.source.attachmentManager.setAttachment(
                                this.entry,
                                this.attachmentID,
                                this.attachmentData,
                                basename(IMAGE_PATH),
                                "image/png"
                            );
                            await this.source.attachmentManager.setAttachment(
                                this.entry,
                                this.attachmentID2,
                                this.attachmentData,
                                "test.png",
                                "image/png"
                            );
                        });

                        it("supports removing attachments", async function () {
                            await this.source.attachmentManager.removeAttachment(
                                this.entry,
                                this.attachmentID
                            );
                            try {
                                await this.source.attachmentManager.getAttachment(
                                    this.entry,
                                    this.attachmentID
                                );
                            } catch (err) {
                                expect(err).to.match(/Attachment not available/i);
                            }
                        });

                        it("can still read attachments after a merge-mode import (B-672)", async function () {
                            // Desktop's import: merge an importer's vault, then save
                            const imported = new Vault();
                            imported
                                .createGroup("Imported")
                                .createEntry("Imported entry")
                                .setProperty("password", "pw");
                            consumeVaultFacade(this.source.vault, createVaultFacade(imported), {
                                mergeMode: true
                            });
                            await this.source.save();
                            const attachmentDataRead =
                                await this.source.attachmentManager.getAttachment(
                                    this.entry,
                                    this.attachmentID
                                );
                            expect(this.attachmentData.equals(attachmentDataRead)).to.be.true;
                        });

                        it("supports listing attachments", async function () {
                            const attachments = await this.source.attachmentManager.listAttachments(
                                this.entry
                            );
                            const files = attachments.map((item) => item.name);
                            expect(files).to.have.a.lengthOf(2);
                            expect(files).to.contain("image.png");
                            expect(files).to.contain("test.png");
                        });

                        describe("storage IDs (B-685)", function () {
                            beforeEach(function () {
                                const datasource = this.source._datasource;
                                this.storageSpies = [
                                    "getAttachment",
                                    "putAttachment",
                                    "removeAttachment"
                                ].map((method) => sinon.spy(datasource, method));
                                this.expectInvalidID = async (call) => {
                                    let error = null;
                                    try {
                                        await call();
                                    } catch (err) {
                                        error = err;
                                    }
                                    expect(error).to.be.an("error");
                                    expect(getErrorCode(error)).to.equal(
                                        ErrorCode.InvalidStorageID
                                    );
                                };
                            });

                            afterEach(function () {
                                this.storageSpies.forEach((spy) => spy.restore());
                            });

                            it("refuses a vault ID from vault content that is not a UUID", async function () {
                                // As a shared vault could carry: run-1 C-3 wrote outside the vault folder
                                this.source.vault.format.source.id = "../../../escaped-B";
                                const manager = this.source.attachmentManager;
                                await this.expectInvalidID(() =>
                                    manager.setAttachment(
                                        this.entry,
                                        AttachmentManager.newAttachmentID(),
                                        Buffer.from("x"),
                                        "x.txt",
                                        "text/plain"
                                    )
                                );
                                await this.expectInvalidID(() =>
                                    manager.getAttachment(this.entry, this.attachmentID)
                                );
                                await this.expectInvalidID(() =>
                                    manager.removeAttachment(this.entry, this.attachmentID)
                                );
                                this.storageSpies.forEach(
                                    (spy) => expect(spy.notCalled).to.be.true
                                );
                            });

                            it("refuses an attachment ID that is not a UUID", async function () {
                                const manager = this.source.attachmentManager;
                                await this.expectInvalidID(() =>
                                    manager.setAttachment(
                                        this.entry,
                                        "../other-vault/x",
                                        Buffer.from("x"),
                                        "x.txt",
                                        "text/plain"
                                    )
                                );
                                await this.expectInvalidID(() =>
                                    manager.removeAttachment(this.entry, "../other-vault/x")
                                );
                                this.storageSpies.forEach(
                                    (spy) => expect(spy.notCalled).to.be.true
                                );
                            });

                            it("deletes only an attachment the entry holds", async function () {
                                const other = this.group.createEntry("Other");
                                let error = null;
                                try {
                                    await this.source.attachmentManager.removeAttachment(
                                        other,
                                        this.attachmentID
                                    );
                                } catch (err) {
                                    error = err;
                                }
                                expect(error).to.match(/Attachment not available/i);
                                this.storageSpies.forEach(
                                    (spy) => expect(spy.notCalled).to.be.true
                                );
                                const data = await this.source.attachmentManager.getAttachment(
                                    this.entry,
                                    this.attachmentID
                                );
                                expect(this.attachmentData.equals(data)).to.be.true;
                            });
                        });

                        it("fails to add an attachment if there's not enough free space", async function () {
                            const getAvailableStorage =
                                (this.source._datasource.getAvailableStorage = sinon
                                    .stub()
                                    .callsFake(() => Promise.resolve(1000)));
                            sinon.spy(this.source._datasource, "putAttachment");
                            const newID = AttachmentManager.newAttachmentID();
                            try {
                                await this.source.attachmentManager.setAttachment(
                                    this.entry,
                                    newID,
                                    this.attachmentData,
                                    "third.png",
                                    "image/png",
                                    this.fileInfo.size
                                );
                            } catch (err) {
                                expect(err).to.match(/Not enough space/i);
                                expect(err).to.match(/needed = 440149 B/i);
                                expect(err).to.match(/available = 1000 B/i);
                            }
                            expect(getAvailableStorage.callCount).to.equal(1);
                            expect(this.source._datasource.putAttachment.notCalled).to.be.true;
                        });

                        it("fails to update an attachment if there's not enough free space", async function () {
                            const getAvailableStorage =
                                (this.source._datasource.getAvailableStorage = sinon
                                    .stub()
                                    .callsFake(() => Promise.resolve(1000)));
                            sinon.spy(this.source._datasource, "putAttachment");
                            const newData = Buffer.concat([
                                this.attachmentData,
                                Buffer.alloc(2500)
                            ]);
                            try {
                                await this.source.attachmentManager.setAttachment(
                                    this.entry,
                                    this.attachmentID,
                                    newData,
                                    basename(IMAGE_PATH),
                                    "image/png"
                                );
                            } catch (err) {
                                expect(err).to.match(/Not enough space/i);
                                expect(err).to.match(/needed = 2\d{3} B/i);
                                expect(err).to.match(/available = 1000 B/i);
                            }
                            expect(getAvailableStorage.callCount).to.equal(1);
                            expect(this.source._datasource.putAttachment.notCalled).to.be.true;
                        });
                    });
                });
            });
        });
    });
});
