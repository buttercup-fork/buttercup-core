import { EventEmitter } from "eventemitter3";
import { ChannelQueue } from "@buttercup/channel-queue";
import { Layerr } from "layerr";
import { Vault } from "./Vault.js";
import { Credentials } from "../credentials/Credentials.js";
import { getCredentials, setCredentials } from "../credentials/memory/credentials.js";
import { getMasterPassword, setMasterPassword } from "../credentials/memory/password.js";
import { getUniqueID } from "../tools/encoding.js";
import { ErrorCode, getErrorCode } from "../tools/error.js";
import {
    getSourceOfflineArchive,
    sourceHasOfflineCopy,
    storeSourceOfflineCopy
} from "../tools/vaultManagement.js";
import { credentialsToDatasource, prepareDatasourceCredentials } from "../datasources/register.js";
import { generateVaultInsights } from "../insight/vault.js";
import { AttachmentManager } from "../attachments/AttachmentManager.js";
import { TextDatasource } from "../datasources/TextDatasource.js";
import { VaultManager } from "./VaultManager.js";
import { convertFormatAVault } from "../io/formatB/conversion.js";
import { VaultFormatB } from "../index.common.js";
import { historyArrayToString } from "../io/common.js";
import { getFormatForID } from "../io/formatRouter.js";
import {
    DefaultGroupTitles,
    History,
    VaultFormatID,
    VaultID,
    VaultLiveSnapshot,
    VaultSourceID,
    VaultSourceStatus
} from "../types.js";

interface StateChangeEnqueuedFunction {
    /**
     * @param assertCurrent Throws if the source was force-locked since the
     *  change was queued: call it after each wait, before touching the source
     */
    (assertCurrent: () => void): void | Promise<any>;
}

/**
 * Credentials for a master password change whose result isn't known. The vault
 * may have been written with this password, or a write that was sent may still
 * arrive (B-856).
 */
interface PendingCredentials {
    /** Only set if the change was made since the source was unlocked */
    credentials: Credentials | null;
    /** The source's credentials, encrypted with the new password */
    secureString: string;
    /**
     * The vault that was changed. Another vault can open with the same
     * password, and then says nothing about this one's
     */
    vaultID: VaultID;
}

/**
 * What the remote holds
 */
interface RemoteVault {
    /** The history as it was saved, to compare exactly */
    content: string;
    Format: any;
    history: History;
    vaultID: VaultID;
}

interface StateChangeAbort {
    promise: Promise<never>;
    reject: (err: Error) => void;
}

function createStateChangeAbort(): StateChangeAbort {
    let reject: (err: Error) => void = () => {};
    const promise = new Promise<never>((_, rej) => {
        reject = rej;
    });
    // Rejected only for callers that are waiting; nobody else needs to see it
    promise.catch(() => {});
    return { promise, reject };
}

export interface VaultSourceConfig {
    colour?: string;
    id?: VaultSourceID;
    order?: number;
    meta?: VaultSourceMetadata;
}

export interface VaultSourceLockOptions {
    /**
     * Lock without waiting for a save, update or other change that is still
     * running or queued, eg. when a stalled remote never answers. Those
     * changes are dropped: their promises reject with `ErrorCode.SourceLocked`,
     * and unsaved edits are lost. A request already sent can't be taken back
     * and may still complete in the background
     */
    force?: boolean;
}

export interface VaultSourceSaveOptions {
    storeOfflineCopy?: boolean;
}

export interface VaultSourceUnlockOptions {
    /**
     * Allow this source's plain `http` WebDAV endpoint (refused by default
     * with `ErrorCode.InsecureEndpoint`, since it sends the account password
     * unencrypted). Sets `allowInsecure` in the source's credentials, so it
     * is kept when the source is stored again (eg. `VaultManager#dehydrateSource`).
     * Apps should set it only after the user has agreed (B-684)
     */
    allowInsecureEndpoint?: boolean;
    /**
     * Titles for the default groups when creating a new vault with
     * `initialiseRemote`, eg. translated for the user's language
     */
    defaultGroupTitles?: DefaultGroupTitles;
    initialiseRemote?: boolean;
    loadOfflineCopy?: boolean;
    storeOfflineCopy?: boolean;
}

export interface VaultSourceMetadata {
    [property: string]: any;
}

const COLOUR_TEST = /^#([a-f0-9]{3}|[a-f0-9]{6})$/i;
const DEFAULT_COLOUR = "#000000";
const DEFAULT_ORDER = 1000;

function processDehydratedCredentials(
    credentialsString: string,
    masterPassword: string
): Promise<Credentials> {
    if (/^v1\n/.test(credentialsString)) {
        const [, sourceCredStr] = credentialsString.split("\n");
        return Credentials.fromSecureString(sourceCredStr, masterPassword);
    }
    return Credentials.fromSecureString(credentialsString, masterPassword);
}

async function credentialsOpenWith(
    credentialsString: string,
    masterPassword: string
): Promise<boolean> {
    try {
        await processDehydratedCredentials(credentialsString, masterPassword);
        return true;
    } catch (err) {
        return false;
    }
}

/**
 * Mark a WebDAV source's credentials as allowing a plain `http` endpoint
 * (B-684). Other datasource types are left alone.
 * @param credentials The source's unlocked credentials
 */
function allowInsecureWebDAV(credentials: Credentials) {
    const payload = getCredentials(credentials.id);
    const datasource = payload?.data?.datasource;
    if (!payload || !datasource || datasource.type !== "webdav") return;
    setCredentials(credentials.id, {
        ...payload,
        data: {
            ...payload.data,
            datasource: { ...datasource, allowInsecure: true }
        }
    });
}

/**
 * Vault source class for managing a single vault
 * within a vault manager
 * @augments EventEmitter
 * @memberof module:Buttercup
 */
export class VaultSource extends EventEmitter {
    static STATUS_LOCKED = VaultSourceStatus.Locked;
    static STATUS_PENDING = VaultSourceStatus.Pending;
    static STATUS_UNLOCKED = VaultSourceStatus.Unlocked;

