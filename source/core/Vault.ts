import { ATTACHMENTS_KEY_ATTRIBUTE } from "../tools/attachmentsKeys.js";
import { EventEmitter } from "eventemitter3";
import { getDefaultFormat } from "../io/formatRouter.js";
import { findGroupsByTitle } from "../search/groups.js";
import { findEntriesByProperty } from "../search/entries.js";
import { Group } from "./Group.js";
import { Entry } from "./Entry.js";
import { VaultFormat } from "../io/VaultFormat.js";
import {
    DefaultGroupTitles,
    EntryID,
    EntryType,
    FormatAEntry,
    FormatAGroup,
    FormatBEntry,
    FormatBGroup,
    GroupID,
    History
} from "../types.js";
import { hasOwn } from "../tools/object.js";

export interface VaultDefaultsOptions {
    /**
     * Vault format override
     */
    format?: any;
    /**
     * Titles for the default groups, eg. translated
     */
    groupTitles?: DefaultGroupTitles;
}

function getGroupTitle(title: string | undefined, fallback: string): string {
    return typeof title === "string" && title.trim().length > 0 ? title.trim() : fallback;
}

/**
 * Vault class - Contains Groups and Entrys
 * @augments EventEmitter
 * @memberof module:Buttercup
 */
export class Vault extends EventEmitter {
    static Attribute = Object.freeze({
        AttachmentsKey: ATTACHMENTS_KEY_ATTRIBUTE
    });

    /**
     * Create a new archive instance from a list of commands (history)
     * @param history The command list
     * @param format Optional vault format override
     * @returns The vault instance
     * @static
     * @memberof Vault
     */
    static createFromHistory(history: History, format: any = getDefaultFormat()): Vault {
        const vault = new Vault(format);
        vault.format.initialise();
        vault.format.erase();
        vault.format.execute(history);
        vault.format.dirty = false;
        if (!vault.id) {
            vault.format.generateID();
        }
        return vault;
    }

    /**
     * Create a Vault with the default template: a "General" group and a
     * "Trash" group
     * @param formatOrOptions Optional vault format override, or options:
     *  `format` and `groupTitles` (eg. translated group titles)
     * @returns The new vault
     * @memberof Vault
     * @static
     * @example
     *  Vault.createWithDefaults({ groupTitles: { general: "Allgemein", trash: "Papierkorb" } });
     */
    static createWithDefaults(
        formatOrOptions: any | VaultDefaultsOptions = getDefaultFormat()
    ): Vault {
        // Format classes are functions; anything else is an options object
        const { format = getDefaultFormat(), groupTitles = {} }: VaultDefaultsOptions =
            typeof formatOrOptions === "function"
                ? { format: formatOrOptions }
                : formatOrOptions || {};
        const vault = new Vault(format);
        vault.createGroup(getGroupTitle(groupTitles.general, "General"));
        vault
            .createGroup(getGroupTitle(groupTitles.trash, "Trash"))
            .setAttribute(Group.Attribute.Role, "trash");
        return vault;
    }

    // Entry and Group instances for the format's items. They're brought up to
    // date lazily (see _syncItems): a change only marks them stale, so a burst
    // of property writes (an import) doesn't rescan the whole vault each time.
    __entries: Array<Entry> = [];

    __groups: Array<Group> = [];

    __itemsStale: boolean = false;

    // Set by _updateFormat(), called from the constructor
    _format!: VaultFormat;

    _onCommandExec!: () => void;

    _tagMap: Map<string, Array<EntryID>> = new Map();

    // The tag map is rebuilt when it's next read, not on every change: reading
    // every entry's tags after each property write made large imports O(n^2)
    _tagMapStale: boolean = true;

    /**
     * The vault format
     * @readonly
     * @memberof Vault
     */
    get format(): any {
        return this._format;
    }

    /**
     * The ID of the Vault
     * @readonly
     * @memberof Vault
     */
    get id(): string {
        return this.format.getVaultID();
    }

