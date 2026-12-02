export interface AttachmentDetails {
    id: string;
    name: string;
    type: string;
    sizeOriginal: number;
    sizeEncrypted: number;
    created: string;
    updated: string;
}

export type BufferLike = Buffer | ArrayBuffer;

/**
 * Titles for the groups a new vault is created with - eg. translated for
 * the user's language. The Trash group is identified by its role
 * attribute, not its title, so any title works
 */
export interface DefaultGroupTitles {
    /**
     * Title of the general-purpose group (default: "General")
     */
    general?: string;
    /**
     * Title of the Trash group (default: "Trash")
     */
    trash?: string;
}

export interface CredentialsData {
    datasource?: DatasourceConfiguration;
    [key: string]: any;
}

export interface CredentialsPayload {
    data: CredentialsData;
    purposes: Array<string>;
    open: boolean;
}

export interface DatasourceConfiguration {
    type: string;
    content?: string;
    [key: string]: any;
}

export interface DatasourceConfigurationDropbox extends DatasourceConfiguration {
    type: "dropbox";
    path: string;
    token: string;
}

export interface DatasourceConfigurationGoogleDrive extends DatasourceConfiguration {
    type: "googledrive";
    fileID: string;
    refreshToken: string;
    token: string;
}

export interface DatasourceConfigurationOneDrive extends DatasourceConfiguration {
    type: "onedrive";
    /**
     * Microsoft Graph OAuth2 access token (needs the `Files.ReadWrite`
     * scope, or `Files.ReadWrite.AppFolder` for an app-folder-only vault)
     */
    token: string;
    refreshToken?: string;
    /**
     * Drive item ID of the vault file. Takes precedence over `path`.
     */
    fileID?: string;
    /**
     * Path of the vault file relative to the drive root, eg.
     * "Vaults/my.bcup". Saving to a path that doesn't exist creates it.
     */
    path?: string;
    /**
     * Microsoft Graph API base URL - only needed for national clouds.
     * Defaults to "https://graph.microsoft.com/v1.0".
     */
    endpoint?: string;
}

export interface DatasourceConfigurationFile extends DatasourceConfiguration {
    type: "file";
    path: string;
}

export interface DatasourceConfigurationMemory extends DatasourceConfiguration {
    type: "memory";
    property: string;
}

export interface DatasourceConfigurationWebDAV extends DatasourceConfiguration {
    type: "webdav";
    /**
     * Allow a plain `http` endpoint on another host, which sends the
     * username and password unencrypted. Without it such endpoints are
     * refused (`ErrorCode.InsecureEndpoint`); `http` to this computer
     * (`localhost`, `127.x.x.x`, `[::1]`) is always allowed
     */
    allowInsecure?: boolean;
    endpoint: string;
    password: string;
    path: string;
    username: string;
}

export interface DatasourceLoadedData {
    Format: any;
    history: History;
}

export type DateString = string;

export type EncryptedContent = string;

export interface EntryChange {
    property: string;
    type: EntryChangeType;
    value?: string | null;
    ts: UTCTimestamp | null;
}

export enum EntryChangeType {
    Created = "created",
    Modified = "modified",
    Deleted = "deleted"
}

export interface EntryFacade {
    id: EntryID | null;
    type: EntryType;
    fields: Array<EntryFacadeField>;
    parentID: GroupID;
    _history: Array<EntryLegacyHistoryItem>;
    _changes: Array<EntryChange>;
}

export interface EntryFacadeField {
    id: string;
    title: string;
    propertyType: EntryPropertyType;
    property: string;
    value: string;
    valueType: EntryPropertyValueType | null;
    formatting: EntryFacadeFieldFormatting | boolean;
    removeable: boolean;
}

export interface EntryFacadeFieldFormattingSegment {
    char?: RegExp | string; // A character to match with a regular expression
    repeat?: number; // Number of times to repeat the character match (required for `char`)
    exactly?: string; // The exact character match (operates in opposition to `char`)
}

export interface EntryFacadeFieldFormatting {
    format?: Array<EntryFacadeFieldFormattingSegment>;
    placeholder?: string;
    options?: { [key: string]: string } | Array<string>;
    defaultOption?: string;
}

export interface EntryLegacyHistoryItem {
    property: string;
    propertyType: EntryPropertyType;
    originalValue: string | null;
    newValue: string | null;
}

export type EntryID = string;

export enum EntryPropertyType {
    Attribute = "attribute",
    Property = "property"
}

export interface EntryLoginLink {
    entryID: EntryID;
    title: string;
}

export interface EntryPropertyLink {
    entryID: EntryID;
    property: string;
}

