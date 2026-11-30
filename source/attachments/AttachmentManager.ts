import { Credentials } from "../credentials/Credentials.js";
import { Entry } from "../core/Entry.js";
import { Vault } from "../core/Vault.js";
import { VaultSource } from "../core/VaultSource.js";
import { getSharedAppEnv } from "../env/appEnv.js";
import { generateUUID } from "../tools/uuid.js";
import {
    getAttachmentsKeys,
    getWriteKey,
    getWriteKeyAttributes
} from "../tools/attachmentsKeys.js";
import { ErrorCode } from "../tools/error.js";
import {
    assertAttachmentStorageIDs,
    decryptAttachment,
    encryptAttachment,
    getBufferSize
} from "../tools/attachments.js";
import { Layerr } from "layerr";
import { AttachmentDetails, PropertyKeyValueObject } from "../types.js";

const ATTACHMENTS_KEY_LENGTH = 48;

export class AttachmentManager {
    /**
     * Get a new attachment ID
     * @static
     */
    static newAttachmentID(): string {
        return generateUUID();
    }

    _source: VaultSource;

    // Set while a key is being made or kept, and saved, so that attachments
    // added at the same time wait for it
    _keySave: Promise<void> | null = null;

    // Whether saving those key changes has not succeeded yet
    _keyUnsaved = false;

    /**
     * Constructor for new attachment managers
     * @param vaultSource The vault source to attach to. This is
     *  normally set by the VaultSource automatically when unlocking a source.
     */
    constructor(vaultSource: VaultSource) {
        this._source = vaultSource;
    }

    /**
     * Get an attachment's data
     * @param entry Entry instance the attachment can be found on
     * @param attachmentID The attachment ID
     * @throws {Error} Throws if the attachment isn't found
     */
    async getAttachment(entry: Entry, attachmentID: string): Promise<Buffer | ArrayBuffer> {
        this._checkAttachmentSupport();
        this._checkStorageIDs(attachmentID);
        const details = await this.getAttachmentDetails(entry, attachmentID);
        if (!details) {
            throw new Error(`Attachment not available: ${attachmentID}`);
        }
        const keys = this._getKeys();
        if (keys.length === 0) {
            throw new Layerr(
                { info: { code: ErrorCode.DecryptionFailed } },
                "Failed decrypting attachment: The vault has no attachments key"
            );
        }
        const data = await this._source._datasource!.getAttachment(
            this._source.vault.id,
            attachmentID
        );
        // Almost always the main key. Another one if two devices each made a key
        let firstError: unknown = null;
        for (const key of keys) {
            try {
                return await decryptAttachment(data, Credentials.fromPassword(key));
            } catch (err) {
                firstError = firstError ?? err;
            }
        }
        throw firstError;
    }

    /**
     * Get an attachment's details
     * @param entry Entry instance the attachment can be found on
     * @param attachmentID The attachment ID
     * @returns The details or null if the attachment isn't found
     */
    async getAttachmentDetails(
        entry: Entry,
        attachmentID: string
    ): Promise<AttachmentDetails | null> {
        this._checkAttachmentSupport();
        const attributeKey = `${Entry.Attributes.AttachmentPrefix}${attachmentID}`;
        const payloadRaw = entry.getAttribute(attributeKey) as string;
        return payloadRaw ? JSON.parse(payloadRaw) : null;
    }

    /**
     * List all attachments
     * @param entry Entry instance the attachment can be found on
     */
    async listAttachments(entry: Entry): Promise<Array<AttachmentDetails>> {
        this._checkAttachmentSupport();
        const attributes = entry.getAttribute();
        const attachmentKeys = Object.keys(attributes).filter(
            (key) => key.indexOf(Entry.Attributes.AttachmentPrefix) === 0
        );
        return attachmentKeys.map((key) => JSON.parse(attributes[key]));
    }

    /**
     * Remove an attachment, deleting the file and removing it from
     *  the entry
     * @param entry Entry instance the attachment can be found on
     * @param attachmentID The attachment ID
     */
    async removeAttachment(entry: Entry, attachmentID: string) {
        this._checkAttachmentSupport();
        this._checkStorageIDs(attachmentID);
        const attributeKey = `${Entry.Attributes.AttachmentPrefix}${attachmentID}`;
        // Only an attachment of this entry is deleted from storage: an ID
        // from elsewhere would delete a file another entry still uses
        if (!(await this.getAttachmentDetails(entry, attachmentID))) {
            throw new Error(`Attachment not available: ${attachmentID}`);
        }
        // Remove data
        await this._source._datasource!.removeAttachment(this._source.vault.id, attachmentID);
        // Remove in entry
        entry.deleteAttribute(attributeKey);
    }