    /**
     * Whether the Vault is in read-only mode
     *  or not
     * @readonly
     * @memberof Vault
     */
    get readOnly(): boolean {
        return this.format.readOnly;
    }

    /**
     * Create a new Vault instance
     * @param format Optional vault format specification.
     *  Will use the default system format (recommended) if not
     *  specified.
     */
    constructor(format: any = getDefaultFormat()) {
        super();
        // Setup format
        if (format instanceof VaultFormat) {
            this._updateFormat(format);
        } else {
            const Format = format;
            this._updateFormat(new Format());
            this.format.initialise();
        }
        // Create groups and entries
        this._rebuild();
    }

    /**
     * Create a new group
     * @param title The title for the group
     * @returns The newly created group
     * @memberof Vault
     */
    createGroup(title: string): Group {
        const group = Group.createNew(this);
        if (title) {
            group.setTitle(title);
        }
        return group;
    }

    /**
     * Delete an attribute
     * @param attribute The name of the attribute to delete
     * @returns Self
     * @memberof Vault
     */
    deleteAttribute(attribute: string): this {
        this.format.deleteVaultAttribute(attribute);
        return this;
    }

    /**
     * Remove all entries and groups from the trash (permanent)
     * - does nothing if no trash group
     * @returns Self
     * @memberof Vault
     */
    emptyTrash(): this {
        const trash = this.getTrashGroup();
        if (!trash) return this;
        trash.getGroups().forEach((group) => {
            group.delete(/* skip trash */ true);
        });
        trash.getEntries().forEach((entry) => {
            entry.delete(/* skip trash */ true);
        });
        return this;
    }

    /**
     * Find an entry by its ID
     * @param id The ID to search for
     * @returns Null if not found, or the Entry instance
     * @memberof Vault
     */
    findEntryByID(id: EntryID): null | Entry {
        return this._entries.find((entry) => entry.id === id) || null;
    }

    /**
     * Find all entries that match a certain property
     * @param property The property to search with
     * @param value The value to search for
     * @returns An array of found extries
     * @memberof Vault
     */
    findEntriesByProperty(property: string | RegExp, value: string | RegExp): Array<Entry> {
        return findEntriesByProperty(this._entries, property, value);
    }

    /**
     * Find entries whose password has expired, outside of Trash
     * @param at The time to check at, as a UTC timestamp in milliseconds.
     *  Defaults to now. Pass a later time to find passwords that expire soon.
     * @returns An array of entries
     * @see Entry.setPasswordExpiry
     */
    findEntriesByExpiredPassword(at: number = Date.now()): Array<Entry> {
        return this.getAllEntries().filter(
            (entry) => entry.hasExpiredPassword(at) && !entry.isInTrash()
        );
    }

    /**
     * Find entries that link to an entry, outside of Trash: entries that
     * sign in with it ({@link Entry.setLoginEntry}) or have fields linked to
     * its fields ({@link Entry.linkProperty}). Useful for warning before the
     * entry is deleted.
     * @param entry The linked entry
     * @returns An array of entries
     */
    findEntriesLinkingTo(entry: Entry): Array<Entry> {
        return this.getAllEntries().filter((other) => {
            if (other.id === entry.id || other.isInTrash()) return false;
            const login = other.getLoginEntryLink();
            if (login && login.entryID === entry.id) return true;
            return Object.keys(other.getAttribute()).some((attribute) => {
                if (attribute.indexOf(Entry.Attributes.PropertyLinkPrefix) !== 0) return false;
                const link = other.getPropertyLink(
                    attribute.slice(Entry.Attributes.PropertyLinkPrefix.length)
                );
                return !!link && link.entryID === entry.id;
            });
        });
    }

