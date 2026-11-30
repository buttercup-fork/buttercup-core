import { generateUUID } from "./uuid.js";
import { hasOwn } from "./object.js";
import { PropertyKeyValueObject, VaultID } from "../types.js";

/**
 * A vault has one main attachments key, which encrypts new attachments. Two
 * devices can each make one before they sync. Attachments may then exist under
 * both, so safe keys are also kept in attributes of their own, named
 * `BC_ATTACHMENTS_KEY_<vault ID>_<UUID>`. A merge keeps attributes with
 * different names, in both formats and in older versions too, so it doesn't
 * lose kept keys (B-755).
 *
 * A main key is kept before this version encrypts an attachment with it, and
 * when a merge finds more than one safe key. So a vault's only key, made by an
 * older version, isn't kept until this version adds an attachment: reading one
 * isn't enough. Unsafe keys (see `isSafeKey`) are never kept.
 *
 * The vault ID is there because an import by an older version copies these
 * attributes into another vault: it only skips the main key. Kept keys of
 * another vault are never used. The ID isn't secret, so it doesn't prove where a
 * kept key came from: whoever made an imported vault may have added one with
 * this vault's ID. So kept keys only ever decrypt attachments, and never become
 * the main key. They have one other effect: a safe kept key stops an unsafe main
 * key from being used (see `getWriteKey`).
 */
export const ATTACHMENTS_KEY_ATTRIBUTE = "BC_ATTACHMENTS_KEY";

function getKeptKeyPrefix(vaultID: VaultID): string {
    return `${ATTACHMENTS_KEY_ATTRIBUTE}_${vaultID}_`;
}

function newKeptKeyName(vaultID: VaultID): string {
    return `${getKeptKeyPrefix(vaultID)}${generateUUID()}`;
}

/**
 * Whether a vault attribute holds an attachments key (the main one, or one kept
 * for this or another vault)
 */
export function isAttachmentsKeyAttribute(name: string): boolean {
    return name === ATTACHMENTS_KEY_ATTRIBUTE || name.startsWith(`${ATTACHMENTS_KEY_ATTRIBUTE}_`);
}

/**
 * Whether a key is safe to keep. Web builds once made keys of one repeated
 * character (B-518). Anyone can guess those, so if one were kept, whoever can
 * write to the storage could swap an attachment for their own.
 */
function isSafeKey(key: unknown): key is string {
    return typeof key === "string" && new Set(key).size > 1;
}

function getMainKey(attributes: PropertyKeyValueObject): string | null {
    return (
        (hasOwn(attributes, ATTACHMENTS_KEY_ATTRIBUTE) && attributes[ATTACHMENTS_KEY_ATTRIBUTE]) ||
        null
    );
}

function getKeptKeyNames(attributes: PropertyKeyValueObject, vaultID: VaultID): Array<string> {
    const prefix = getKeptKeyPrefix(vaultID);
    return Object.keys(attributes).filter(
        (name) => name.startsWith(prefix) && isSafeKey(attributes[name])
    );
}

/**
 * Get the key to encrypt new attachments with. That is only ever the main key,
 * and never an unsafe one beside a safe kept key: a merge by an older version
 * can bring an unsafe key back as the main key.
 * @param attributes The vault's attributes
 * @param vaultID The vault's ID
 * @returns The key, or null if a new one has to be made
 */
export function getWriteKey(attributes: PropertyKeyValueObject, vaultID: VaultID): string | null {
    const main = getMainKey(attributes);
    const usable = isSafeKey(main) || getKeptKeyNames(attributes, vaultID).length === 0;
    return usable ? main : null;
}

/**
 * Get every key that a vault's attachments may be encrypted with
 * @param attributes The vault's attributes
 * @param vaultID The vault's ID
 * @returns The keys without duplicates, the main key first (if it can be used)
 */
export function getAttachmentsKeys(
    attributes: PropertyKeyValueObject,
    vaultID: VaultID
): Array<string> {
    const main = getWriteKey(attributes, vaultID);
    const kept = getKeptKeyNames(attributes, vaultID).map((name) => attributes[name]);
    return [...new Set(main ? [main, ...kept] : kept)];
}

/**
 * Get the attributes that have to be set, and saved, before an attachment is
 * encrypted. The main key is kept too if it is safe, also one made by an older
 * version: a device with an older version could still replace it.
 * @param attributes The vault's attributes
 * @param vaultID The vault's ID
 * @param newKey The key to use if the vault has none that can be used
 * @returns The attributes, or an empty object if they are all set
 */
export function getWriteKeyAttributes(
    attributes: PropertyKeyValueObject,
    vaultID: VaultID,
    newKey: string | null
): PropertyKeyValueObject {
    const changes: PropertyKeyValueObject = {};
    const key = getWriteKey(attributes, vaultID) ?? newKey;
    if (!key) return changes;
    if (getMainKey(attributes) !== key) {
        changes[ATTACHMENTS_KEY_ATTRIBUTE] = key;
    }
    const isKept = getKeptKeyNames(attributes, vaultID).some((name) => attributes[name] === key);
    if (isSafeKey(key) && !isKept) {
        changes[newKeptKeyName(vaultID)] = key;
    }
    return changes;
}

/**
 * Get the attributes to set after a merge, so that no attachments key is lost.
 * The base's main key wins, whatever the devices' clocks say: when syncing,
 * the base is the shared file, and other devices may already have encrypted
 * attachments with its key. A safe main key always wins over an unsafe one.
 * @param base The base vault's attributes, before the merge
 * @param incoming The incoming vault's attributes, before the merge
 * @param merged The merged vault's attributes
 * @param vaultID The merged vault's ID
 */
export function getMergedKeyAttributes(
    base: PropertyKeyValueObject,
    incoming: PropertyKeyValueObject,
    merged: PropertyKeyValueObject,
    vaultID: VaultID
): PropertyKeyValueObject {
    const changes: PropertyKeyValueObject = {};
    // The name each key is kept under. A key stays under the name it has.
    const names = new Map<string, string>();
    [base, incoming].forEach((attributes) => {
        getKeptKeyNames(attributes, vaultID).forEach((name) => {
            const key = attributes[name];
            if (names.has(key)) return;
            const taken = [...names.values()].includes(name);
            names.set(key, taken ? newKeptKeyName(vaultID) : name);
        });
    });
    const mainKeys = [getMainKey(base), getMainKey(incoming)].filter(
        (key): key is string => key !== null
    );
    const main = mainKeys.find(isSafeKey) ?? mainKeys[0];
    if (main && getMainKey(merged) !== main) {
        changes[ATTACHMENTS_KEY_ATTRIBUTE] = main;
    }
    // A merge alone doesn't keep a key that is the only one, so that vaults from
    // before this stay as they are until an attachment is added
    const safeMainKeys = mainKeys.filter(isSafeKey);
    if (new Set([...safeMainKeys, ...names.keys()]).size > 1) {
        safeMainKeys.forEach((key) => {
            if (!names.has(key)) names.set(key, newKeptKeyName(vaultID));
        });
    }
    names.forEach((name, key) => {
        if (!hasOwn(merged, name) || merged[name] !== key) changes[name] = key;
    });
    return changes;
}
