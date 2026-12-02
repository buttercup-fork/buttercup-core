import { expect } from "chai";
import {
    Credentials,
    MemoryDatasource,
    Vault,
    VaultFormatA,
    VaultFormatID,
    VaultManager,
    VaultSource,
    setDefaultFormat
} from "../../dist/node/index.js";
import { Flattener } from "../../dist/node/io/formatA/Flattener.js";
import {
    MergeFallback,
    SKIPPED_CHANGE_MARKER,
    mergeHistories
} from "../../dist/node/io/formatA/historyMerge.js";
import { InigoCommand } from "../../dist/node/io/formatA/tools.js";

// How Format A merges two histories (B-861). Devices sync in different orders, so two histories can
// share changes in different places. The merge keeps the base (on save and update: the shared file)
// exactly as it is, and adds only the incoming changes the base doesn't have yet.
//
// "Fault" tests failed before this change. "Rule" tests describe what the merge must keep doing; each
// one fails if its rule is taken out.

const H = (...parts) => Object.assign(parts.flat(Infinity), { format: VaultFormatID.A });
const open = (history) => Vault.createFromHistory(H(history), VaultFormatA);
const merge = (base, incoming) =>
    H(VaultFormatA.vaultFromMergedHistories(H(base), H(incoming)).format.history);
/** The lines that fn's edits add to a history */
function edit(history, fn) {
    const vault = open(history);
    fn(vault);
    return vault.format.history.slice(history.length);
}
const idIn = (lines, command) => lines.find((line) => line.startsWith(`${command} `)).split(" ")[2];
const entryIn = (history, id) => open(history).findEntryByID(id);
const password = (history, id) => entryIn(history, id)?.getProperty("password");
const padsOf = (history) =>
    history.filter((line) => line.startsWith("pad ")).map((line) => line.split(" ")[1]);

/** A device at format level: what VaultSource's unlock, update and save do with the shared file */
class Device {
    constructor(file) {
        this.vault = open(file);
        this.vault.format.optimise();
    }
    update(file) {
        if (VaultFormatA.historiesDiffer(this.vault.format.history, H(file))) {
            this.vault._updateFormat(
                VaultFormatA.vaultFromMergedHistories(H(file), this.vault.format.history).format
            );
        }
    }
    save(file) {
        this.update(file);
        return H([...this.vault.format.history]);
    }
    /** Merge a conflict copy, as mergeFromCredentials() does: the open vault is the base */
    mergeCopy(file) {
        this.vault._updateFormat(
            VaultFormatA.vaultFromMergedHistories(this.vault.format.history, H(file)).format
        );
    }
}

