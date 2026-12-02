import { Vault } from "../../core/Vault.js";
import { VaultFormatA } from "../VaultFormatA.js";
import { Flattener } from "./Flattener.js";
import { InigoCommand as Inigo, extractCommandComponents } from "./tools.js";
import { decodeStringValue, isEncoded } from "../../tools/encoding.js";
import { FormatAEntry, FormatAGroup, History } from "../../types.js";

/*
 * Comparing and merging Format A histories (B-861).
 *
 * A history is a list of changes: a change is the commands up to and including its pad, and the
 * pad's ID names the change. Devices that sync in different orders end up with the same changes
 * in different places, so the merge doesn't look for one point where the two histories split.
 * It keeps the base exactly as it is (for saves and updates, the shared file) and adds only the
 * incoming changes whose IDs aren't in the base, by these rules:
 *
 * 1. Two histories can be compared only if they start with the same change. Flattening makes a
 *    new start, so a vault flattened at unlock remembers the IDs of the changes it replaced
 *    (only IDs, never values, and only in memory).
 * 2. They are the same only if they have the same IDs in the same order, repeats included.
 * 3. The base isn't changed; new changes are added after it, in the incoming order.
 * 4. A new value is added only if the incoming side's last change to that field is new, so an
 *    older value never replaces a newer one.
 * 5. Creating something that is there, or deleting something that is gone, is skipped.
 * 6. A deletion counts only if the item isn't in the incoming vault any more, and then removes
 *    every copy of it.
 * 7. A change to an item the base doesn't have: if the incoming side didn't see the base's
 *    deletion, the deletion wins. If it saw it and the item came back later, the item is kept.
 *    If the base deleted the item's group for good and never had the item (or never saw it
 *    moved there), the group comes back with only those items.
 * 8. Histories that can't be compared this way are merged as before.
 * 9. Shares, comments and changes that would have to be split are merged as before.
 * 10. It takes time in proportion to the histories' length.
 */

/** Thrown when two histories can't be merged by the rules above: they are then merged as before */
export class MergeFallback extends Error {}

const PAD_EXP = /^pad\s/;
const SHARE_EXP = /^\$[a-f0-9]{8}-/;
const PRESERVED_EXP = /^(cmm|fmt|aid)\s/;

/**
 * Written before the pad of a new change whose commands were all skipped, so the file keeps the
 * change's ID: Format A drops a pad that follows a pad, and without its ID the change would count as
 * new when it arrives again (review R-2, C-155). A comment, the one command every version loads as a
 * no-op. It is the comment "b861-skipped" as Inigo writes it.
 */
export const SKIPPED_CHANGE_MARKER = "cmm utf8+base64:Yjg2MS1za2lwcGVk";

interface FlattenedPart {
    /** The IDs of the changes the flattening replaced, in order and with repeats */
    replaced: Array<string>;
    /** The ID of the first change before flattening */
    firstPad: string | null;
    /** The length of the description that replaced them */
    prefixLength: number;
    /** The IDs in that description, to recognise it */
    prefixPads: Array<string>;
}

interface HistoryView {
    ids: Array<string>;
    firstPad: string | null;
    /** Where the history's own changes start (after a remembered flattened part) */
    start: number;
    flattened: FlattenedPart | null;
}

interface Change {
    lines: Array<string>;
    pad: string | null;
    padLine: string | null;
    last: number;
}

interface Command {
    op: string;
    args: Array<string>;
    line: string;
}

// Only in memory, never written to the file. A WeakMap, so it goes with the history
const flattenedParts = new WeakMap<History, FlattenedPart>();

const padID = (line: string): string => line.split(" ")[1];
const padsOf = (lines: Array<string>): Array<string> =>
    lines.filter((line) => PAD_EXP.test(line)).map(padID);
const endsWithoutPad = (history: History): boolean =>
    history.length > 0 && !PAD_EXP.test(history[history.length - 1]);

function fallback(reason: string): never {
    throw new MergeFallback(`Format A merge: ${reason}`);
}