    /**
     * Find entries that sign in with an entry, outside of Trash
     * @param entry The entry used to sign in, eg. a Google account entry
     * @returns An array of entries
     * @see Entry.setLoginEntry
     */
    findEntriesUsingLogin(entry: Entry): Array<Entry> {
        return this.getAllEntries().filter((other) => {
            const link = other.getLoginEntryLink();
            return !!link && link.entryID === entry.id && !other.isInTrash();
        });
    }

    /**
     * Find entries of a certain type (eg. logins, credit cards). Entries
     * without a type set are logins.
     * @param type The entry type
     * @returns An array of entries
     */
    findEntriesByType(type: EntryType): Array<Entry> {
        return this._entries.filter((entry) => entry.getType() === type);
    }

    /**
     * Find entries by a certain tag
     * @param tag The case-insensitive tag name
     * @param exact Whether to match exact tag names or use partial
     *  matching. Default is true (exact).
     * @returns An array of entries
     */
    findEntriesByTag(tag: string, exact: boolean = true): Array<Entry> {
        const tagLower = tag.toLowerCase();
        if (!exact) {
            const entryIDs = new Set<string>();
            for (const [currentTag, currentIDs] of this._getTagMap().entries()) {
                if (currentTag.toLowerCase().indexOf(tagLower) === 0) {
                    for (const id of currentIDs) {
                        entryIDs.add(id);
                    }
                }
            }
            return [...entryIDs].map((id) => this.findEntryByID(id)!);
        }
        const tagMap = this._getTagMap();
        const entryIDs = tagMap.has(tagLower) ? tagMap.get(tagLower)! : [];
        return entryIDs.map((id) => this.findEntryByID(id)!);
    }

    /**
     * Find a group by its ID
     * @param id The group ID to search for
     * @returns The group or null if not found
     * @memberof Vault
     */
    findGroupByID(id: GroupID): null | Group {
        return this._groups.find((group) => group.id === id) || null;
    }

    /**
     * Find groups by their title
     * @param title The group title
     * @returns An array of groups
     * @memberof Vault
     */
    findGroupsByTitle(title: string | RegExp): Array<Group> {
        return findGroupsByTitle(this._groups, title);
    }

    /**
     * Get all entries in the vault, including those in Trash
     * @returns An array of entry instances
     * @see Group.getAllEntries
     * @memberof Vault
     */
    getAllEntries(): Array<Entry> {
        return [...this._entries];
    }

    /**
     * Get all groups in the vault, including Trash and the groups in it
     * @returns An array of group instances
     * @see Group.getAllGroups
     * @memberof Vault
     */
    getAllGroups(): Array<Group> {
        return [...this._groups];
    }

    /**
     * Get the entry types used in the vault, eg. for offering filters
     * alongside tags. Like `getAllTags`, this includes entries in Trash.
     * @returns An array of entry types, in `EntryType` order
     */
    getAllEntryTypes(): Array<EntryType> {
        const used = new Set(this._entries.map((entry) => entry.getType()));
        return Object.values(EntryType).filter((type) => used.has(type));
    }

    /**
     * Get all registered entry tags
     * @returns An array of tag strings
     */
    getAllTags(): Array<string> {
        return [...this._getTagMap().keys()];
    }

    /**
     * Get the value of an attribute
     * @param attributeName The attribute to get
     * @returns The value of the attribute or undefined if not
     *  set. Returns an object if no attribute name is given.
     * @memberof Vault
     */
    getAttribute(attributeName?: string): undefined | string | Object {
        const attributes = this.format.getVaultAttributes();
        if (!attributeName) {
            return Object.assign({}, attributes);
        }
        if (hasOwn(attributes, attributeName)) {
            return attributes[attributeName];
        }
        return undefined;
    }

    /**
     * Get the top-level groups in the vault
     * @memberof Vault
     */
    getGroups(): Array<Group> {
        return this._groups.filter((group) => group.getParentGroup() === null);
    }

    /**
     * Get the trash group
     * @returns The trash group or null if it doesn't
     *  exist
     * @memberof Vault
     */
    getTrashGroup(): Group | null {
        const trashGroup = this.getGroups().find((group) => group.isTrash());
        return trashGroup || null;
    }