export interface EntryRecoveryCode {
    code: string;
    used: boolean;
}

export enum EntryPropertyValueType {
    Note = "note",
    OTP = "otp",
    Password = "password",
    /**
     * A hidden multi-line value, eg. an SSH private key: shown only on
     * request, with its line breaks kept (B-734). Versions before 8.2.0
     * read it as `Text` on a custom field
     */
    SecretNote = "secret_note",
    Text = "text"
}

export enum EntryType {
    CreditCard = "credit_card",
    Login = "login",
    Note = "note",
    SSHKey = "ssh_key",
    Website = "website"
}

export interface FormatAEntry {
    id: EntryID;
    attributes?: PropertyKeyValueObject;
    properties?: PropertyKeyValueObject;
    parentID: GroupID;
    permissions?: Array<VaultPermission>;
    history?: Array<EntryLegacyHistoryItem>;
    shareID?: string;
}

export interface FormatAGroup {
    id: GroupID;
    attributes?: PropertyKeyValueObject;
    groups?: Array<FormatAGroup>;
    entries?: Array<FormatAEntry>;
    title: string;
    parentID: GroupID;
    permissions?: Array<VaultPermission>;
    shareID?: string;
}

export interface FormatAVault {
    id: VaultID;
    attributes?: PropertyKeyValueObject;
    groups: Array<FormatAGroup>;
    format?: string;
}

export interface FormatBEntry {
    id: EntryID;
    g: GroupID;
    a: FormatBKeyValueObject;
    p: FormatBKeyValueObject;
}

export interface FormatBGroup {
    id: GroupID;
    a: FormatBKeyValueObject;
    t: string;
    g: GroupID;
}

export interface FormatBKeyValueObject {
    [key: string]: FormatBValue;
}

export interface FormatBValue {
    value: string;
    created: UTCTimestamp;
    updated: UTCTimestamp;
    deleted?: UTCTimestamp;
    history: Array<FormatBValueHistoryItem>;
}

export interface FormatBValueHistoryItem {
    value: string | null;
    updated: UTCTimestamp | null;
    /**
     * When this value was deleted, if it was deleted before the property or
     * attribute was written again
     */
    deleted?: UTCTimestamp;
}

export interface FormatBVault {
    id: VaultID;
    del: {
        e: Record<EntryID, UTCTimestamp>;
        g: Record<GroupID, UTCTimestamp>;
    };
    a: FormatBKeyValueObject;
    g: Array<FormatBGroup>;
    e: Array<FormatBEntry>;
    c: DateString;
}

export interface GroupFacade {
    id: GroupID | null;
    type: "group";
    title: string;
    attributes: { [key: string]: string };
    parentID: GroupID;
}

export type GroupID = string;

export interface History extends Array<string> {
    format?: VaultFormatID;
}

export interface MemoryStore {
    attachments?: { [vaultID: string]: { [attachmentID: string]: BufferLike | null } };
    vault?: EncryptedContent;
}

export interface PropertyKeyValueObject {
    [key: string]: string;
}

export type SetTimeout = ReturnType<typeof setTimeout>;

export type UTCTimestamp = number;

export interface VaultFacade {
    id: VaultID;
    type: "vault";
    attributes: { [key: string]: string };
    groups: Array<GroupFacade>;
    entries: Array<EntryFacade>;
    _tag: string;
    _ver: number;
}

export enum VaultFormatID {
    A = "a",
    B = "b"
}

export type VaultID = string;

export interface VaultLiveSnapshot {
    credentials: CredentialsPayload;
    formatID: VaultFormatID;
    formatSource: FormatAVault | FormatBVault;
    masterPassword: string;
    sourceID: VaultSourceID;
    version: "1a";
}

export enum VaultPermission {
    Manage = "archive/member/manage",
    Read = "archive/member/read",
    Write = "archive/member/write"
}

export type VaultSourceID = string;

export enum VaultSourceStatus {
    Locked = "locked",
    Pending = "pending",
    Unlocked = "unlocked"
}

export interface VaultInsights {
    avgPassLen: number; // Average password length
    duplicatePasswords: number; // Number of duplicate passwords
    entries: number; // Number of entries in the vault
    expiredPasswords: number; // Number of expired passwords (see Entry#setPasswordExpiry)
    groups: number; // Number of groups in the vault
    longPassLen: number | null; // Longest password length, null if none
    shortPassLen: number | null; // Shortest password length, null if none
    trashEntries: number; // Number of entries in trash
    trashGroups: number; // Number of groups in trash
    usernames: number; // Number of usernames in the vault
    weakPasswords: number; // Number of detected weak passwords
}