/**
 * Remember which changes flattening replaced (rule 1). Called by the Flattener after it has
 * replaced the start of `history`; `original` is the history before that.
 */
export function rememberFlattening(
    history: History,
    original: Array<string>,
    replacedLines: number
): void {
    // A change that the cut falls into counts as replaced: its first commands are in the description
    let end = replacedLines;
    if (!PAD_EXP.test(original[replacedLines - 1])) {
        while (end < original.length && !PAD_EXP.test(original[end])) end += 1;
        if (end >= original.length) return;
        end += 1;
    }
    const kept = original.slice(end);
    const prefixLength = history.length - kept.length;
    if (prefixLength < 0) return;
    for (let i = 0; i < kept.length; i += 1) {
        if (history[prefixLength + i] !== kept[i]) return;
    }
    flattenedParts.set(history, {
        replaced: padsOf(original.slice(0, end)),
        firstPad: padsOf(original)[0] ?? null,
        prefixLength,
        prefixPads: padsOf(history.slice(0, prefixLength))
    });
}

/** The change IDs of a history, in order. A remembered flattened part stands for the changes it replaced */
function viewOf(history: History): HistoryView {
    const part = flattenedParts.get(history);
    if (part) {
        // The same array can be emptied and refilled: use the memory only while it still describes it
        let matches = history.length >= part.prefixLength;
        let k = 0;
        for (let i = 0; matches && i < part.prefixLength; i += 1) {
            if (PAD_EXP.test(history[i]) && padID(history[i]) !== part.prefixPads[k++]) {
                matches = false;
            }
        }
        if (matches && k === part.prefixPads.length) {
            return {
                ids: [...part.replaced, ...padsOf(history.slice(part.prefixLength))],
                firstPad: part.firstPad,
                start: part.prefixLength,
                flattened: part
            };
        }
        flattenedParts.delete(history);
    }
    const ids = padsOf(history);
    return { ids, firstPad: ids[0] ?? null, start: 0, flattened: null };
}

function sameChanges(a: HistoryView, b: HistoryView): boolean {
    return a.ids.length === b.ids.length && a.ids.every((id, i) => id === b.ids[i]);
}

/**
 * Whether two histories differ (rule 2). Histories that can't be compared by their change IDs
 * use `previousDiffer`.
 */
export function historiesDiffer(
    historyA: History,
    historyB: History,
    previousDiffer: (a: History, b: History) => boolean
): boolean {
    const a = viewOf(historyA);
    const b = viewOf(historyB);
    if (
        a.firstPad === null ||
        a.firstPad !== b.firstPad ||
        endsWithoutPad(historyA) ||
        endsWithoutPad(historyB)
    ) {
        return previousDiffer(historyA, historyB);
    }
    return !sameChanges(a, b);
}

/**
 * The history that save() writes when it found no difference with the file. If the vault was
 * flattened at unlock and the file holds exactly the same changes, the file's own history is
 * written back: writing the flattened one would give the file a new start, and the other devices
 * could then only merge with it as before (rule 8). Once the file is longer than
 * `Flattener.KEEP_UNFLATTENED_MAX_LINES`, the flattened history is written, so files don't grow
 * without limit and old values leave them.
 */
export function historyToWrite(local: History, file: History | null): History {
    if (!file || flattenedParts.has(file)) return local;
    const l = viewOf(local);
    if (!l.flattened) return local;
    const f = viewOf(file);
    if (
        l.firstPad === null ||
        l.firstPad !== f.firstPad ||
        endsWithoutPad(local) ||
        endsWithoutPad(file) ||
        !sameChanges(l, f)
    ) {
        return local;
    }
    if (file.length > Flattener.KEEP_UNFLATTENED_MAX_LINES) return local;
    return file;
}

function changesOf(history: History): Array<Change> {
    const changes: Array<Change> = [];
    let first = 0;
    for (let i = 0; i < history.length; i += 1) {
        if (PAD_EXP.test(history[i])) {
            changes.push({
                lines: history.slice(first, i),
                pad: padID(history[i]),
                padLine: history[i],
                last: i
            });
            first = i + 1;
        }
    }
    if (first < history.length) {
        changes.push({
            lines: history.slice(first),
            pad: null,
            padLine: null,
            last: history.length - 1
        });
    }
    return changes;
}

