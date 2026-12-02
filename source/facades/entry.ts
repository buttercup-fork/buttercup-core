import facadeFieldFactories, { createGenericFields } from "./entryFields.js";
import {
    createFieldDescriptor,
    getEntryPropertyValueType,
    setEntryPropertyValueType
} from "./tools.js";
import { Entry } from "../core/Entry.js";
import { Group } from "../core/Group.js";
import {
    EntryFacade,
    EntryFacadeField,
    EntryID,
    EntryPropertyType,
    EntryType,
    EntryPropertyValueType,
    GroupID,
    PropertyKeyValueObject,
    VaultFacade
} from "../types.js";
import { hasOwn } from "../tools/object.js";

export interface ConsumeEntryFacadeOptions {
    mergeMode?: boolean;
}

export interface CreateEntryFacadeOptions {
    type?: EntryType;
}

const { FacadeType: FacadeTypeAttribute } = Entry.Attributes;

/**
 * Add extra fields to a fields array that are not mentioned in a preset
 * Facades are creaded by presets which don't mention all property values (custom user
 * added items). This method adds the unmentioned items to the facade fields so that
 * they can be edited as well.
 * @param entry An Entry instance
 * @param fields An array of fields
 * @returns A new array with all combined fields
 * @private
 */
function addExtraFieldsNonDestructive(entry: Entry, fields: Array<EntryFacadeField>) {
    const exists = (propName: string, fieldType: EntryPropertyType) =>
        fields.find((item) => item.propertyType === fieldType && item.property === propName);
    const properties = entry.getProperty() as PropertyKeyValueObject;
    const attributes = entry.getAttribute();
    return [
        ...fields,
        ...Object.keys(properties)
            .filter((name) => !exists(name, EntryPropertyType.Property))
            .map((name) =>
                createFieldDescriptor(
                    entry, // Entry instance
                    "", // Title
                    EntryPropertyType.Property, // Type
                    name, // Property name
                    { removeable: true }
                )
            ),
        ...Object.keys(attributes)
            .filter((name) => !exists(name, EntryPropertyType.Attribute))
            .map((name) =>
                createFieldDescriptor(
                    entry, // Entry instance
                    "", // Title
                    EntryPropertyType.Attribute, // Type
                    name // Property name
                )
            )
    ];
}

/**
 * Sort facade fields by the entry's property order, if it has one
 * Property fields come first, in property order, followed by attribute
 * fields in their original order.
 * @param entry An Entry instance
 * @param fields An array of fields
 * @returns The sorted fields
 * @private
 */
function sortFieldsByPropertyOrder(
    entry: Entry,
    fields: Array<EntryFacadeField>
): Array<EntryFacadeField> {
    if (!entry.hasPropertyOrders()) return fields;
    const sortKey = (field: EntryFacadeField) =>
        field.propertyType === EntryPropertyType.Property
            ? entry.getPropertyOrder(field.property)
            : Infinity;
    return fields
        .map((field, index) => ({
            field,
            index,
            isProperty: field.propertyType === EntryPropertyType.Property
        }))
        .sort((a, b) => {
            if (a.isProperty !== b.isProperty) return a.isProperty ? -1 : 1;
            const orderA = sortKey(a.field),
                orderB = sortKey(b.field);
            if (orderA === orderB) return a.index - b.index;
            return orderA < orderB ? -1 : 1;
        })
        .map((item) => item.field);
}

/**
 * Apply a facade field descriptor to an entry
 * Takes data from the descriptor and writes it to the entry.
 * @param entry The entry to apply to
 * @param descriptor The descriptor object
 * @private
 */
function applyFieldDescriptor(entry: Entry, descriptor: EntryFacadeField) {
    setEntryValue(
        entry,
        descriptor.propertyType,
        descriptor.property,
        descriptor.value,
        descriptor.valueType
    );
}

/**
 * Process a modified entry facade
 * @param entry The entry to apply processed data on
 * @param facade The facade object
 * @param options Options for the consumption
 * @memberof module:Buttercup
 */