    /**
     * Write an attachment to an entry.
     * Creates a new attachment or updates an existing one, by attachment ID
     * @param entry Entry instance the attachment can be found on
     * @param attachmentID The attachment ID
     * @param attachmentData The attachment's data
     * @param name The file name
     * @param type The MIME type
     * @param timestamp Optional timestamp override for the creation of the
     *  attachment
     */
    async setAttachment(
        entry: Entry,
        attachmentID: string,
        attachmentData: Buffer | ArrayBuffer,
        name: string,
        type: string,
        timestamp = new Date()
    ) {
        this._checkAttachmentSupport();
        this._checkStorageIDs(attachmentID);
        if (!name || !type) {
            throw new Error(`Attachment properties required: name/type => ${name}/${type}`);
        }
        const attributeKey = `${Entry.Attributes.AttachmentPrefix}${attachmentID}`;
        // Check if it already exists
        const existingDetails = await this.getAttachmentDetails(entry, attachmentID);
        // Get credentials
        const credentials = await this._getWriteCredentials();
        // Encrypt it
        const encryptedAttachmentData = await encryptAttachment(attachmentData, credentials);
        const encryptedSize = getBufferSize(encryptedAttachmentData);
        const originalSize = getBufferSize(attachmentData);
        // Calculate if it can fit in storage
        const sizeIncrease = existingDetails
            ? Math.max(0, encryptedSize - existingDetails.sizeEncrypted)
            : encryptedSize;
        const spaceAvailable = await this._source._datasource!.getAvailableStorage();
        if (spaceAvailable !== null && sizeIncrease > spaceAvailable) {
            throw new Error(
                `Not enough space to update attachment: needed = ${sizeIncrease} B, available = ${spaceAvailable} B`
            );
        }
        // Create payload
        const now = timestamp.toUTCString();
        const payload = {
            id: attachmentID,
            name,
            type,
            sizeOriginal: originalSize,
            sizeEncrypted: encryptedSize,
            created: now,
            updated: now
        };
        // Write attachment
        await this._source._datasource!.putAttachment(
            this._source.vault.id,
            attachmentID,
            encryptedAttachmentData,
            payload
        );
        // Set in entry
        entry.setAttribute(attributeKey, JSON.stringify(payload));
    }

    _checkAttachmentSupport() {
        if (!this._source.supportsAttachments()) {
            throw new Error(`Attachments not supported on source: ${this._source.id}`);
        }
    }

    /**
     * Refuse a vault or attachment ID that is not a UUID, before it reaches
     * a datasource's storage path (B-685)
     */
    _checkStorageIDs(attachmentID: string) {
        assertAttachmentStorageIDs(this._source.vault.id, attachmentID);
    }

    _getKeys(): Array<string> {
        const { vault } = this._source;
        return getAttachmentsKeys(vault.getAttribute() as PropertyKeyValueObject, vault.id);
    }

    _getWriteKey(): string | null {
        const { vault } = this._source;
        return getWriteKey(vault.getAttribute() as PropertyKeyValueObject, vault.id);
    }

    _getWriteKeyAttributes(newKey: string | null): PropertyKeyValueObject {
        const { vault } = this._source;
        return getWriteKeyAttributes(
            vault.getAttribute() as PropertyKeyValueObject,
            vault.id,
            newKey
        );
    }

    _isWriteKeyReady(): boolean {
        return (
            this._getWriteKey() !== null &&
            Object.keys(this._getWriteKeyAttributes(null)).length === 0
        );
    }

    /**
     * Get the credentials for encrypting an attachment, making the vault's key
     * on first use, and keeping the key of an older version. Changes made here
     * are saved before the key is used, and the key is read again after that:
     * the save merges the remote's changes, and the remote's key wins if it is
     * safe (B-755).
     *
     * Only changes made here are tracked. After `update()`,
     * `mergeFromCredentials()` or restoring a live snapshot, the open vault can
     * have a key or kept copy that the remote doesn't have, and the key may then
     * be used before that is saved.
     */
    async _getWriteCredentials(): Promise<Credentials> {
        if (!this._keySave && (this._keyUnsaved || !this._isWriteKeyReady())) {
            this._keySave = this._createAndSaveKey().finally(() => {
                this._keySave = null;
            });
        }
        if (this._keySave) {
            await this._keySave;
        }
        const key = this._getWriteKey();
        if (!key) {
            throw new Error("Failed preparing attachments key: The vault has no key after saving");
        }
        return Credentials.fromPassword(key);
    }

    async _createAndSaveKey(): Promise<void> {
        let newKey: string | null = null;
        if (!this._getWriteKey()) {
            const generateRandomString = getSharedAppEnv().getProperty("crypto/v1/randomString");
            newKey = await generateRandomString(ATTACHMENTS_KEY_LENGTH);
        }
        // The new key isn't used if an update has brought one in the meantime
        const changes = this._getWriteKeyAttributes(newKey);
        if (Object.keys(changes).length > 0) {
            const { vault } = this._source;
            Object.keys(changes).forEach((name) => {
                vault.setAttribute(name, changes[name]);
            });
            this._keyUnsaved = true;
        }
        if (this._keyUnsaved) {
            await this._source.save();
            this._keyUnsaved = false;
        }
    }
}
