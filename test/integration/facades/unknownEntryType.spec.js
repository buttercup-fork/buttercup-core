import { expect } from "chai";
import {
    Credentials,
    Entry,
    TextDatasource,
    Vault,
    VaultFormatA,
    VaultFormatB,
    consumeEntryFacade,
    consumeVaultFacade,
    createEntryFacade,
    createVaultFacade
} from "../../../dist/node/index.js";

// An entry of a type that a newer app made, and this version doesn't know (B-838)
const NEW_TYPE = "accesstoken";
const PASSWORD = "unknown-type";

function getValues(entry) {
    return { properties: entry.getProperty(), attributes: entry.getAttribute() };
}

async function saveAndOpen(vault) {
    const credentials = Credentials.fromPassword(PASSWORD);
    const content = await new TextDatasource(credentials).save(vault.format.history, credentials);
    const datasource = new TextDatasource(credentials);
    datasource.setContent(content);
    const { Format, history } = await datasource.load(credentials);
    return Vault.createFromHistory(history, Format);
}

describe("entries of an unknown type", function () {
    [
        [VaultFormatA, "A"],
        [VaultFormatB, "B"]
    ].forEach(([Format, formatName]) => {
        describe(`Format: ${formatName}`, function () {
            beforeEach(function () {
                this.vault = new Vault(Format);
                this.group = this.vault.createGroup("group");
                this.group.createEntry("Known").setProperty("username", "user");
                this.entry = this.group
                    .createEntry("Deploy token")
                    .setProperty("token", "abc123")
                    .setProperty("scope", "read")
                    .setAttribute(Entry.Attributes.FacadeType, NEW_TYPE)
                    .setAttribute("custom_attr", "1");
            });

            it("doesn't stop the vault's facade from being made", function () {
                const facade = createVaultFacade(this.vault);
                expect(facade.entries.map((entry) => entry.type).sort()).to.deep.equal([
                    NEW_TYPE,
                    "login"
                ]);
            });

            it("has the stored type, the title and every other value as fields", function () {
                const facade = createEntryFacade(this.entry);
                expect(facade.type).to.equal(NEW_TYPE);
                const values = Object.fromEntries(
                    facade.fields.map((field) => [
                        `${field.propertyType}:${field.property}`,
                        field.value
                    ])
                );
                expect(values).to.include({
                    "property:title": "Deploy token",
                    "property:token": "abc123",
                    "property:scope": "read",
                    "attribute:custom_attr": "1",
                    [`attribute:${Entry.Attributes.FacadeType}`]: NEW_TYPE
                });
            });

            it("changes nothing when the facade comes back unchanged", function () {
                const before = getValues(this.entry);
                const historyLength = this.vault.format.history.length;
                consumeVaultFacade(this.vault, createVaultFacade(this.vault));
                expect(getValues(this.entry)).to.deep.equal(before);
                expect(this.entry.getType()).to.equal(NEW_TYPE);
                // Format A writes default type attributes of known entries here,
                // so only this entry's lines are checked
                const added = this.vault.format.history.slice(historyLength);
                expect(added.filter((line) => line.includes(this.entry.id))).to.deep.equal([]);
            });

            it("keeps its type and values when an edit is saved", async function () {
                const facade = createEntryFacade(this.entry);
                facade.fields.find((field) => field.property === "scope").value = "write";
                consumeEntryFacade(this.entry, facade);
                const reopened = await saveAndOpen(this.vault);
                const entry = reopened.findEntryByID(this.entry.id);
                expect(entry.getType()).to.equal(NEW_TYPE);
                expect(entry.getProperty()).to.include({
                    title: "Deploy token",
                    token: "abc123",
                    scope: "write"
                });
                expect(entry.getAttribute("custom_attr")).to.equal("1");
            });

            it("still can't be made as a new entry, or asked for", function () {
                expect(() => createEntryFacade(undefined, { type: NEW_TYPE })).to.throw(
                    /No factory found/
                );
                expect(() => createEntryFacade(this.entry, { type: NEW_TYPE })).to.throw(
                    /No factory found/
                );
            });

            it("doesn't take a type named like an object's own key for a known one", function () {
                this.entry.setAttribute(Entry.Attributes.FacadeType, "constructor");
                const facade = createEntryFacade(this.entry);
                expect(facade.type).to.equal("constructor");
                expect(facade.fields.map((field) => field.property)).to.include("token");
            });
        });
    });
});