    /**
     * Set an attribute on the vault
     * @param attribute The attribute to set
     * @param value The value to set for the attribute
     * @returns Self
     * @memberof Vault
     */
    setAttribute(attribute: string, value: string): this {
        this.format.setVaultAttribute(attribute, value);
        return this;
    }

    /**
     * Refresh the stored copies of linked property values, so that apps
     * without link support see current values
     */
    _updatePropertyLinkCopies() {
        this._entries.forEach((entry) => entry._updatePropertyLinkCopies());
    }

    get _entries(): Array<Entry> {
        this._syncItems();
        return this.__entries;
    }

    set _entries(entries: Array<Entry>) {
        this.__entries = entries;
    }

    get _groups(): Array<Group> {
        this._syncItems();
        return this.__groups;
    }

    set _groups(groups: Array<Group>) {
        this.__groups = groups;
    }

    _getTagMap(): Map<string, Array<EntryID>> {
        if (this._tagMapStale) {
            this._rebuildTags();
        }
        return this._tagMap;
    }

    // Runs after every change: only marks the items and tags stale. Rebuilding
    // them here (with a lookup per item) made each change O(n^2) and a large
    // import O(n^3)
    _rebuild(clear: boolean = false) {
        if (clear) {
            this.__groups = [];
            this.__entries = [];
        }
        this.__itemsStale = true;
        this._tagMapStale = true;
    }

    // Add Entry/Group instances for items the format has gained
    _syncItems() {
        if (!this.__itemsStale) return;
        this.__itemsStale = false;
        const groupIDs = new Set(this.__groups.map((group) => group.id));
        this.format.getAllGroups().forEach((rawGroup: FormatAGroup | FormatBGroup) => {
            const id = this.format.getItemID(rawGroup);
            if (!groupIDs.has(id)) {
                groupIDs.add(id);
                this.__groups.push(new Group(this, rawGroup));
            }
        });
        const entryIDs = new Set(this.__entries.map((entry) => entry.id));
        this.format.getAllEntries().forEach((rawEntry: FormatAEntry | FormatBEntry) => {
            const id = this.format.getItemID(rawEntry);
            if (!entryIDs.has(id)) {
                entryIDs.add(id);
                this.__entries.push(new Entry(this, rawEntry));
            }
        });
    }

    _rebuildTags() {
        this._tagMap = new Map();
        this.getAllEntries().forEach((entry) => {
            const tags = entry.getTags();
            for (const tag of tags) {
                const tagLower = tag.toLowerCase();
                const existingIDs = this._tagMap.has(tagLower)
                    ? [...this._tagMap.get(tagLower)!]
                    : [];
                if (!existingIDs.includes(entry.id)) {
                    existingIDs.push(entry.id);
                }
                this._tagMap.set(tagLower, existingIDs);
            }
        });
        this._tagMapStale = false;
    }

    /**
     * Update the format reference
     * @param format The new format instance
     * @memberof Vault
     * @protected
     */
    _updateFormat(format: any) {
        if (this._format) {
            this._format.removeAllListeners();
        }
        this._format = format;
        // Drop items the new format no longer contains (eg. permanently
        // deleted on another device and removed by a merge) - otherwise they
        // keep a null reference and break anything reading them
        this._groups = this._groups.filter((group) => !!format.findGroupByID(group.id));
        this._entries = this._entries.filter((entry) => !!format.findEntryByID(entry.id));
        this._groups.forEach((group) => {
            group._updateRefs();
        });
        this._entries.forEach((entry) => {
            entry._updateRefs();
        });
        this._rebuild();
        this.format.on("commandsExecuted", () => {
            this._rebuild();
            this.emit("vaultUpdated");
        });
        this.format.on("erased", () => {
            this._rebuild(/* clear all: */ true);
            this.emit("vaultUpdated");
        });
    }
}