    /**
     * Rehydrate the vault source from a dehydrated state
     * @param dehydratedString The dehydrated form of the vault source
     * @returns A rehydrated instance
     * @memberof VaultSource
     * @static
     */
    static rehydrate(dehydratedString: string): VaultSource {
        const target = JSON.parse(dehydratedString);
        let credentials = target.credentials;
        if (target.v !== 2) {
            const { sourceCredentials, archiveCredentials } = target;
            if (!sourceCredentials || !archiveCredentials) {
                throw new Error("Invalid legacy vault state: missing credentials");
            }
            credentials = `v1\n${sourceCredentials}\n${archiveCredentials}`;
        }
        const {
            id,
            name,
            type,
            colour = DEFAULT_COLOUR,
            order = DEFAULT_ORDER,
            meta = {},
            pendingCredentials
        } = target;
        const source = new VaultSource(name, type, credentials, {
            id,
            colour,
            order,
            meta
        });
        if (Array.isArray(pendingCredentials)) {
            source._pendingCredentials = pendingCredentials
                .filter(
                    (item) =>
                        typeof item?.credentials === "string" && typeof item.vaultID === "string"
                )
                .map((item) => ({
                    credentials: null,
                    secureString: item.credentials,
                    vaultID: item.vaultID
                }));
        }
        return source;
    }

    _attachmentManager: AttachmentManager | null = null;
    _colour: string;
    _credentials: string | Credentials;
    _datasource: TextDatasource | null = null;
    _id: VaultSourceID;
    _meta: VaultSourceMetadata;
    // A master password change's write may have replaced edits that were saved
    // after it, so some may only be in memory. Set until the merged vault is
    // written: the format's `dirty` isn't enough, as merging resets it (B-856)
    _mustWriteMerge: boolean = false;
    _name: string;
    _order: number;
    // Master password changes whose result isn't known, oldest first (B-856).
    // Always changed together with `_credentials`, with no wait between them
    _pendingCredentials: Array<PendingCredentials> = [];
    _queue: ChannelQueue;
    // The file's history from the last diff that found no difference (B-861)
    _remoteHistory: { vault: Vault; history: History } | null = null;
    _shares: Array<any> = [];
    // Bumped by a forced lock, which drops every state change queued before it
    _stateGeneration: number = 0;
    _stateAbort: StateChangeAbort = createStateChangeAbort();
    _status: VaultSourceStatus;
    _type: string;
    _vault: Vault | null = null;
    _vaultManager: VaultManager | null = null;

    constructor(
        name: string,
        type: string,
        credentialsString: string,
        config: VaultSourceConfig = {}
    ) {
        super();
        const {
            colour = DEFAULT_COLOUR,
            id = getUniqueID(),
            order = DEFAULT_ORDER,
            meta = {}
        } = config;
        // Queue for managing state transitions
        this._queue = new ChannelQueue();
        // Credentials state and status go hand-in-hand:
        //  - Locked = credentials string
        //  - Unlocked = credentials instance
        this._credentials = credentialsString;
        this._status = VaultSource.STATUS_LOCKED;
        // Set other configuration items to properties
        this._id = id;
        this._name = name;
        this._type = type;
        this._colour = colour;
        this._order = order;
        this._meta = meta;
    }

    /**
     * The attachment manager
     * @memberof VaultSource
     * @readonly
     */
    get attachmentManager(): AttachmentManager {
        return this._attachmentManager!;
    }

    /**
     * Source colour
     * @memberof VaultSource
     */
    get colour(): string {
        return this._colour;
    }

    /**
     * Source ID
     * @memberof VaultSource
     * @readonly
     */
    get id(): VaultSourceID {
        return this._id;
    }

    /**
     * Meta data
     * @memberof VaultSource
     * @readonly
     */
    get meta(): VaultSourceMetadata {
        return { ...this._meta };
    }

    /**
     * Source name
     * @memberof VaultSource
     * @readonly
     */
    get name() {
        return this._name;
    }

    /**
     * The vault order on a vault management instance
     * @memberof VaultSource
     * @readonly
     */
    get order(): number {
        return this._order;
    }

    /**
     * Source status
     * @memberof VaultSource
     * @readonly
     */
    get status(): VaultSourceStatus {
        return this._status;
    }

    /**
     * The datasource type
     * @memberof VaultSource
     * @readonly
     */
    get type(): string {
        return this._type;
    }

    /**
     * Vault reference
     * @memberof VaultSource
     * @readonly
     */
    get vault(): Vault {
        return this._vault!;
    }

    set colour(newColour: string) {
        if (COLOUR_TEST.test(newColour) !== true) {
            throw new Layerr(`Failed setting colour: Invalid format (expected hex): ${newColour}`);
        }
        this._colour = newColour;
        this.emit("updated");
    }

    set order(newOrder: number) {
        if (isNaN(newOrder) || typeof newOrder !== "number" || newOrder < 0) {
            throw new Layerr(
                `Failed setting order: Order must be greater than or equal to 0: ${newOrder}`
            );
        }
        this._order = newOrder;
        this.emit("updated");
    }