export function consumeEntryFacade(
    entry: Entry,
    facade: EntryFacade,
    options: ConsumeEntryFacadeOptions = {}
) {
    const { mergeMode = false } = options;
    const facadeType = getEntryFacadeType(entry);
    if (facade && facade.type) {
        const properties = entry.getProperty() as PropertyKeyValueObject;
        const attributes = entry.getAttribute();
        const shownOrder = createEntryFacade(entry)
            .fields.filter((field) => field.propertyType === EntryPropertyType.Property)
            .map((field) => field.property);
        if (facade.type !== facadeType) {
            throw new Error(
                `Failed consuming entry data: Expected type "${facadeType}" but received "${facade.type}"`
            );
        }
        // Attachments aren't transferred as part of a facade (only their
        // metadata is), so applying attachment attribute fields during a
        // merge/import would leave dangling references to attachment data
        // that doesn't actually exist in the target vault.
        const facadeFields = mergeMode
            ? (facade.fields || []).filter(
                  (field) =>
                      !(
                          field.propertyType === "attribute" &&
                          field.property.indexOf(Entry.Attributes.AttachmentPrefix) === 0
                      )
              )
            : facade.fields || [];
        // Editing a linked property replaces the link with its own value, so
        // drop the link attributes of edited linked properties
        const editedLinks = facadeFields
            .filter(
                (field) =>
                    field.propertyType === "property" &&
                    !!entry.getPropertyLink(field.property) &&
                    field.value !== properties[field.property]
            )
            .map((field) => `${Entry.Attributes.PropertyLinkPrefix}${field.property}`);
        // A changed password records its own change time, which the facade's
        // older copy mustn't overwrite
        const passwordEdited = facadeFields.some(
            (field) =>
                field.propertyType === "property" &&
                field.property === "password" &&
                field.value !== properties["password"]
        );
        // A field's type is also carried as a type attribute field, applied
        // after the field itself: it follows the field's valueType, which is
        // what apps change, or it would undo the change (buttercup-desktop#1218).
        // Type attributes of fields that don't exist (left by renamed or
        // deleted fields) are dropped
        const propertyFields = new Map(
            facadeFields
                .filter((field) => field.propertyType === EntryPropertyType.Property)
                .map((field) => [field.property, field])
        );
        const fields = facadeFields.flatMap((field) => {
            if (field.propertyType !== EntryPropertyType.Attribute) return [field];
            if (
                editedLinks.includes(field.property) ||
                (passwordEdited && field.property === Entry.Attributes.PasswordChanged)
            ) {
                return [];
            }
            if (field.property.indexOf(Entry.Attributes.FieldTypePrefix) !== 0) return [field];
            const propertyField = propertyFields.get(
                field.property.slice(Entry.Attributes.FieldTypePrefix.length)
            );
            if (!propertyField) return [];
            return propertyField.valueType
                ? [{ ...field, value: propertyField.valueType }]
                : [field];
        });
        // update data
        fields.forEach((field) => applyFieldDescriptor(entry, field));
        // remove missing properties
        Object.keys(properties).forEach((propKey) => {
            const correspondingField = fields.find(
                ({ propertyType, property }) => propertyType === "property" && property === propKey
            );
            if (typeof correspondingField === "undefined") {
                entry.deleteProperty(propKey);
            }
        });
        // remove missing attributes
        Object.keys(attributes).forEach((attrKey) => {
            if (mergeMode && attrKey.indexOf(Entry.Attributes.AttachmentPrefix) === 0) {
                // Never touch existing attachment attributes on the target
                // entry during a merge - they weren't part of the merge input.
                return;
            }
            if (passwordEdited && attrKey === Entry.Attributes.PasswordChanged) {
                // Just recorded by the password change
                return;
            }
            const correspondingField = fields.find(
                ({ propertyType, property }) => propertyType === "attribute" && property === attrKey
            );
            if (typeof correspondingField === "undefined") {
                entry.deleteAttribute(attrKey);
            }
        });
        // Fields moved in the facade change the entry's property order
        const newOrder = fields
            .filter((field) => field.propertyType === EntryPropertyType.Property)
            .map((field) => field.property)
            .filter((property, index, all) => all.indexOf(property) === index);
        const moved = newOrder.filter((property) => shownOrder.includes(property));
        const kept = shownOrder.filter((property) => moved.includes(property));
        if (moved.some((property, index) => kept[index] !== property)) {
            const existing = entry.getProperty();
            entry.setPropertyOrders(newOrder.filter((property) => hasOwn(existing, property)));
        }
        return;
    }
    throw new Error("Failed consuming entry data: Invalid item passed as a facade");
}

/**
 * Create a data/input facade for an Entry instance
 * @param entry The Entry instance
 * @param options Options for the entry facade creation
 * @returns A newly created facade
 * @memberof module:Buttercup
 */
export function createEntryFacade(
    entry?: Entry,
    options: CreateEntryFacadeOptions = {}
): EntryFacade {
    if (entry && entry instanceof Entry !== true) {
        throw new Error("Failed creating entry facade: Provided item is not an Entry");
    }
    const { type } = options;
    const facadeType = type || getEntryFacadeType(entry);
    // A stored entry of a type made by a newer app opens with generic fields,
    // keeping its type, instead of failing the whole vault (B-838). A new
    // entry, or a type asked for, still needs a known type
    const createFields = hasOwn(facadeFieldFactories, facadeType)
        ? facadeFieldFactories[facadeType]
        : entry && !type
          ? createGenericFields
          : null;
    if (!createFields) {
        throw new Error(`Failed creating entry facade: No factory found for type "${facadeType}"`);
    }
    const fields = entry
        ? sortFieldsByPropertyOrder(entry, addExtraFieldsNonDestructive(entry, createFields(entry)))
        : createFields(null);
    if (
        !fields.find(
            (field) =>
                field.propertyType === EntryPropertyType.Attribute &&
                field.property === FacadeTypeAttribute
        )
    ) {
        const entryTypeField = createFieldDescriptor(
            entry ?? null, // Entry instance
            "", // Title
            EntryPropertyType.Attribute, // Type
            FacadeTypeAttribute // Property name
        );
        entryTypeField.value = facadeType;
        fields.push(entryTypeField);
    }
    return {
        id: entry ? entry.id : null,
        type: facadeType,
        fields,
        // A facade without an entry has no parent until it's saved
        parentID: entry ? entry.getGroup().id : (null as unknown as GroupID),
        _history: [], // deprecated
        _changes: entry ? entry.getChanges() : []
    };
}