describe("Format A merge (B-861)", function () {
    let start, generalID, firstID;

    beforeEach(function () {
        const vault = Vault.createWithDefaults(VaultFormatA);
        const general = vault.getGroups().find((group) => group.getTitle() === "General");
        const first = general.createEntry("first");
        first.setProperty("password", "p1");
        general.createEntry("keep").setProperty("password", "keep-pw");
        start = H([...vault.format.history]);
        generalID = general.id;
        firstID = first.id;
    });

    const addEntry = (history, title, groupID = generalID) =>
        edit(history, (vault) =>
            vault.findGroupByID(groupID).createEntry(title).setProperty("password", `${title}-pw`)
        );

    describe("faults that are fixed", function () {
        it("keeps a change that comes before a change both sides have", function () {
            // A device that only has "mine" merges a copy that has X, then "mine"
            const x = addEntry(start, "x");
            const mine = addEntry(start, "mine");
            const merged = merge(H(start, x), H(start, mine));
            const result = merge(H(start, mine), merged);
            expect(entryIn(result, idIn(x, "cen")), "x").to.not.be.null;
            expect(entryIn(result, idIn(mine, "cen")), "mine").to.not.be.null;
        });

        it("keeps an entry in a new subgroup when a later change is on both sides", function () {
            const outer = edit(start, (vault) => vault.createGroup("Outer"));
            const outerID = idIn(outer, "cgr");
            const base = H(start, outer);
            const inner = edit(base, (vault) =>
                vault
                    .findGroupByID(outerID)
                    .createGroup("Inner")
                    .createEntry("deep")
                    .setProperty("password", "deep-pw")
            );
            const shared = addEntry(base, "shared");
            const result = merge(H(base, shared), H(base, inner, shared));
            const deep = entryIn(result, idIn(inner, "cen"));
            expect(deep, "the entry in the subgroup").to.not.be.null;
            expect(deep.getProperty("password")).to.equal("deep-pw");
            expect(deep.getGroup().id).to.equal(idIn(inner, "cgr"));
        });

        it("doesn't put back an older password after two devices crossed", function () {
            // Devices 1 and 2 cross once, and device 3 opens device 2's result. Device 1 then sets a newer
            // password. Device 3 updates, then saves without an edit
            const d1 = new Device(start);
            const d2 = new Device(start);
            d1.vault.findGroupByID(generalID).createEntry("NEW-1");
            d2.vault.findEntryByID(firstID).setProperty("password", "OLDER");
            const from1 = d1.save(start);
            const from2 = d2.save(start); // read the file before device 1's save landed
            const both = d2.save(from1);
            const d3 = new Device(both);
            d1.update(from2);
            d1.vault.findEntryByID(firstID).setProperty("password", "NEWEST");
            const newest = d1.save(both);
            expect(password(newest, firstID), "before device 3").to.equal("NEWEST");
            d3.update(newest);
            const result = d3.save(newest);
            expect(password(result, firstID)).to.equal("NEWEST");
        });

        it("deletes a vault attribute that both sides deleted, without an error", function () {
            const attribute = edit(start, (vault) => vault.setAttribute("a", "1"));
            const base = H(start, attribute);
            const deleted1 = edit(base, (vault) => vault.deleteAttribute("a"));
            const deleted2 = edit(base, (vault) => vault.deleteAttribute("a"));
            const result = merge(H(base, deleted1), H(base, deleted2));
            expect(open(result).getAttribute("a")).to.be.undefined;
        });

        it("removes every copy of an entry that the other side deleted", function () {
            // The base holds the entry twice (a change that an older version added again), so one
            // deletion would leave a copy that shows up again
            const created = addEntry(start, "twice");
            const id = idIn(created, "cen");
            const base = H(start, created, created);
            expect(
                open(base)
                    .format.getAllEntries()
                    .filter((entry) => entry.id === id)
            ).to.have.lengthOf(2);
            const deleted = edit(H(start, created), (vault) =>
                vault.findEntryByID(id).delete(true)
            );
            const result = merge(base, H(start, created, deleted));
            expect(entryIn(result, id)).to.be.null;
        });

        it("brings back a group deleted for good, with only the entry the other side added to it (choice B)", function () {
            const group = edit(start, (vault) => vault.createGroup("G"));
            const groupID = idIn(group, "cgr");
            const base = H(start, group);
            const deletedGroup = edit(base, (vault) => {
                vault.findGroupByID(groupID).delete();
                vault.emptyTrash();
            });
            const added = addEntry(base, "new-in-G", groupID);
            const result = merge(H(base, deletedGroup), H(base, added));
            const entry = entryIn(result, idIn(added, "cen"));
            expect(entry, "the new entry").to.not.be.null;
            expect(entry.getProperty("password")).to.equal("new-in-G-pw");
            const back = entry.getGroup();
            expect(back.getTitle()).to.equal("G");
            expect(back.getEntries().map((e) => e.id)).to.deep.equal([entry.id]);
            expect(open(result).findGroupByID(groupID), "the deleted group's own ID").to.be.null;
        });

        describe("an entry moved into a group that the other side deleted for good (choice B)", function () {
            let base, deletedGroup, moved;

            beforeEach(function () {
                const group = edit(start, (vault) => vault.createGroup("G"));
                const groupID = idIn(group, "cgr");
                base = H(start, group);
                deletedGroup = edit(base, (vault) => {
                    vault.findGroupByID(groupID).delete();
                    vault.emptyTrash();
                });
                moved = edit(base, (vault) =>
                    vault.findEntryByID(firstID).moveToGroup(vault.findGroupByID(groupID))
                );
            });

            const check = (result) => {
                const entry = entryIn(result, firstID);
                expect(entry, "the moved entry").to.not.be.null;
                expect(entry.getProperty("password")).to.equal("p1");
                expect(entry.getGroup().getTitle()).to.equal("G");
                expect(
                    entry
                        .getGroup()
                        .getEntries()
                        .map((e) => e.id)
                ).to.deep.equal([firstID]);
            };

            it("keeps it when the deletion comes in", function () {
                check(merge(H(base, moved), H(base, deletedGroup)));
            });

            it("keeps it where the user put it when the move comes in", function () {
                check(merge(H(base, deletedGroup), H(base, moved)));
            });
        });
    });

    describe("faults found in the independent review (C-154)", function () {
        it("keeps an entry the incoming vault still has when the group it was in is deleted for good", function () {
            // Y adds E to G. Z sets E's password, unsaved. X, which never saw E, deletes G for good.
            // Y updates (G comes back with E, choice B) and saves. Z then merges that file
            const group = edit(start, (vault) => vault.createGroup("G"));
            const groupID = idIn(group, "cgr");
            const base = H(start, group);
            const y = new Device(base);
            const entry = y.vault.findGroupByID(groupID).createEntry("E");
            entry.setProperty("password", "p1");
            const fromY = y.save(base);
            const z = new Device(fromY);
            z.vault.findEntryByID(entry.id).setProperty("password", "p3-newest");
            const x = new Device(base);
            x.vault.findGroupByID(groupID).delete(true);
            const fromX = x.save(base);
            y.update(fromX);
            const both = y.save(fromX);
            expect(entryIn(both, entry.id), "after Y's save").to.not.be.null;
            z.mergeCopy(both);
            expect(z.vault.findEntryByID(entry.id), "after Z's merge").to.not.equal(null);
            expect(z.vault.findEntryByID(entry.id).getProperty("password")).to.equal("p3-newest");
        });

        it("keeps the ID of a change whose commands were all skipped, so an old copy can't bring it back", function () {
            // A sets "old", B sets "mid" without seeing it. A merges B's file (rule 4 keeps "mid") and
            // saves. B sets "newest", then merges the old conflict copy of A's first save
            const a = new Device(start);
            a.vault.findEntryByID(firstID).setProperty("password", "old");
            const fromA = a.save(start);
            const b = new Device(start);
            b.vault.findEntryByID(firstID).setProperty("password", "mid");
            const fromB = b.save(start);
            a.mergeCopy(fromB);
            const both = a.save(fromB);
            const oldIDs = padsOf(fromA).filter((id) => !padsOf(start).includes(id));
            expect(
                oldIDs.filter((id) => padsOf(both).includes(id)),
                "A's change IDs in the file"
            ).to.have.lengthOf(oldIDs.length);
            b.update(both);
            b.vault.findEntryByID(firstID).setProperty("password", "newest");
            const newest = b.save(both);
            b.mergeCopy(fromA);
            expect(b.vault.findEntryByID(firstID).getProperty("password")).to.equal("newest");
            expect(password(b.save(newest), firstID)).to.equal("newest");
        });

        it("doesn't bring back an entry deleted for good when its skipped creation arrives again", function () {
            // Y adds E to G and saves; W opens that. Y deletes E for good. X, which read the start,
            // deletes G for good and saves. Y saves onto X's file, then W saves
            const group = edit(start, (vault) => vault.createGroup("G"));
            const groupID = idIn(group, "cgr");
            const base = H(start, group);
            const y = new Device(base);
            const entry = y.vault.findGroupByID(groupID).createEntry("E");
            const entryID = entry.id;
            entry.setProperty("password", "p1");
            const fromY = y.save(base);
            const w = new Device(fromY);
            y.vault.findEntryByID(entryID).delete(true);
            const x = new Device(base);
            x.vault.findGroupByID(groupID).delete(true);
            const fromX = x.save(base);
            const deleted = y.save(fromX);
            expect(entryIn(deleted, entryID), "after Y's save").to.be.null;
            expect(entryIn(w.save(deleted), entryID), "after W's save").to.be.null;
        });

        it("marks a skipped change with the comment Inigo writes for b861-skipped", function () {
            const line = InigoCommand.create(InigoCommand.Command.Comment)
                .addArgument("b861-skipped")
                .generateCommand();
            expect(SKIPPED_CHANGE_MARKER).to.equal(line);
        });

        it("drops the skipped-change marker when flattening, and keeps other comments", function () {
            const comment = InigoCommand.create(InigoCommand.Command.Comment)
                .addArgument("a user's comment")
                .generateCommand();
            const vault = open(
                H(
                    start,
                    [SKIPPED_CHANGE_MARKER, "pad 0b861000-0000-4000-8000-000000000002"],
                    [comment]
                )
            );
            const note = vault.findGroupByID(generalID).createEntry("filler");
            for (
                let i = 0;
                vault.format.history.length < Flattener.FLATTENING_MIN_LINES + 100;
                i += 1
            ) {
                note.setProperty("notes", `n${i}`);
            }
            const before = vault.format.history.length;
            vault.format.optimise();
            expect(vault.format.history.length, "flattened").to.be.below(before);
            expect(vault.format.history).to.not.include(SKIPPED_CHANGE_MARKER);
            expect(vault.format.history).to.include(comment);
        });
    });

    describe("rules", function () {
        it("leaves the base as it is and adds the new changes after it", function () {
            const x = addEntry(start, "x");
            const y = addEntry(start, "y");
            const base = H(start, x);
            const result = merge(base, H(start, y));
            expect(result.slice(0, base.length)).to.deep.equal([...base]);
            expect(entryIn(result, idIn(y, "cen"))).to.not.be.null;
        });

        it("treats histories with the same changes in another order as different, and keeps the base's value (choice D)", function () {
            const a = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "A")
            );
            const b = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "B")
            );
            expect(VaultFormatA.historiesDiffer(H(start, a, b), H(start, b, a))).to.be.true;
            expect(password(merge(H(start, a, b), H(start, b, a)), firstID)).to.equal("B");
            expect(password(merge(H(start, b, a), H(start, a, b)), firstID)).to.equal("A");
        });

        it("counts a repeated change as a difference", function () {
            const a = addEntry(start, "a");
            expect(VaultFormatA.historiesDiffer(H(start, a), H(start, a, a))).to.be.true;
            expect(VaultFormatA.historiesDiffer(H(start, a), H(start, a))).to.be.false;
        });

        it("keeps the base's value when the incoming side's last change to it is already in the base", function () {
            // The incoming side changed the password (N), then got A from the base's device. The base has
            // A, then B: N is older than B, so it must not come back
            const a = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "A")
            );
            const b = edit(H(start, a), (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "B")
            );
            const n = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "N")
            );
            const other = addEntry(start, "other");
            const result = merge(H(start, a, b), H(start, n, a, other));
            expect(password(result, firstID)).to.equal("B");
            expect(entryIn(result, idIn(other, "cen")), "the new entry").to.not.be.null;
        });

        it("doesn't split a change that rule 4 would only partly add", function () {
            // One change sets the password (older than the base's) and the notes (new): it is merged as before
            const a = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "A")
            );
            const b = edit(H(start, a), (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "B")
            );
            const both = edit(start, (vault) => {
                const entry = vault.findEntryByID(firstID);
                entry.setProperty("password", "N");
                entry.setProperty("notes", "N");
            });
            const oneChange = both.filter(
                (line, i) => !line.startsWith("pad ") || i === both.length - 1
            );
            expect(oneChange.filter((line) => line.startsWith("pad "))).to.have.lengthOf(1);
            expect(() => mergeHistories(H(start, a, b), H(start, oneChange, a))).to.throw(
                MergeFallback
            );
        });

        it("adds a new value when the incoming side's last change to it is new", function () {
            const other = addEntry(start, "other");
            const n = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "N")
            );
            const result = merge(H(start, other), H(start, n));
            expect(password(result, firstID)).to.equal("N");
        });

        it("lets a deletion for good win over an edit made without seeing it (choice C)", function () {
            const deleted = edit(start, (vault) => vault.findEntryByID(firstID).delete(true));
            const edited = edit(start, (vault) =>
                vault.findEntryByID(firstID).setProperty("password", "unseen")
            );
            expect(
                entryIn(merge(H(start, deleted), H(start, edited)), firstID),
                "edit into a deletion"
            ).to.be.null;
            expect(
                entryIn(merge(H(start, edited), H(start, deleted)), firstID),
                "deletion into an edit"
            ).to.be.null;
        });

        it("doesn't count a deletion while the item is still in the incoming vault", function () {
            // The incoming side deleted one of two copies, so it still shows the entry
            const created = addEntry(start, "twice");
            const id = idIn(created, "cen");
            const twice = H(start, created, created);
            const deleteOne = edit(twice, (vault) => vault.findEntryByID(id).delete(true));
            expect(entryIn(H(twice, deleteOne), id), "still there on the incoming side").to.not.be
                .null;
            const other = addEntry(start, "other");
            const result = merge(H(twice, other), H(twice, deleteOne));
            expect(entryIn(result, id)).to.not.be.null;
        });

        it("keeps an entry that came back after a deletion, with its later changes", function () {
            const created = addEntry(start, "mail");
            const id = idIn(created, "cen");
            const deleted = edit(H(start, created), (vault) =>
                vault.findEntryByID(id).delete(true)
            );
            const later = addEntry(start, "later");
            // An older device added the creation again after the deletion (the same change ID)
            const cameBack = H(start, created, deleted, created);
            const edited = edit(cameBack, (vault) =>
                vault.findEntryByID(id).setProperty("password", "edited-after-return")
            );
            const result = merge(H(start, created, deleted, later), H(cameBack, edited));
            expect(password(result, id)).to.equal("edited-after-return");
        });

        it("keeps a came-back entry that was moved into a group the base deleted for good", function () {
            // The base created the entry, moved it into G, deleted it, then deleted G for good. The
            // incoming side saw the entry's deletion, then an older device added the creation and the
            // move again (the same change IDs); it didn't see G's deletion
            const group = edit(start, (vault) => vault.createGroup("G"));
            const groupID = idIn(group, "cgr");
            const base = H(start, group);
            const created = addEntry(base, "mail");
            const id = idIn(created, "cen");
            const moved = edit(H(base, created), (vault) =>
                vault.findEntryByID(id).moveToGroup(vault.findGroupByID(groupID))
            );
            const deleted = edit(H(base, created, moved), (vault) =>
                vault.findEntryByID(id).delete(true)
            );
            const deletedGroup = edit(H(base, created, moved, deleted), (vault) =>
                vault.findGroupByID(groupID).delete(true)
            );
            const cameBack = H(base, created, moved, deleted, created, moved);
            const edited = edit(cameBack, (vault) =>
                vault.findEntryByID(id).setProperty("password", "edited-after-return")
            );
            const result = merge(
                H(base, created, moved, deleted, deletedGroup),
                H(cameBack, edited)
            );
            expect(password(result, id)).to.equal("edited-after-return");
            // The deleting side never saw the entry come back: G comes back with it (choice B)
            const entry = entryIn(result, id);
            expect(entry.getGroup().getTitle()).to.equal("G");
            expect(
                entry
                    .getGroup()
                    .getEntries()
                    .map((e) => e.id)
            ).to.deep.equal([id]);
        });

        it("skips creating an entry that is already there", function () {
            // The incoming side has the same creation again in a change of its own
            const created = addEntry(start, "x");
            const id = idIn(created, "cen");
            const again = [
                created.find((line) => line.startsWith("cen ")),
                "pad 0b861000-0000-4000-8000-000000000001"
            ];
            const result = merge(H(start, created), H(start, again));
            expect(
                open(result)
                    .format.getAllEntries()
                    .filter((entry) => entry.id === id)
            ).to.have.lengthOf(1);
        });

        it("deletes a group that the other side deleted for good", function () {
            const group = edit(start, (vault) => vault.createGroup("G").createEntry("in G"));
            const groupID = idIn(group, "cgr");
            const base = H(start, group);
            const deleted = edit(base, (vault) => {
                vault.findGroupByID(groupID).delete();
                vault.emptyTrash();
            });
            const other = addEntry(base, "other");
            const result = merge(H(base, other), H(base, deleted));
            expect(open(result).findGroupByID(groupID)).to.be.null;
            expect(open(result).findEntriesByProperty("title", "in G")).to.have.lengthOf(0);
        });

        it("still refuses two histories with no common base", function () {
            const other = H(Vault.createWithDefaults(VaultFormatA).format.history);
            expect(() => merge(start, other)).to.throw(/No common base/);
        });
    });

    describe("flattening", function () {
        let long, noteID;

        beforeEach(function () {
            const vault = open(start);
            const note = vault.findGroupByID(generalID).createEntry("filler");
            noteID = note.id;
            for (
                let i = 0;
                vault.format.history.length < Flattener.FLATTENING_MIN_LINES + 100;
                i += 1
            ) {
                note.setProperty("notes", `n${i}`);
            }
            long = H([...vault.format.history]);
        });

        it("compares a vault flattened at unlock with the file it came from", function () {
            const device = new Device(long);
            expect(device.vault.format.history.length, "flattened").to.be.below(long.length);
            expect(VaultFormatA.historiesDiffer(device.vault.format.history, long)).to.be.false;
            device.vault.findEntryByID(firstID).setProperty("password", "changed");
            expect(VaultFormatA.historiesDiffer(device.vault.format.history, long)).to.be.true;
        });

        it("forgets the flattening once the history is replaced", function () {
            const device = new Device(long);
            device.vault.format.erase();
            device.vault.format.execute([...long]);
            expect(device.vault.format.history.length).to.equal(long.length);
            expect(VaultFormatA.historiesDiffer(device.vault.format.history, long)).to.be.false;
        });

        it("doesn't merge by change IDs when only the incoming side's flattened part has a change", function () {
            // The incoming device had x early on and flattened it away; the base never had x
            const x = addEntry(start, "x");
            const vault = open(H(start, x));
            const note =
                vault.findEntryByID(noteID) ||
                vault.findGroupByID(generalID).createEntry("filler2");
            for (
                let i = 0;
                vault.format.history.length < Flattener.FLATTENING_MIN_LINES + 100;
                i += 1
            ) {
                note.setProperty("notes", `m${i}`);
            }
            const device = new Device(H([...vault.format.history]));
            expect(device.vault.format.history.length, "flattened").to.be.below(
                vault.format.history.length
            );
            // The previous merge's check finds no common base here, as before; behind it, the merge by
            // change IDs must refuse too, or x would be lost
            expect(() => merge(long, device.vault.format.history)).to.throw(/No common base/);
            expect(() => mergeHistories(H(long), device.vault.format.history)).to.throw(
                MergeFallback
            );
        });

        it("adds a flattened device's new changes to the file without flattening the file", function () {
            const device = new Device(long);
            const other = addEntry(long, "other");
            const file = H(long, other);
            device.vault.findEntryByID(firstID).setProperty("password", "changed");
            const result = device.save(file);
            expect(result.slice(0, file.length)).to.deep.equal([...file]);
            expect(password(result, firstID)).to.equal("changed");
            expect(entryIn(result, idIn(other, "cen"))).to.not.be.null;
        });

        it("still merges with a file that another device stored flattened", function () {
            // The histories can't be compared change by change any more: the previous merge is used
            const flattened = new Device(long).save(long);
            expect(padsOf(flattened)[0]).to.not.equal(padsOf(long)[0]);
            const device = new Device(long);
            device.vault
                .findGroupByID(generalID)
                .createEntry("after")
                .setProperty("password", "after-pw");
            const result = device.save(flattened);
            expect(result.length).to.be.below(long.length);
            expect(open(result).findEntriesByProperty("title", "after")).to.have.lengthOf(1);
            expect(entryIn(result, noteID)).to.not.be.null;
        });

        it("keeps a newer password when a device flattened at unlock saves after a crossing", function () {
            const d1 = new Device(long);
            const d2 = new Device(long);
            d2.vault.findEntryByID(firstID).setProperty("password", "OLDER");
            const older = d2.save(long);
            d1.update(older);
            d1.vault.findEntryByID(firstID).setProperty("password", "NEWEST");
            const newest = d1.save(older);
            const result = d2.save(newest);
            expect(password(result, firstID)).to.equal("NEWEST");
            expect(entryIn(result, noteID)).to.not.be.null;
        });
    });

    describe("saving without an edit (VaultSource)", function () {
        let property, longLines;

        async function openSource() {
            const credentials = Credentials.fromDatasource({ type: "memory", property }, "test");
            const source = new VaultSource("Test", "memory", await credentials.toSecureString());
            await new VaultManager({ autoUpdate: false }).addSource(source);
            await source.unlock(Credentials.fromPassword("test"));
            return source;
        }
        const datasource = () =>
            new MemoryDatasource(Credentials.fromDatasource({ type: "memory", property }, "test"));
        const fileHistory = async () =>
            (await datasource().load(Credentials.fromPassword("test"))).history;

        beforeEach(async function () {
            setDefaultFormat(VaultFormatA);
            property = `b861${Math.random()}`;
            const vault = Vault.createWithDefaults(VaultFormatA);
            const note = vault.getGroups()[0].createEntry("filler");
            for (
                let i = 0;
                vault.format.history.length < Flattener.FLATTENING_MIN_LINES + 100;
                i += 1
            ) {
                note.setProperty("notes", `n${i}`);
            }
            longLines = vault.format.history.length;
            await datasource().save(vault.format.history, Credentials.fromPassword("test"));
        });

        afterEach(function () {
            setDefaultFormat();
        });

        it("writes the file's own history, not the one flattened at unlock", async function () {
            const before = await fileHistory();
            const source = await openSource();
            expect(source.vault.format.history.length, "flattened at unlock").to.be.below(
                longLines
            );
            await source.save();
            const after = await fileHistory();
            expect([...after]).to.deep.equal([...before]);
        });

        it("still flattens the file once it is longer than the limit", async function () {
            const limit = Flattener.KEEP_UNFLATTENED_MAX_LINES;
            Flattener.KEEP_UNFLATTENED_MAX_LINES = longLines - 1;
            try {
                const before = await fileHistory();
                const source = await openSource();
                await source.save();
                const after = await fileHistory();
                expect(after.length).to.be.below(before.length);
                expect(padsOf(after)[0]).to.not.equal(padsOf(before)[0]);
            } finally {
                Flattener.KEEP_UNFLATTENED_MAX_LINES = limit;
            }
        });

        it("writes the merged history when the file has changes the device doesn't have", async function () {
            const source = await openSource();
            const other = await openSource();
            other.vault.findGroupsByTitle("General")[0].createEntry("from-other");
            await other.save();
            await source.save();
            const after = open(await fileHistory());
            expect(after.findEntriesByProperty("title", "from-other")).to.have.lengthOf(1);
        });
    });
});