    /**
     * Change the master vault password. If this fails, the vault may still
     * have been written with the new password (eg. if only the reply was
     * lost), or may be later. So the source keeps its credentials for both
     * passwords until that's known, and `unlock` takes the one that opens the
     * vault.
     * @param oldPassword The original/current password
     * @param newPassword The new password to change to
     * @param meta Optional metadata
     * @memberof VaultSource
     */
    async changeMasterPassword(
        oldPassword: string,
        newPassword: string,
        meta: { [key: string]: any } = {}
    ) {
        if (oldPassword === newPassword) {
            throw new Error("New password cannot be the same as the previous one");
        } else if (!newPassword) {
            throw new Error("New password must be specified");
        }
        const datasourceSupportsChange = this._datasource!.supportsPasswordChange();
        const newMasterCreds = new Credentials(meta, newPassword);
        let wasLocked = false;
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            wasLocked = true;
            // Locked, so unlock
            await this.unlock(Credentials.fromPassword(oldPassword));
        } else {
            // Unlocked, so check password..
            const masterPassword = getMasterPassword((<Credentials>this._credentials).id)!;
            if (masterPassword !== oldPassword) {
                throw new Error("Old password does not match current unlocked instance value");
            }
            // ..and then update
            await this.update();
        }
        // Check datasource is ready
        if (datasourceSupportsChange) {
            const isReady = await this._datasource!.changePassword(
                prepareDatasourceCredentials(newMasterCreds, this._datasource!.type),
                /* preflight: */ true
            );
            if (!isReady) {
                throw new Error("Datasource not capable of changing password at this time");
            }
        }
        // Change password
        await this._changeVaultPassword(oldPassword, newPassword);
        // Re-lock if it was locked earlier
        if (wasLocked) {
            await this.lock();
        }
        // Change remote if supported
        if (datasourceSupportsChange) {
            await this._datasource!.changePassword(
                prepareDatasourceCredentials(newMasterCreds, this._datasource!.type),
                /* preflight: */ false
            );
        }
        this.emit("passwordChanged");
        this.emit("updated");
    }

    /**
     * Check if the vault source can be updated
     * @memberof VaultSource
     */
    canBeUpdated(): boolean {
        return this.status === VaultSource.STATUS_UNLOCKED && this._vault!.format.dirty === false;
    }

    /**
     * Check if the source has an offline copy
     * @returns A promise which resolves with whether an offline
     *  copy is available or not
     * @memberof VaultSource
     */
    checkOfflineCopy() {
        return sourceHasOfflineCopy(this._vaultManager!._cacheStorage, this.id);
    }

    /**
     * Convert vault to a new format
     * @param targetFormat The target format to convert to
     * @memberof VaultSource
     */
    async convert(targetFormat: VaultFormatID): Promise<void> {
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            throw new Layerr(
                `Failed converting source: Source not unlocked (${this.status}): ${this.id}`
            );
        }
        if (this.vault.format.getFormat().getFormatID() !== VaultFormatID.A) {
            throw new Layerr(`Failed converting source: Source not in expected format: ${this.id}`);
        }
        if (targetFormat !== VaultFormatID.B) {
            throw new Layerr(`Failed converting source: Target format not valid: ${this.id}`);
        }
        const formatBSource = convertFormatAVault(this.vault.format.source);
        const format = new VaultFormatB(formatBSource);
        this._vault = new Vault(format);
        if (this._mustWriteMerge) {
            this._vault.format.dirty = true;
        }
    }

    /**
     * Dehydrate the source to a JSON string, ready for storage
     * @memberof VaultSource
     */
    dehydrate(): Promise<string> {
        return this._enqueueStateChange(async () => {
            if (this.status === VaultSource.STATUS_PENDING) {
                throw new Layerr(`Failed dehydrating source: Source in pending state: ${this.id}`);
            }
            return this._createRecord();
        }).catch((err) => {
            // Queued behind a change that a forced lock dropped: it only
            // reads the source, so it can run again in the new queue
            if (getErrorCode(err) === ErrorCode.SourceLocked) return this.dehydrate();
            throw err;
        });
    }

    /**
     * Get a live snapshot of the current unlocked state
     * @returns A snapshot object
     * @deprecated Will be removed in next major - insecure
     */
    getLiveSnapshot(): VaultLiveSnapshot {
        if (this.status !== VaultSourceStatus.Unlocked) {
            throw new Layerr("Not possible to fetch live snapshot: Vault is not unlocked");
        }
        const credentialsID = (this._credentials as Credentials).id;
        const credentials = getCredentials(credentialsID);
        if (!credentials) {
            throw new Layerr("Failed fetching live snapshot: Invalid credentials data");
        }
        const masterPassword = getMasterPassword(credentialsID)!;
        return {
            credentials,
            formatID: this.vault._format.getFormat().getFormatID(),
            formatSource: this.vault._format.source,
            masterPassword,
            sourceID: this.id,
            version: "1a"
        };
    }

    /**
     * Get offline content, if it exists
     * @returns A promise a resolves with the content, or null
     *  if it doesn't exist
     * @memberof VaultSource
     */
    async getOfflineContent(): Promise<string | null> {
        const hasContent = await this.checkOfflineCopy();
        if (hasContent) {
            return getSourceOfflineArchive(this._vaultManager!._cacheStorage, this.id);
        }
        return null;
    }

    /**
     * Detect whether the local archives (in memory) differ from their remote copies
     * Fetches the remote copies from their datasources and detects differences between
     * them and their local counterparts. Does not change/update the local items.
     * @returns A promise that resolves with a boolean - true if
     *      there are differences, false if there is not
     * @memberof VaultSource
     */
    localDiffersFromRemote(): Promise<boolean> {
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            return Promise.reject(
                new Layerr(
                    `Failed diffing source: Source not unlocked (${this.status}): ${this.id}`
                )
            );
        }
        // Kept for after the request: the source may be locked by then
        const datasource = this._datasource!;
        const vault = this.vault;
        const credentials = prepareDatasourceCredentials(
            this._credentials as Credentials,
            datasource.type
        );
        if (typeof (<any>datasource).localDiffersFromRemote === "function") {
            return (<any>datasource).localDiffersFromRemote(credentials, vault.format.history);
        }
        if (datasource.type !== "text") {
            // Only clear if not a TextDatasource
            datasource.setContent("");
        }
        return datasource.load(credentials).then(({ Format, history }) => {
            if (Format !== vault.format.getFormat()) {
                throw new Error("Loaded format does not match that of current vault");
            }
            const differ = Format.historiesDiffer(vault.format.history, history);
            // save() may write the file's own history back when nothing differs (B-861)
            this._remoteHistory = differ ? null : { vault, history };
            return differ;
        });
    }

    /**
     * Lock the source. Waits for saves and other changes that are running
     * or queued first, unless `force` is set
     * @param options Lock options
     * @memberof VaultSource
     */
    async lock(options: VaultSourceLockOptions = {}) {
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            throw new Layerr(
                `Failed locking source: Source in invalid state (${this.status}): ${this.id}`
            );
        }
        if (options.force) {
            this._dropStateChanges();
        }
        await this._enqueueStateChange(async () => {
            // Another lock queued before this one already locked it: locking
            // again would fail half-way and leave the source "unlocked" with
            // no vault, so it could never be unlocked again (buttercup-desktop#1317)
            if (this.status === VaultSource.STATUS_LOCKED) return;
            this._status = VaultSource.STATUS_PENDING;
            const currentCredentials = this._credentials;
            const currentPending = this._pendingCredentials;
            const currentVault = this._vault;
            const currentDatasource = this._datasource;
            const currentAttachmentMgr = this._attachmentManager;
            try {
                const credentialsStr = await (<Credentials>this._credentials).toSecureString();
                this._credentials = credentialsStr;
                this._pendingCredentials = this._pendingCredentials.map((item) => ({
                    ...item,
                    credentials: null
                }));
                this._datasource = null;
                this._vault = null;
                this._attachmentManager = null;
                this._status = VaultSource.STATUS_LOCKED;
                this.emit("locked");
                this._mustWriteMerge = false;
            } catch (err) {
                this._credentials = currentCredentials;
                this._pendingCredentials = currentPending;
                this._datasource = currentDatasource;
                this._vault = currentVault;
                this._status = VaultSource.STATUS_UNLOCKED;
                this._attachmentManager = currentAttachmentMgr;
                throw new Layerr(err as Error, "Failed locking source");
            }
        });
    }

    /**
     * Merge remote contents
     * Detects differences between a local and a remote item, and merges the
     * two copies together. Throws with `ErrorCode.VaultMismatch` if the
     * remote holds a different vault (another vault ID).
     * @returns A promise that resolves with the newly merged archive -
     *      This archive is automatically saved over the original local copy.
     * @memberof VaultSource
     */
    async mergeFromRemote(): Promise<Vault> {
        // Kept for after the request: the source may be locked by then
        const datasource = this._datasource!;
        const vault = this._vault!;
        if (datasource.type !== "text") {
            // Only clear if not a TextDatasource
            datasource.setContent("");
        }
        const { Format, history } = await datasource.load(
            prepareDatasourceCredentials(this._credentials as Credentials, datasource.type)
        );
        if (Format !== vault.format.getFormat()) {
            throw new Error("Format loaded during merge did not match current");
        }
        // The remote may hold another vault that opens with the same password:
        // merging would turn the two into one and write it back (B-683)
        const remote = Vault.createFromHistory(history, Format);
        if (remote.id !== vault.id) {
            throw new Layerr(
                { info: { code: ErrorCode.VaultMismatch } },
                `Failed merging remote: Remote holds another vault (${remote.id}): ${this.id}`
            );
        }
        const newVault = Format.vaultFromMergedHistories(history, vault.format.history);
        vault._updateFormat(newVault.format);
        if (this._mustWriteMerge) {
            vault.format.dirty = true;
        }
        return vault;
    }

    /**
     * Merge another copy of this vault into it - typically a conflict copy
     * left by a sync service (see `findConflictCopies`). The copy is loaded
     * from the given credentials and merged in the same way as remote
     * changes are on save. The merge is not saved: call `save()` afterwards,
     * and only then remove the conflict copy.
     * Throws with `ErrorCode.VaultMismatch` if the copy is a different vault,
     * `ErrorCode.VaultFormatMismatch` if it's in a different vault format
     * and `ErrorCode.DecryptionFailed` if its password is wrong.
     * @param credentials Datasource credentials for the copy, including its
     *  master password (eg. `Credentials.fromDatasource({ type: "file", path }, password)`)
     * @returns A promise that resolves with the merged vault
     * @memberof VaultSource
     */
    async mergeFromCredentials(credentials: Credentials): Promise<Vault> {
        if (!Credentials.isCredentials(credentials)) {
            throw new Layerr(`Failed merging into source: Invalid credentials: ${this.id}`);
        }
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            throw new Layerr(
                `Failed merging into source: Source not unlocked (${this.status}): ${this.id}`
            );
        }
        await this._enqueueStateChange(async (assertCurrent) => {
            const masterPassword = getMasterPassword(credentials.id)!;
            const datasource = credentialsToDatasource(
                Credentials.fromCredentials(credentials, masterPassword)
            );
            const { Format, history } = await datasource.load(
                prepareDatasourceCredentials(credentials, datasource.type)
            );
            assertCurrent();
            const currentFormat = this._vault!.format.getFormat();
            if (Format !== currentFormat) {
                // Converting would give every value in the copy a new
                // timestamp, letting its stale values win the merge
                throw new Layerr(
                    { info: { code: ErrorCode.VaultFormatMismatch } },
                    `Failed merging into source: Vault formats differ (${Format.getFormatID()} into ${currentFormat.getFormatID()}): ${this.id}`
                );
            }
            const incoming = Vault.createFromHistory(history, Format);
            if (incoming.id !== this._vault!.id) {
                throw new Layerr(
                    { info: { code: ErrorCode.VaultMismatch } },
                    `Failed merging into source: Not a copy of this vault (${incoming.id}): ${this.id}`
                );
            }
            const newVault = Format.vaultFromMergedHistories(this._vault!.format.history, history);
            this._vault!._updateFormat(newVault.format);
            this._vault!.format.dirty = true;
            await this._updateInsights();
        }, /* stack */ "merging");
        this.emit("updated");
        return this._vault!;
    }

    /**
     * Rename the vault source
     * @param name The new name
     * @memberof VaultSource
     */
    rename(name: string): void {
        this._name = name;
        this.emit("updated");
    }

    /**
     * Restore unlocked state from a live snapshot
     * @param snapshot The snapshot taken previously
     * @deprecated Will be removed in next major - insecure
     */
    async restoreFromLiveSnapshot(snapshot: VaultLiveSnapshot): Promise<void> {
        if (this.status !== VaultSourceStatus.Locked) {
            throw new Layerr("Cannot restore live snapshot: Vault is not locked");
        }
        if (snapshot.version !== "1a") {
            throw new Layerr(
                `Failed restoring live snapshot: Snapshot version unsupported or unrecognised: ${snapshot.version}`
            );
        }
        // Setup credentials and datasource
        const credentials = (this._credentials = new Credentials(
            snapshot.credentials.data,
            snapshot.masterPassword
        ));
        setCredentials(credentials.id, snapshot.credentials);
        // Initialise datasource
        const datasource = (this._datasource = credentialsToDatasource(
            Credentials.fromCredentials(credentials, snapshot.masterPassword)
        ));
        datasource.sourceID = this.id;
        // Setup vault
        const Format = getFormatForID(snapshot.formatID);
        this._vault = new Vault(new Format(snapshot.formatSource));
        // Set statuses
        this._status = VaultSource.STATUS_UNLOCKED;
        this._attachmentManager = new AttachmentManager(this);
        this.emit("unlocked");
    }

    /**
     * Save the vault to the remote, ensuring that it's first merged and
     * updated to prevent conflicts or overwrites.
     * @memberof VaultSource
     */
    async save(config: VaultSourceSaveOptions = {}) {
        const { storeOfflineCopy = true } = config;
        await this._enqueueStateChange(async (assertCurrent) => {
            this._remoteHistory = null;
            if (this._canSettlePassword()) {
                await this._settlePassword(assertCurrent);
            }
            // As in update(): the comparison doesn't find everything
            if (this._mustWriteMerge || (await this.localDiffersFromRemote())) {
                assertCurrent();
                await this.mergeFromRemote();
            }
            assertCurrent();
            const datasource = this._datasource!;
            const vault = this._vault!;
            // Linked values may have changed since their copies were stored
            vault._updatePropertyLinkCopies();
            // Without an edit since the file was read, a vault flattened at unlock writes the
            // file's own history back (B-861)
            // Set by localDiffersFromRemote() above; TypeScript doesn't see that
            const remote = this._remoteHistory as VaultSource["_remoteHistory"];
            this._remoteHistory = null;
            const Format = vault.format.getFormat();
            const history =
                remote && remote.vault === vault && typeof Format.historyToWrite === "function"
                    ? Format.historyToWrite(vault.format.history, remote.history)
                    : vault.format.history;
            // Capture encrypted content
            let encryptedContent: string | null = null;
            const encryptedCallback = ({ content }: { content: string }) => {
                encryptedContent = content;
            };
            datasource.once("encryptedContent", encryptedCallback);
            // Save
            try {
                await datasource.save(
                    history,
                    prepareDatasourceCredentials(this._credentials as Credentials, datasource.type)
                );
            } catch (err) {
                datasource.off("encryptedContent", encryptedCallback);
                throw err;
            }
            // Clear state
            vault.format.dirty = false;
            assertCurrent();
            this._mustWriteMerge = false;
            // Handle offline state
            if (storeOfflineCopy && encryptedContent) {
                // Store an offline copy for later use
                await storeSourceOfflineCopy(
                    this._vaultManager!._cacheStorage,
                    this.id,
                    encryptedContent
                );
            }
            // Misc
            await this._updateInsights();
        }, /* stack */ "saving");
        this.emit("updated");
    }

    /**
     * Write the offline copy that the source was unlocked from back to the
     * remote, replacing what is there (eg. a damaged vault file). The remote
     * isn't read or merged first, so changes saved elsewhere since the copy
     * was stored are lost. The vault is editable again afterwards.
     * @memberof VaultSource
     */
    async restoreOfflineCopy() {
        if (this.status !== VaultSource.STATUS_UNLOCKED || !this.vault.format.readOnly) {
            throw new Layerr(
                `Failed restoring offline copy: Source not unlocked from an offline copy: ${this.id}`
            );
        }
        await this._enqueueStateChange(async (assertCurrent) => {
            const datasource = this._datasource!;
            const vault = this._vault!;
            let encryptedContent: string | null = null;
            const encryptedCallback = ({ content }: { content: string }) => {
                encryptedContent = content;
            };
            datasource.once("encryptedContent", encryptedCallback);
            try {
                await datasource.save(
                    vault.format.history,
                    prepareDatasourceCredentials(this._credentials as Credentials, datasource.type)
                );
            } catch (err) {
                datasource.off("encryptedContent", encryptedCallback);
                throw err;
            }
            vault.format._readOnly = false;
            vault.format.dirty = false;
            assertCurrent();
            if (encryptedContent) {
                await storeSourceOfflineCopy(
                    this._vaultManager!._cacheStorage,
                    this.id,
                    encryptedContent
                );
            }
            await this._updateInsights();
        }, /* stack */ "saving");
        this.emit("updated");
    }

    supportsAttachments(): boolean {
        if (this.status !== VaultSource.STATUS_UNLOCKED) return false;
        return this._datasource!.supportsAttachments();
    }

    /**
     * Test if a password is the source's master password. After a password
     * change whose result isn't known, a locked source accepts both passwords,
     * because either one may open the vault.
     * @param password The password to test
     * @memberof VaultSource
     */
    async testMasterPassword(password: string): Promise<boolean> {
        if (
            this.status !== VaultSourceStatus.Locked &&
            this.status !== VaultSourceStatus.Unlocked
        ) {
            throw new Error(`Source in invalid state for password test: ${this.status}`);
        }
        const credStrs =
            this.status === VaultSourceStatus.Locked
                ? [
                      this._credentials as string,
                      ...this._pendingCredentials.map((item) => item.secureString)
                  ]
                : [await (<Credentials>this._credentials).toSecureString()];
        for (const credStr of credStrs) {
            if (await credentialsOpenWith(credStr, password)) return true;
        }
        return false;
    }

    async unlock(vaultCredentials: Credentials, config: VaultSourceUnlockOptions = {}) {
        if (!Credentials.isCredentials(vaultCredentials)) {
            throw new Layerr(
                `Failed unlocking source: Invalid credentials passed to source: ${this.id}`
            );
        }
        const {
            allowInsecureEndpoint = false,
            defaultGroupTitles = {},
            initialiseRemote = false,
            loadOfflineCopy = false,
            storeOfflineCopy = true
        } = config;
        if (this.status !== VaultSource.STATUS_LOCKED) {
            throw new Layerr(
                `Failed unlocking source: Source in invalid state (${this.status}): ${this.id}`
            );
        }
        const masterPassword = getMasterPassword(vaultCredentials.id)!;
        const originalCredentials = this._credentials;
        const originalPending = this._pendingCredentials;
        this._status = VaultSource.STATUS_PENDING;
        let passwordSettled = false;
        await this._enqueueStateChange(async () => {
            // Get offline content if available and requested
            const offlineContent = loadOfflineCopy ? await this.getOfflineContent() : null;
            const { credentials, pending } = await this._openCredentials(
                masterPassword,
                // Neither an offline copy nor a new vault shows which
                // password the vault has
                /* allowPending: */ typeof offlineContent !== "string" && !initialiseRemote
            );
            if (allowInsecureEndpoint) {
                allowInsecureWebDAV(credentials);
            }
            // Initialise datasource
            const datasource = (this._datasource = credentialsToDatasource(
                Credentials.fromCredentials(credentials, masterPassword)
            ));
            datasource.sourceID = this.id;
            if (typeof offlineContent === "string") {
                datasource.setContent(offlineContent);
            }
            // Listen for datasource updates
            datasource.on("updated", () => {
                this._waitNonPending()
                    .then(async () => {
                        if (this.status === VaultSource.STATUS_UNLOCKED) {
                            await this._updateCredentialsFromDatasource();
                        }
                        this.emit("updated");
                    })
                    .catch((err) => {
                        console.error(
                            `Error updating datasource credentials for vault: ${this.id}`,
                            err
                        );
                    });
            });
            // Perform pre-save or load
            if (initialiseRemote) {
                const defaultVault = Vault.createWithDefaults({
                    groupTitles: defaultGroupTitles
                });
                await datasource.save(defaultVault.format.history, credentials);
                this._vault = defaultVault;
            } else {
                const { Format, history } = await datasource.load(credentials);
                this._vault = Vault.createFromHistory(history, Format);
            }
            if (pending && this._vault.id !== pending.vaultID) {
                throw new Layerr(
                    { info: { code: ErrorCode.VaultMismatch } },
                    `Remote holds another vault (${this._vault.id}): ${this.id}`
                );
            }
            // Only now: the vault opened with this password, or was written with it
            this._credentials = credentials;
            if (pending) {
                this._dropPendingCredentialsUpTo(pending);
                await this._storeSettledCredentials();
                passwordSettled = true;
            }
            // Optimise storage
            try {
                this._vault!.format.optimise();
            } catch (err) {
                throw new Layerr(err as Error, "Failed optimising vault format");
            }
            // Handle offline state
            if (storeOfflineCopy) {
                // Store an offline copy for later use
                await storeSourceOfflineCopy(
                    this._vaultManager!._cacheStorage,
                    this.id,
                    datasource._content
                );
            }
            if (loadOfflineCopy) {
                // Flag the format as read-only
                this.vault.format._readOnly = true;
            }
            // Configure source status
            this._status = VaultSource.STATUS_UNLOCKED;
            this._attachmentManager = new AttachmentManager(this);
            this.emit("unlocked");
        }).catch((err) => {
            this._status = VaultSource.STATUS_LOCKED;
            this._vault = null;
            this._datasource = null;
            this._credentials = originalCredentials;
            this._pendingCredentials = originalPending;
            this._attachmentManager = null;
            throw new Layerr(err, "Failed unlocking source");
        });
        if (passwordSettled) {
            this._emitPasswordSettled();
        }
    }

    /**
     * Update the vault
     * @returns A promise that resolves once the update has
     *  completed
     * @memberof VaultSource
     */
    async update({ skipDiff = false } = {}) {
        const didUpdate = await this._enqueueStateChange(
            async (assertCurrent) => {
                if (skipDiff) return false;
                if (this._canSettlePassword()) {
                    await this._settlePassword(assertCurrent);
                }
                // Edits that were saved with the old password may only be here
                // now. Also after a switch in an earlier save or update. Always
                // written: the comparison doesn't find everything, eg. deletions
                if (this._mustWriteMerge) {
                    await this.mergeFromRemote();
                    assertCurrent();
                    await this._writeMerged(
                        this._datasource!,
                        this._vault!,
                        this._credentials as Credentials
                    );
                    assertCurrent();
                    this._mustWriteMerge = false;
                    return true;
                }
                if (!(await this.localDiffersFromRemote())) return false;
                assertCurrent();
                await this.mergeFromRemote();
                return true;
            },
            // @todo shares
            // .then(() => initialiseShares(this)),
            /* stack */ "updating"
        );
        if (didUpdate) {
            this.emit("updated");
        }
    }

    /**
     * Write the vault to the remote
     * - This does not perform any merging or sync checks, but simply
     * writes the vault contents to the remote, overwriting whatever
     * was there before.
     * @returns A promise that resolves when saving has completed
     * @memberof VaultSource
     */
    async write() {
        await this._enqueueStateChange(async (assertCurrent) => {
            const datasource = this._datasource!;
            const vault = this._vault!;
            await datasource.save(
                vault.format.history,
                prepareDatasourceCredentials(this._credentials as Credentials, datasource.type)
            );
            vault.format.dirty = false;
            assertCurrent();
            this._mustWriteMerge = false;
            await this._updateInsights();
        }, /* stack */ "saving");
        this.emit("updated");
    }

    _applyShares() {
        // @todo
        // this._shares.forEach(share => {
        //     if (!share.archiveHasAppliedShare(this.archive)) {
        //         share.applyToArchive(this.archive);
        //     }
        // });
    }

    /**
     * Write the vault with a new master password. This is a state change of
     * its own: joined to a queued save, it would first load the vault, which
     * still has the old password, with the new one (B-856).
     */
    async _changeVaultPassword(oldPassword: string, newPassword: string) {
        let switched = false;
        const change = this._enqueueStateChange(async (assertCurrent) => {
            if (this.status !== VaultSource.STATUS_UNLOCKED) {
                throw new Layerr(
                    `Failed updating vault credentials: Source is not unlocked: ${this.id}`
                );
            }
            const datasource = this._datasource!;
            const vault = this._vault!;
            // Another change may have run since this one was queued
            if (getMasterPassword((<Credentials>this._credentials).id) !== oldPassword) {
                throw new Error("Old password does not match current unlocked instance value");
            }
            const credentials = Credentials.fromCredentials(
                this._credentials as Credentials,
                oldPassword
            );
            setMasterPassword(credentials.id, newPassword);
            const pending: PendingCredentials = {
                credentials,
                secureString: await credentials.toSecureString(),
                vaultID: vault.id
            };
            // Trying the last change again doesn't need another copy
            const last = this._pendingCredentials[this._pendingCredentials.length - 1];
            const isRetry = !!last && (await credentialsOpenWith(last.secureString, newPassword));
            assertCurrent();
            this._pendingCredentials = [
                ...this._pendingCredentials.filter((item) => !isRetry || item !== last),
                pending
            ];
            try {
                // Stored before the vault is written: if the app closes after
                // that, only the new credentials fit the vault
                await this._storeRecord();
                assertCurrent();
                // Clear offline cache
                await storeSourceOfflineCopy(this._vaultManager!._cacheStorage, this.id, null);
                assertCurrent();
            } catch (err) {
                // Nothing was sent, so only an earlier try still needs its copy
                if (!isRetry) {
                    this._pendingCredentials = this._pendingCredentials.filter(
                        (item) => item.secureString !== pending.secureString
                    );
                }
                throw err;
            }
            // As text: the history can change while it's being written
            const sent = historyArrayToString(vault.format.history);
            try {
                await datasource.save(
                    vault.format.history,
                    prepareDatasourceCredentials(credentials, datasource.type)
                );
            } catch (err) {
                assertCurrent();
                // It may have been written all the same, eg. if the reply was lost
                const remote = await this._loadRemote(datasource, credentials).catch(() => null);
                assertCurrent();
                if (
                    !remote ||
                    remote.vaultID !== vault.id ||
                    remote.Format !== vault.format.getFormat()
                ) {
                    throw err;
                }
                if (remote.content !== sent) {
                    // An earlier try with this password was written instead,
                    // so anything changed since then is only here
                    this._mergeRemote(vault, remote);
                    await this._writeMerged(datasource, vault, credentials);
                }
            }
            assertCurrent();
            vault.format.dirty = false;
            this._mustWriteMerge = false;
            this._usePendingCredentials(pending);
            switched = true;
            await this._storeSettledCredentials();
            try {
                await this._updateInsights();
            } catch (err) {
                // The password has been changed, so this mustn't look like a failure
                console.error(`Failed updating insights for vault: ${this.id}`, err);
            }
        });
        try {
            await change;
        } catch (err) {
            // Force-locked after the switch, so the password has been changed
            if (switched) this._emitPasswordSettled();
            throw err;
        }
        this.emit("updated");
    }

    /**
     * Whether a master password change that was made since unlocking has a
     * result that isn't known
     */
    _canSettlePassword(): boolean {
        return this._pendingCredentials.some((item) => item.credentials);
    }

    /**
     * Create the record of this source for storage
     */
    async _createRecord(): Promise<string> {
        // Read before waiting, so that they belong together
        const credentials = this._credentials;
        const pending = this._pendingCredentials;
        const payload = {
            v: 2,
            id: this.id,
            name: this.name,
            type: this.type,
            status: VaultSource.STATUS_LOCKED,
            colour: this.colour,
            order: this.order,
            meta: this.meta,
            credentials:
                typeof credentials === "string" ? credentials : await credentials.toSecureString(),
            // Left out if there are none. Older versions ignore and drop it
            pendingCredentials:
                pending.length > 0
                    ? pending.map(({ secureString, vaultID }) => ({
                          credentials: secureString,
                          vaultID
                      }))
                    : undefined
        };
        return JSON.stringify(payload);
    }

    /**
     * Forget pending credentials that are now in use, and those of changes
     * made before. Later changes may still arrive, so they're kept.
     */
    _dropPendingCredentialsUpTo(pending: PendingCredentials) {
        const index = this._pendingCredentials.indexOf(pending);
        this._pendingCredentials = this._pendingCredentials.slice(index + 1);
    }

    /**
     * Drop every state change that is running or queued: their callers get
     * an `ErrorCode.SourceLocked` error now, and new changes go into a new
     * queue instead of waiting behind them. A change that is running
     * carries on in the background, but stops at its next `assertCurrent()`
     */
    _dropStateChanges() {
        this._stateGeneration += 1;
        this._queue = new ChannelQueue();
        const dropped = this._stateAbort;
        this._stateAbort = createStateChangeAbort();
        dropped.reject(
            new Layerr(
                { info: { code: ErrorCode.SourceLocked } },
                `Vault source change dropped: Source was locked: ${this.id}`
            )
        );
    }

    _enqueueStateChange(cb: StateChangeEnqueuedFunction, stack?: string): Promise<any> {
        const generation = this._stateGeneration;
        const assertCurrent = () => {
            if (this._stateGeneration !== generation) {
                throw new Layerr(
                    { info: { code: ErrorCode.SourceLocked } },
                    `Vault source change dropped: Source was locked: ${this.id}`
                );
            }
        };
        const task = () => {
            assertCurrent();
            return cb(assertCurrent);
        };
        const channel = this._queue.channel("state");
        const queued = stack ? channel.enqueue(task, undefined, stack) : channel.enqueue(task);
        return Promise.race([queued, this._stateAbort.promise]);
    }

    /**
     * Open the stored credentials with a master password
     * @param masterPassword The password
     * @param allowPending Whether pending credentials can be used
     * @returns The credentials, and which pending ones they are, if any
     */
    async _openCredentials(
        masterPassword: string,
        allowPending: boolean
    ): Promise<{ credentials: Credentials; pending: PendingCredentials | null }> {
        try {
            const credentials = await processDehydratedCredentials(
                this._credentials as string,
                masterPassword
            );
            return { credentials, pending: null };
        } catch (err) {
            // The oldest first, which keeps the most of the others
            for (const pending of allowPending ? this._pendingCredentials : []) {
                try {
                    const credentials = await processDehydratedCredentials(
                        pending.secureString,
                        masterPassword
                    );
                    return { credentials, pending };
                } catch (_) {}
            }
            // Apps recognise a wrong password by this error
            throw err;
        }
    }

    /**
     * Load what the remote holds now
     */
    async _loadRemote(datasource: TextDatasource, credentials: Credentials): Promise<RemoteVault> {
        if (datasource.type !== "text") {
            // Only clear if not a TextDatasource
            datasource.setContent("");
        }
        const { Format, history } = await datasource.load(
            prepareDatasourceCredentials(credentials, datasource.type)
        );
        // Before creating a vault from the history, which could change it
        const content = historyArrayToString(history);
        const { id: vaultID } = Vault.createFromHistory(history, Format);
        return { content, Format, history, vaultID };
    }

    _mergeRemote(vault: Vault, remote: RemoteVault) {
        const merged = remote.Format.vaultFromMergedHistories(remote.history, vault.format.history);
        vault._updateFormat(merged.format);
    }

    /**
     * Find out if a master password change that seemed to fail was written
     * after all, and use its password from now on if it was. Only for use
     * inside a state change, where nothing else can write the vault, and
     * before it reads or writes the vault itself: a save must never read it
     * with one password and write it with the other.
     * @throws Throws if it can't be found out, eg. while offline
     */
    async _settlePassword(assertCurrent: () => void): Promise<void> {
        const datasource = this._datasource!;
        const vault = this._vault!;
        try {
            await this._loadRemote(datasource, this._credentials as Credentials);
            assertCurrent();
            // A write may still arrive, so the others are kept
        } catch (err) {
            if (getErrorCode(err as Error) !== ErrorCode.DecryptionFailed) throw err;
            assertCurrent();
            for (const pending of this._pendingCredentials) {
                if (!pending.credentials) continue;
                let remote: RemoteVault;
                try {
                    remote = await this._loadRemote(datasource, pending.credentials);
                } catch (err2) {
                    if (getErrorCode(err2 as Error) !== ErrorCode.DecryptionFailed) throw err2;
                    continue;
                } finally {
                    assertCurrent();
                }
                if (remote.vaultID !== vault.id) {
                    throw new Layerr(
                        { info: { code: ErrorCode.VaultMismatch } },
                        `Remote holds another vault (${remote.vaultID}): ${this.id}`
                    );
                }
                this._usePendingCredentials(pending);
                this._setMustWriteMerge();
                const stored = this._storeSettledCredentials();
                // Not after storing them: a forced lock can come first, and
                // storing them may never finish
                this._emitPasswordSettled();
                await stored;
                assertCurrent();
                return;
            }
            throw err;
        }
    }

    /**
     * Write a vault that was merged with the remote. It stays dirty if that
     * fails, because some of it is only in memory.
     */
    async _writeMerged(datasource: TextDatasource, vault: Vault, credentials: Credentials) {
        this._setMustWriteMerge();
        vault.format.dirty = true;
        // Linked values may have changed since their copies were stored
        vault._updatePropertyLinkCopies();
        await datasource.save(
            vault.format.history,
            prepareDatasourceCredentials(credentials, datasource.type)
        );
        vault.format.dirty = false;
    }

    /**
     * Tell listeners that an earlier master password change, which had seemed
     * to fail, did happen. A listener that fails mustn't fail the save, update
     * or unlock that found out.
     */
    _emitPasswordSettled() {
        // Separately: the manager stores the source again after "updated"
        for (const event of ["passwordChanged", "updated"]) {
            try {
                this.emit(event);
            } catch (err) {
                console.error(`Failed handling changed password for vault: ${this.id}`, err);
            }
        }
    }

    /**
     * Remember that the merged vault must be written. Also marks the vault
     * that is open now as dirty: converting it makes a new one, which can
     * happen while a state change is waiting.
     */
    _setMustWriteMerge() {
        this._mustWriteMerge = true;
        this._vault!.format.dirty = true;
    }

    /**
     * Store this source's record now, without waiting for queued changes. For
     * use inside a state change, where `dehydrate()` would wait for itself.
     */
    async _storeRecord() {
        const manager = this._vaultManager;
        const isManaged = () => manager?.getSourceForID(this.id) === this;
        let credentials: string | Credentials;
        let pending: Array<PendingCredentials>;
        let record: string;
        do {
            // Don't store a source that was removed
            if (!isManaged()) return;
            credentials = this._credentials;
            pending = this._pendingCredentials;
            record = await this._createRecord();
        } while (credentials !== this._credentials || pending !== this._pendingCredentials);
        if (!isManaged()) return;
        await manager!._storeDehydratedSource(this.id, record);
    }

    /**
     * Store the credentials after pending ones turned out to be right, and
     * remove the offline copy, which can have the earlier password. Doesn't
     * fail: the record stored before has these credentials too.
     */
    async _storeSettledCredentials() {
        const generation = this._stateGeneration;
        try {
            await this._storeRecord();
        } catch (err) {
            console.error(`Failed storing changed credentials for vault: ${this.id}`, err);
        }
        // Force-locked in the meantime: there can be a newer offline copy
        if (this._stateGeneration !== generation) return;
        try {
            await storeSourceOfflineCopy(this._vaultManager!._cacheStorage, this.id, null);
        } catch (err) {
            console.error(`Failed removing offline copy for vault: ${this.id}`, err);
        }
    }

    _unloadShares() {
        const Format = this.vault.format.getFormat();
        const extractedShares = Format.extractSharesFromHistory(this.vault.format.history);
        // Reset archive history (without shares)
        const { base } = extractedShares;
        delete extractedShares.base;
        this.vault.format.erase();
        this.vault.format.execute(base);
        // Update share payloads
        Object.keys(extractedShares).forEach((shareID) => {
            const share = this._shares.find((share) => share.id === shareID);
            if (!share) {
                throw new Error(
                    `Failed updating extracted share: No share found in workspace for ID: ${shareID}`
                );
            }
            share.updateHistory(extractedShares[shareID]);
        });
    }

    async _updateCredentialsFromDatasource() {
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            throw new Layerr(
                `Failed updating source credentials: Source is not unlocked: ${this.id}`
            );
        }
        const masterPassword = getMasterPassword((<Credentials>this._credentials).id)!;
        this._credentials = Credentials.fromCredentials(
            this._datasource!.credentials,
            masterPassword
        );
    }

    async _updateInsights() {
        if (this.status !== VaultSource.STATUS_UNLOCKED) {
            throw new Layerr(`Failed updating vault insights: Source is not unlocked: ${this.id}`);
        }
        const insights = generateVaultInsights(this.vault);
        await this._datasource!.updateInsights(insights);
    }

    /**
     * Use the password of pending credentials from now on: the vault has it.
     * Does nothing if that was done already.
     */
    _usePendingCredentials(pending: PendingCredentials) {
        if (!pending.credentials || !this._pendingCredentials.includes(pending)) return;
        // Copies the current ones, which can have newer sign-in details
        const current = this._credentials as Credentials;
        const credentials = Credentials.fromCredentials(current, getMasterPassword(current.id)!);
        setMasterPassword(credentials.id, getMasterPassword(pending.credentials.id));
        this._credentials = credentials;
        this._dropPendingCredentialsUpTo(pending);
    }

    _waitNonPending() {
        return new Promise<void>((resolve) => {
            if (this.status !== VaultSource.STATUS_PENDING) return resolve();
            const handleChange = () => {
                this.removeListener("unlocked", handleChange);
                this.removeListener("locked", handleChange);
                resolve();
            };
            this.on("unlocked", handleChange);
            this.on("locked", handleChange);
        });
    }
}