const decode = (value: string): string => (isEncoded(value) ? decodeStringValue(value) : value);

function parseCommand(line: string): Command {
    const args = extractCommandComponents(line);
    const op = args.shift()!.toLowerCase();
    return { op, args, line };
}

/** The field a command changes (rule 4), or null for creating and deleting items */
function fieldOf(command: Command): string | null {
    const [id, name] = command.args;
    switch (command.op) {
        case "sep":
        case "sem":
        case "dep":
        case "dem":
            return `e ${id} p ${decode(name)}`;
        case "sea":
        case "dea":
            return `e ${id} a ${decode(name)}`;
        case "men":
            return `e ${id} parent`;
        case "tgr":
            return `g ${id} title`;
        case "sga":
        case "dga":
            return `g ${id} a ${decode(name)}`;
        case "mgr":
            return `g ${id} parent`;
        case "saa":
        case "daa":
            return `v ${decode(id)}`;
        default:
            return null;
    }
}

const ENTRY_ARGUMENT: { [op: string]: number } = {
    cen: 1,
    den: 0,
    sep: 0,
    sem: 0,
    dep: 0,
    dem: 0,
    sea: 0,
    dea: 0,
    men: 0
};
const entryOf = (command: Command): string | null =>
    command.op in ENTRY_ARGUMENT ? command.args[ENTRY_ARGUMENT[command.op]] : null;

/** The same command with its first ID arguments replaced (IDs are never encoded or quoted) */
function withIDs(line: string, ids: Array<string>): string {
    const parts = line.split(" ");
    ids.forEach((id, i) => (parts[i + 1] = id));
    return parts.join(" ");
}

/**
 * The ID of a group brought back by rule 7, made from the old one (each hex digit + 1). Every
 * device makes the same one, and older versions don't drop its commands as changes to the
 * deleted group.
 */
const broughtBackID = (id: string): string =>
    id.replace(/[0-9a-f]/gi, (c) => ((parseInt(c, 16) + 1) % 16).toString(16));

const hasOwnKey = (object: object | undefined, key: string): boolean =>
    !!object && Object.prototype.hasOwnProperty.call(object, key);

/**
 * Merge `incoming` into `base` by the rules above. Throws `MergeFallback` when the histories have
 * to be merged as before. Doesn't check for a common base: the caller does that first.
 */