/**
 * Create a new entry using an entry facade
 * @param group The parent group
 * @param facade The entry facade
 * @returns A newly created Entry
 * @memberof module:Buttercup
 */
export function createEntryFromFacade(group: Group, facade: EntryFacade): Entry {
    const entry = group.createEntry();
    const baseFacadeType = getEntryFacadeType(entry);
    const facadeType = facade.type || baseFacadeType;
    const preparedFacade: EntryFacade = {
        ...facade,
        parentID: group.id,
        // Keep type same as new entry, for now..
        type: baseFacadeType,
        id: null
    };
    consumeEntryFacade(entry, preparedFacade);
    if (facadeType !== baseFacadeType) {
        // Set intended facade type
        entry.setAttribute(Entry.Attributes.FacadeType, facadeType);
    }
    return entry;
}

/**
 * Convert an array of entry facade fields to a
 * key-value object with only attributes
 * @param facadeFields Array of fields
 * @memberof module:Buttercup
 */
export function fieldsToAttributes(facadeFields: Array<EntryFacadeField>): {
    [key: string]: string;
} {
    return facadeFields.reduce((output: PropertyKeyValueObject, field) => {
        if (field.propertyType !== EntryPropertyType.Attribute) return output;
        output[field.property] = field.value;
        return output;
    }, {});
}

/**
 * Convert an array of entry facade fields to a
 * key-value object with only properties
 * @param facadeFields Array of fields
 * @memberof module:Buttercup
 */
export function fieldsToProperties(facadeFields: Array<EntryFacadeField>): {
    [key: string]: string;
} {
    return facadeFields.reduce((output: PropertyKeyValueObject, field) => {
        if (field.propertyType !== EntryPropertyType.Property) return output;
        output[field.property] = field.value;
        return output;
    }, {});
}

export function getEntryFacadePath(entryID: EntryID, facade: VaultFacade): Array<GroupID> {
    const entry = facade.entries.find((entry) => entry.id === entryID);
    if (!entry) {
        throw new Error(`No entry facade found for ID: ${entryID}`);
    }
    let targetGroupID: GroupID | null = entry.parentID;
    const path: Array<GroupID> = [];
    // Stop at a group seen before: a parent loop never reaches the root (B-692)
    while (targetGroupID && targetGroupID != "0" && !path.includes(targetGroupID)) {
        path.unshift(targetGroupID);
        const groupID: GroupID = targetGroupID;
        targetGroupID = facade.groups.find((g) => g.id === groupID)!.parentID;
    }
    return path;
}

/**
 * Get the facade type for an entry
 * @param entry The entry instance
 * @returns The facade type
 * @private
 */
function getEntryFacadeType(entry?: Entry): EntryType {
    if (!entry) {
        return EntryType.Login;
    }
    return entry.getType();
}

/**
 * Set the value type of an entry property within a facade
 * @param facade The entry facade to modify
 * @param propertyName The property to apply a new value type to
 * @param valueType The new value type
 */
export function setEntryFacadePropertyValueType(
    facade: EntryFacade,
    propertyName: string,
    valueType: EntryPropertyValueType
) {
    const matchingPropertyField = facade.fields.find(
        (field) =>
            field.property === propertyName && field.propertyType === EntryPropertyType.Property
    );
    const matchingAttributeField = facade.fields.find(
        (field) =>
            field.property === `${Entry.Attributes.FieldTypePrefix}${propertyName}` &&
            field.propertyType === EntryPropertyType.Attribute
    );
    if (matchingPropertyField) {
        matchingPropertyField.valueType = valueType;
    }
    if (matchingAttributeField) {
        matchingAttributeField.value = valueType;
    }
}

/**
 * Set a value on an entry
 * @param entry The entry instance
 * @param propertyType Type of property ("property"/"attribute")
 * @param property The property name
 * @param value The value to set
 * @param valueType Value type to set
 * @throws {Error} Throws if the property type is not recognised
 * @private
 */
function setEntryValue(
    entry: Entry,
    propertyType: EntryPropertyType,
    property: string,
    value: string,
    valueType?: EntryPropertyValueType | null
) {
    switch (propertyType) {
        case "property":
            if (entry.getProperty(property) !== value) {
                // Only update if changed
                entry.setProperty(property, value);
            }
            break;
        case "attribute":
            if (entry.getAttribute(property) !== value) {
                // Only update if changed
                entry.setAttribute(property, value);
            }
            break;
        default:
            throw new Error(`Cannot set value: Unknown property type: ${propertyType}`);
    }
    if (valueType && getEntryPropertyValueType(entry, property) !== valueType) {
        setEntryPropertyValueType(entry, property, valueType);
    }
}
