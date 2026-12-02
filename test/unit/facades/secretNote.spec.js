import { expect } from "chai";
import {
    Entry,
    EntryPropertyType,
    EntryPropertyValueType,
    EntryType,
    FIELD_VALUE_TYPES,
    Vault,
    VaultFormatA,
    VaultFormatB,
    consumeEntryFacade,
    createEntryFacade,
    createFieldDescriptor,
    getEntryPropertyValueType,
    setDefaultFormat
} from "../../../dist/node/index.js";

const PRIVATE_KEY = "-----BEGIN KEY-----\nline one\nline two\n-----END KEY-----";
const TYPE_ATTRIBUTE = `${Entry.Attributes.FieldTypePrefix}privateKey`;

function privateKeyField(facade) {
    return facade.fields.find(
        (field) =>
            field.propertyType === EntryPropertyType.Property && field.property === "privateKey"
    );
}

describe("Secret note value type (B-734)", function () {
    afterEach(function () {
        setDefaultFormat(VaultFormatB);
    });

    it("is a known field value type", function () {
        expect(EntryPropertyValueType.SecretNote).to.equal("secret_note");
        expect(FIELD_VALUE_TYPES[EntryPropertyValueType.SecretNote]).to.deep.equal({
            title: "Secret note (hidden, multi-line)",
            slug: "secret_note"
        });
    });

    [
        ["A", VaultFormatA],
        ["B", VaultFormatB]
    ].forEach(([name, Format]) => {
        describe(`in Format ${name}`, function () {
            beforeEach(function () {
                setDefaultFormat(Format);
                this.vault = new Vault();
                this.entry = this.vault
                    .createGroup("Keys")
                    .createEntry("Server")
                    .setAttribute(Entry.Attributes.FacadeType, EntryType.SSHKey)
                    .setProperty("publicKey", "ssh-ed25519 AAAA")
                    .setProperty("privateKey", PRIVATE_KEY);
            });

            it("gives an SSH key's private key the secret note type", function () {
                const field = privateKeyField(createEntryFacade(this.entry));
                expect(field.valueType).to.equal(EntryPropertyValueType.SecretNote);
                expect(field.value).to.equal(PRIVATE_KEY);
            });

            it("gives it the secret note type when the vault stored it as a note", function () {
                this.entry.setAttribute(TYPE_ATTRIBUTE, EntryPropertyValueType.Note);
                const field = privateKeyField(createEntryFacade(this.entry));
                expect(field.valueType).to.equal(EntryPropertyValueType.SecretNote);
            });

            it("stores the type and keeps the line breaks through a facade round trip", function () {
                consumeEntryFacade(this.entry, createEntryFacade(this.entry));
                expect(this.entry.getAttribute(TYPE_ATTRIBUTE)).to.equal(
                    EntryPropertyValueType.SecretNote
                );
                expect(this.entry.getProperty("privateKey")).to.equal(PRIVATE_KEY);
                expect(getEntryPropertyValueType(this.entry, "privateKey")).to.equal(
                    EntryPropertyValueType.SecretNote
                );
            });

            it("keeps the type on a custom field", function () {
                const login = this.vault.getGroups()[0].createEntry("Login");
                const facade = createEntryFacade(login);
                facade.fields.push(
                    createFieldDescriptor(
                        null,
                        "Recovery key",
                        EntryPropertyType.Property,
                        "recovery",
                        {
                            removeable: true,
                            valueType: EntryPropertyValueType.SecretNote
                        }
                    )
                );
                facade.fields[facade.fields.length - 1].value = "a\nb";
                consumeEntryFacade(login, facade);
                const field = createEntryFacade(login).fields.find(
                    (item) => item.property === "recovery"
                );
                expect(field.valueType).to.equal(EntryPropertyValueType.SecretNote);
                expect(field.value).to.equal("a\nb");
            });
        });
    });
});