export function mergeHistories(base: History, incoming: History): Vault {
    const vb = viewOf(base);
    const vi = viewOf(incoming);
    // Rule 1
    if (vb.firstPad === null || vb.firstPad !== vi.firstPad)
        fallback("the histories start differently");
    const baseIDs = new Set(vb.ids);
    if (vi.flattened && vi.flattened.replaced.some((id) => !baseIDs.has(id))) {
        fallback("the base lacks a change that the incoming side flattened");
    }
    // Rule 9
    if (incoming.some((line) => SHARE_EXP.test(line))) fallback("shares");
    const incChanges = changesOf(incoming);
    const fresh: Array<number> = [];
    incChanges.forEach((change, i) => {
        if (change.last < vi.start) return; // the remembered part: all in the base (checked above)
        if (change.pad === null) fallback("a change without a pad");
        if (!baseIDs.has(change.pad)) fresh.push(i);
    });
    const freshSet = new Set(fresh);
    const preserved = (line: string) => line !== SKIPPED_CHANGE_MARKER && PRESERVED_EXP.test(line);
    if (fresh.some((i) => incChanges[i].lines.some(preserved))) {
        fallback("a comment or format command in a new change");
    }

    // Rule 3: replay the base as it is
    const merged = new Vault(VaultFormatA);
    const format = merged.format as VaultFormatA;
    format.erase();
    format.execute([...base]);
    if (format.history.length !== base.length) fallback("replaying the base changed it");
    if (fresh.length === 0) return finish(merged, vb);

    const commands = incChanges.map((change) => change.lines.map(parseCommand));
    const lastChangeTo = new Map<string, number>();
    commands.forEach((list, i) =>
        list.forEach((command) => {
            const field = fieldOf(command);
            if (field) lastChangeTo.set(field, i);
        })
    );
    const incIDs = new Set(vi.ids);
    const incChangeAt = new Map<string, number>();
    incChanges.forEach((change, i) => change.pad && incChangeAt.set(change.pad, i));
    const incCreatedAt = new Map<string, number>();
    commands.forEach((list, i) =>
        list.forEach((command) => command.op === "cen" && incCreatedAt.set(command.args[1], i))
    );
    const incVault = Vault.createFromHistory(incoming, VaultFormatA);
    const incFormat = incVault.format as VaultFormatA;
    const incEntries = new Set(incFormat.getAllEntries().map((entry) => entry.id));
    const incEntryParent = new Map<string, string>();
    for (const entry of incFormat.getAllEntries()) {
        if (!incEntryParent.has(entry.id)) incEntryParent.set(entry.id, entry.parentID);
    }
    const incGroups = new Map<string, FormatAGroup>();
    for (const group of incFormat.getAllGroups()) {
        if (!incGroups.has(group.id)) incGroups.set(group.id, group);
    }

    // The base's last deletion, creation and placing of each item
    const baseDeletedEntry = new Map<string, string>();
    const baseDeletedGroup = new Map<string, string>();
    const baseCreated = new Map<string, { pad: string | null; flattened: boolean }>();
    const basePlaced = new Map<string, { pad: string | null; flattened: boolean; group: string }>();
    for (const change of changesOf(base)) {
        const flattened = change.last < vb.start;
        for (const line of change.lines) {
            const [op, a, b] = line.split(" ");
            if (op === "den" && change.pad && !flattened) baseDeletedEntry.set(a, change.pad);
            else if (op === "dgr" && change.pad && !flattened) baseDeletedGroup.set(a, change.pad);
            else if (op === "cen" || op === "cgr")
                baseCreated.set(b, { pad: change.pad, flattened });
            if (op === "cen") basePlaced.set(b, { pad: change.pad, flattened, group: a });
            else if (op === "men") basePlaced.set(a, { pad: change.pad, flattened, group: b });
        }
    }
    const incomingHadBaseStart =
        !vb.flattened || vb.flattened.replaced.every((id) => incIDs.has(id));
    /** An item in the base that the incoming side never had */
    const unknownToIncoming = (id: string): boolean => {
        const created = baseCreated.get(id);
        if (!created) return false;
        if (created.flattened) {
            if (incomingHadBaseStart) return false;
            fallback("can't tell whether the incoming side had an item from the flattened part");
        }
        return !incIDs.has(created.pad!);
    };
    /** An entry the base put into this group with a change the incoming side never had */
    const placedUnseen = (entry: FormatAEntry, group: FormatAGroup): boolean => {
        const placed = basePlaced.get(entry.id);
        return (
            !!placed && placed.group === group.id && !placed.flattened && !incIDs.has(placed.pad!)
        );
    };
    const baseParent = new Map<string, string>();
    for (const group of format.getAllGroups()) {
        if (!baseParent.has(group.id)) baseParent.set(group.id, group.parentID);
    }

    const run = (line: string) => format._executeCommand(line);
    const hasEntry = (id: string) => !!format.findEntryByID(id);
    const hasGroup = (id: string) => id === "0" || !!format.findGroupByID(id);
    const broughtBack = new Map<string, string>();
    const groupNow = (id: string) => (id === "0" ? "0" : (broughtBack.get(id) ?? id));

    // Rule 7, third case: the base deleted the group for good, the incoming side put something in it
    function bringBackGroup(id: string): string {
        if (id === "0") return "0";
        const newID = broughtBackID(id);
        if (hasGroup(newID)) {
            broughtBack.set(id, newID);
            return newID;
        }
        if (!baseDeletedGroup.has(id)) fallback("a missing group that the base never deleted");
        const source = incGroups.get(id);
        if (!source) fallback("the incoming side doesn't have the group either");
        let parent = groupNow(source.parentID);
        if (!hasGroup(parent)) parent = bringBackGroup(source.parentID);
        run(
            Inigo.create(Inigo.Command.CreateGroup)
                .addArgument(parent)
                .addArgument(newID)
                .generateCommand()
        );
        run(
            Inigo.create(Inigo.Command.SetGroupTitle)
                .addArgument(newID)
                .addArgument(source.title)
                .generateCommand()
        );
        for (const [key, value] of Object.entries(source.attributes || {})) {
            run(
                Inigo.create(Inigo.Command.SetGroupAttribute)
                    .addArgument(newID)
                    .addArgument(key)
                    .addArgument(value)
                    .generateCommand()
            );
        }
        broughtBack.set(id, newID);
        return newID;
    }

    // Rule 7, second case: the incoming side saw the base's deletion, and the entry came back after it.
    // Its changes since then are in the base already, so rule 4 doesn't apply to them; every other
    // check does (B-861, security review F-1)
    function addCameBack(entryID: string, before: number) {
        const deletion = baseDeletedEntry.get(entryID);
        if (!deletion || !incIDs.has(deletion)) return;
        const created = incCreatedAt.get(entryID);
        const deleted = incChangeAt.get(deletion);
        if (created === undefined || deleted === undefined || created < deleted) return;
        for (let j = created; j < before; j += 1) {
            const list = commands[j];
            if (!list.some((command) => entryOf(command) === entryID)) continue;
            if (list.some((command) => entryOf(command) !== entryID)) {
                fallback("a change that brought an entry back also changes other items");
            }
            for (const command of list) apply(command, j, true);
            run(incChanges[j].padLine!);
        }
    }

    // Rule 6 for a group: every copy goes, but what the incoming side never had stays (rule 7), and so
    // does what the incoming vault still has somewhere else (rule 6 for the items in it; review R-1)
    function deleteGroup(id: string) {
        const unknownIn = (entry: FormatAEntry, group: FormatAGroup) =>
            unknownToIncoming(entry.id) || placedUnseen(entry, group) || incEntries.has(entry.id);
        const hasUnknown = (group: FormatAGroup): boolean =>
            unknownToIncoming(group.id) ||
            (group.id !== id && incGroups.has(group.id)) ||
            (group.entries || []).some((entry) => unknownIn(entry, group)) ||
            (group.groups || []).some(hasUnknown);
        const node = format.findGroupByID(id)!;
        if (!hasUnknown(node)) {
            while (hasGroup(id)) run(`dgr ${id}`);
            return;
        }
        const prune = (group: FormatAGroup) => {
            for (const child of [...(group.groups || [])]) {
                if (hasUnknown(child)) prune(child);
                else while (hasGroup(child.id)) run(`dgr ${child.id}`);
            }
            for (const entry of [...(group.entries || [])]) {
                if (!unknownIn(entry, group)) while (hasEntry(entry.id)) run(`den ${entry.id}`);
            }
        };
        prune(node);
        const parent = baseParent.get(id);
        if (
            parent !== undefined &&
            format.findGroupByID(id)!.parentID !== parent &&
            hasGroup(parent)
        ) {
            run(`mgr ${id} ${parent}`);
        }
    }

    /**
     * Add one incoming command, from change `index`, by the rules. `replay` is for the changes of
     * an entry that came back (rule 7), which skip rule 4.
     * @returns "kept" if rule 4 kept the base's value, otherwise "done"
     */
    function apply(command: Command, index: number, replay: boolean): "done" | "kept" {
        if (command.line === SKIPPED_CHANGE_MARKER) return "done";
        const [a, b] = command.args;
        switch (command.op) {
            case "cen": {
                if (hasEntry(b)) return "done"; // rule 5
                let group = groupNow(a);
                if (!hasGroup(group)) {
                    // Nothing to bring back if the incoming side deleted the entry later itself
                    if (!incEntries.has(b)) return "done";
                    // If the incoming side moved it out of the group later, create it where it is now
                    const now = groupNow(incEntryParent.get(b)!);
                    group = !incGroups.has(a) && hasGroup(now) ? now : bringBackGroup(a);
                }
                run(withIDs(command.line, [group, b]));
                return "done";
            }
            case "cgr": {
                if (hasGroup(b) || (broughtBack.has(b) && hasGroup(broughtBackID(b))))
                    return "done"; // rule 5
                let parent = groupNow(a);
                if (!hasGroup(parent)) {
                    if (!incGroups.has(b)) return "done"; // the incoming side deleted it later itself
                    parent = bringBackGroup(a);
                }
                run(withIDs(command.line, [parent, b]));
                return "done";
            }
            case "den": {
                // Rules 5 and 6
                if (incEntries.has(a) || !hasEntry(a)) return "done";
                while (hasEntry(a)) run(command.line);
                return "done";
            }
            case "dgr": {
                const group = groupNow(a);
                if (incGroups.has(a) || !hasGroup(group)) return "done"; // rules 5 and 6
                deleteGroup(group);
                return "done";
            }
        }
        const field = fieldOf(command);
        if (!field) fallback(`command ${command.op} in a new change`);
        // Rule 4
        if (!replay && !freshSet.has(lastChangeTo.get(field)!)) return "kept";
        if (field.startsWith("v ")) {
            if (command.op === "daa" && !hasOwnKey(format.getVaultAttributes(), decode(a))) {
                return "done";
            }
            run(command.line);
            return "done";
        }
        if (field.startsWith("e ")) {
            const entry = format.findEntryByID(a);
            if (!entry) return "done"; // the base deleted it, and the incoming side didn't see that
            if (
                (command.op === "dep" || command.op === "dem") &&
                !hasOwnKey(entry.properties, decode(b))
            ) {
                return "done";
            }
            if (command.op === "dea" && !hasOwnKey(entry.attributes, decode(b))) return "done";
            if (command.op === "men") {
                let group = groupNow(b);
                if (!hasGroup(group)) {
                    // Moved into a group the base deleted for good: bring it back, if this is
                    // where the entry stays on the incoming side
                    if (
                        !baseDeletedGroup.has(b) ||
                        !incGroups.has(b) ||
                        lastChangeTo.get(field) !== index ||
                        incEntryParent.get(a) !== b
                    ) {
                        return "done";
                    }
                    group = bringBackGroup(b);
                }
                run(withIDs(command.line, [a, group]));
                return "done";
            }
            run(command.line);
            return "done";
        }
        const group = groupNow(a);
        const target = group !== "0" && hasGroup(group) ? format.findGroupByID(group) : null;
        if (!target) return "done"; // the group was deleted
        if (command.op === "dga" && !hasOwnKey(target.attributes, decode(b))) return "done";
        if (command.op === "mgr") {
            const parent = groupNow(b);
            if (hasGroup(parent)) run(withIDs(command.line, [group, parent]));
            return "done";
        }
        run(withIDs(command.line, [group]));
        return "done";
    }

    for (const i of fresh) {
        const list = commands[i];
        for (const command of list) {
            const entryID = entryOf(command);
            if (entryID && command.op !== "cen" && !hasEntry(entryID)) addCameBack(entryID, i);
        }
        let applied = 0;
        let kept = 0;
        for (const command of list) {
            const result = apply(command, i, false);
            if (fieldOf(command)) {
                if (result === "kept") kept += 1;
                else applied += 1;
            }
        }
        if (applied && kept) fallback("rule 4 would split a change");
        // Format A skips a pad that follows a pad: if nothing ran, the marker keeps the change's ID
        if (PAD_EXP.test(format.history[format.history.length - 1])) run(SKIPPED_CHANGE_MARKER);
        run(incChanges[i].padLine!);
    }
    return finish(merged, vb);
}

function finish(merged: Vault, vb: HistoryView): Vault {
    // The base's remembered flattening stays true for a merge that keeps the base as it is
    if (vb.flattened) flattenedParts.set(merged.format.history, vb.flattened);
    return merged;
}
