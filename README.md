<h1 align="center">
  <br/>
  <img src="images/core.svg" alt="Buttercup Core">
  <br/>
  <br/>
  <br/>
</h1>

# Buttercup core library

A NodeJS secrets vault.

**3.0.0 / 4.0.0 (2026-11-24) fix security problems in the original Buttercup apps; this library's part is 8.0.0 ([advisories](https://github.com/buttercup-fork/buttercup-core/security/advisories)).** What to do: [release notes](https://github.com/buttercup-fork/buttercup-desktop/releases/tag/v3.0.0).

> This is [CodeKunde](https://github.com/codekunde)'s fork of the archived [buttercup/buttercup-core](https://github.com/buttercup/buttercup-core), maintained after upstream's project closure (see below). Issues and PRs on the upstream repo are still ignored; this fork tracks and fixes them independently - see `CHANGELOG.md` for what's changed here.

[![Buttercup](images/buttercup-slim.svg)](https://buttercup.codekunde.net) ![Tests status](https://github.com/buttercup-fork/buttercup-core/actions/workflows/test.yml/badge.svg) ![node min version](https://img.shields.io/badge/node-%3E%3D%2022-lightgrey.svg) [![security](https://img.shields.io/badge/Security-As%20you%20wish-green.svg)](https://en.wikipedia.org/wiki/The_Princess_Bride_(film)) [![encryption](https://img.shields.io/badge/Encryption-AES%20256%20CBC%2FGCM-red.svg)](https://tools.ietf.org/html/rfc3602)

## About

⚠️ Upstream's Buttercup project [came to an end](https://gist.github.com/perry-mitchell/43ebfcec4d874b77a704be1d4f2262e6) and its repositories became public archives (discussion [here](https://github.com/buttercup/buttercup-desktop/discussions/1395)). This fork exists to keep the library maintained; upstream itself no longer accepts issues or PRs.

Buttercup is a JavaScript password manager for NodeJS and the browser (though you can also see it used on platforms like [React Native](https://github.com/buttercup/buttercup-mobile)). It's based around the concept of a **Vault** and its secret **Entry** items (a login, credit card etc.). Entries are then separated into **Group** containers that make organising vaults a little easier.

Because Buttercup is designed first and foremost to be consumed by users in some application, **VaultManager** and **VaultSource** constructs are provided to allow for easy control over several vaults in a somewhat shared environment. A vault manager provides easy-to-use methods to perform dehydration and rehydration (storage in serialised form) of vaults to some secure storage (files, remote datasources etc.).

Buttercup can save and load vaults that are stored locally, in cloud service providers like Dropbox or Google Drive, or in a cloud service's WebDAV-enabled storage. It does this by providing a **Datasource** construct for each provider.

Because Buttercup can be consumed in some interesting and varied environments, serialisation tools called **facades** are provided to allow for greater flexibility when working with vault data structures. Facades provide a way to move data around without _classes_, converting vaults to and from JSON objects. Facades are used when attaching vaults to user interfaces like with the [Buttercup UI library](https://github.com/buttercup/ui).

### Features

The core of the system, this **Buttercup Core**, boasts a few awesome features:

 * Merge-able vault contents
 * History for back-tracking to previous passwords etc.
 * File attachments (encrypted)
 * AES-GCM encryption (older AES-CBC vaults remain readable)
 * GZip compression
 * NodeJS and Browser support

This library also supports a variety of datasources for loading from and saving to:

 * WebDAV
 * [Dropbox](https://www.dropbox.com/)
 * [Google Drive](https://www.google.com/drive/)
 * [OneDrive](https://www.microsoft.com/microsoft-365/onedrive/) (via Microsoft Graph)
 * Local files
 * In-memory (testing, prototyping)

Check out the [changelog](https://github.com/buttercup-fork/buttercup-core/blob/master/CHANGELOG.md).

## Installation

> This fork is published on npm as **`@buttercup-fork/core`**. The `buttercup` package on npm is upstream's last release (7.7.1) and does **not** include this fork's fixes (security hardening and bugfixes, see `CHANGELOG.md`).

Install it under the name `buttercup`, so that imports stay `buttercup` and libraries that expect `buttercup` as a peer dependency (such as `@buttercup-fork/importer` and `@buttercup-fork/exporter`) find it:

```shell
npm install buttercup@npm:@buttercup-fork/core --save
```

(`npm install @buttercup-fork/core` works too; then import from `@buttercup-fork/core` and `@buttercup-fork/core/web`.)

**Dependency overrides:** this library raises two packages below `webdav` through `overrides` in its `package.json`, and npm applies `overrides` only from the project you run `npm install` in, never from a dependency. To get the same versions, add them to your own `package.json`, then delete `node_modules` and `package-lock.json` and install again:

```json
"overrides": {
  "webdav": {
    "minimatch": "^11.0.11"
  },
  "@buttercup/fetch": "npm:@buttercup-fork/fetch@^0.4.0"
}
```

Without them, `webdav` installs `minimatch` 11.0.3 (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75 and GHSA-3924-r96c-gp9w, lower: slow or memory-heavy glob patterns and a matcher cache problem, reached only through `webdav`'s `glob` option, which this library does not pass) and upstream's `@buttercup/fetch` 0.2.1, which uses `node-fetch`, instead of the fork's, which uses NodeJS' built-in `fetch`.

In a Node environment, for example:

```javascript
const { Vault } = require("buttercup");
```

Or for Typescript:

```typescript
import { Vault } from "buttercup";
```

In a _web_ environment, use the following:

```javascript
import { Vault } from "buttercup/web";
```

Buttercup core is ESM - you must either import it in a project that is also ESM, or use a build tool like Webpack.

_Buttercup core 8 needs NodeJS 22 or newer._

## Usage

> 📖 **[Usage guide](docs/GUIDE.md)** - opening a vault and listing, reading, creating, updating and deleting entries. **[API reference](docs/api/README.md)** - every exported class and function (generated from the source with `npm run docs`).

Buttercup uses `Vault`s, `Group`s and `Entry`s to manipulate data in a _workspace_-like environment. These 3 constructs have no knowledge of encryption or storage, and simply provide interfaces for working with the data structures.

To manage vaults, their storage and their states in a higher-level manner more appropriate for building applications, check out the `VaultManager` and `VaultSource` constructs.

To get started, we should create a new Vault:

```javascript
import { Vault, init } from "buttercup";

// Initialise environment
init();

// Create an empty vault
const vault1 = new Vault();

// Create aa vault with "General" and "Trash" groups
const vault2 = Vault.createWithDefaults();
```

The `init()` function call is used to initialise the environment (performs the same function as `@buttercup/app-env` used to). It is required for Buttercup to work. It can be called more than once without effect.

Entries can't be added directly to a Vault, but can be to Groups. Creating Groups and Entries is trivial:

```javascript
const vault = Vault.createWithDefaults();
const myGroup = vault.createGroup("My Group");
const myEntry = myGroup.createEntry("My Entry");
```

Every command on Vaults, Groups and Entries **modifies the Vault instance**, but does not save it to storage. There is no command or need to commit any data - each instance links back to the original Vault. Vaults are saved and loaded using Datasources:

```javascript
import { Credentials, FileDatasource, Vault, init } from "buttercup";

init();

const datasourceCredentials = Credentials.fromDatasource({
    path: "./user.bcup"
}, "masterPassword!");
const fileDatasource = new FileDatasource(datasourceCredentials);
const vault = Vault.createWithDefaults();
vault
    .createGroup("Websites")
        .createEntry("My bank")
            .setProperty("username", "user-name")
            .setProperty("password", "s3cureP4$$");

const vaultCredentials = Credentials.fromPassword("masterPassword!");
await fileDatasource.save(vault.format.history, vaultCredentials);
```

Later:

```javascript
const datasourceCredentials = Credentials.fromDatasource({
    path: "./user.bcup"
}, "masterPassword!");
const fileDatasource = new FileDatasource(datasourceCredentials);

fileDatasource
    .load(datasourceCredentials)
    .then(({ history, Format }) => Vault.createFromHistory(history, Format))
    .then(vault => {
        // ...
    });
```

Using just a datasource is not recommended as saving and loading is quite low-level and cumbersome. Check the [browser extension](https://github.com/buttercup/buttercup-browser-extension) or [desktop application](https://github.com/buttercup/buttercup-desktop) for examples of how to use the `VaultManager` and other helpful classes.

### Development

To develop Buttercup Core, clone the repository on a Linux, Mac OS or Windows machine. Ensure that you're running NodeJS 22 or newer. Install all dependencies by running `npm install` in the project directory. Run the tests to ensure everything is functioning correctly: `npm test`.

## Vault Formats

Buttercup currently supports [2 concurrent vault formats](VAULT_FORMAT.md), as it is in the process of transitioning from **Format A** (legacy) to **Format B**. You can switch the operational format by doing the following:

```javascript
const { VaultFormatB, init, setDefaultFormat } = require("buttercup");

init();

setDefaultFormat(VaultFormatB);
```

Buttercup will automatically transition to using Format B as the default in some weeks or months (since v5 was released).

## Compatibility

Buttercup's compatibility is defined as the following:

 * NodeJS version 22 and up
 * Current versions of the following browsers:
   * Google Chrome
   * Mozilla Firefox
   * Safari
 * _React Native 0.60+_

_NB: React Native support is not guaranteed under all circumstances as the platform's stability for low-level operations like cryptography is questionable. Use the [mobile app](https://github.com/buttercup/buttercup-mobile) as a guideline for implementation._

Browser support is strictly dependent on:

 * Popularity
 * The availability of required crypto libaries such as `SubtleCrypto`
