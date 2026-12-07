# Core library changelog

## v8.2.0 (CodeKunde fork, 2026-12-14)

 * **Security**:
   * On NodeJS the `webdav` client now always uses NodeJS' built-in `fetch`, set through webdav's own patcher when `init()` runs. Installed from npm, `webdav` gets upstream's `@buttercup/fetch` 0.2.1 (`node-fetch`), because a library's `overrides` do not reach the projects that install it, and an `npm-shrinkwrap.json` does not change that. `node-fetch` keeps the WebDAV sign-in when a server redirects to another port of the same host, so the password could be sent to another service on that host; NodeJS' `fetch` drops it on a redirect to any other origin. Desktop was not affected (its overrides give `webdav` the fork's fetch, which is NodeJS' `fetch`), and neither were browsers or React Native (web build). An app that wants its own fetch for `webdav` patches it after `init()`
   * URL matching (`searchByURL`, used for autofill) now reads an entry URL saved without a scheme (`example.com`, as people usually type it) as https, so it is no longer offered on a plain-http page for that host. 8.0.0 kept https entries off http pages but let scheme-less entries match both, and since 8.1.0 gave Logins a URL field, most typed URLs have no scheme. A host on this computer (`localhost`, `127.x.x.x`, `[::1]`) is the exception: plain http there can't be intercepted on the network. **Changed behaviour:** a site that only works over plain http needs its entry URL written with `http://` to be offered there
   * The master password and sign-in details of every `Credentials` instance stayed in core's memory for as long as the app ran, also after the vault source was locked or removed, because nothing removed them from core's internal stores (B-604). They are now removed once the instance is no longer used, eg. a source's credentials after it is locked, or those an app passed to `unlock()`. When that happens depends on garbage collection, as JavaScript strings can't be wiped. Platforms without `FinalizationRegistry` keep them as before. Not covered yet: credentials that something else still holds, eg. after a failed unlock, save or update
   * `FileDatasource` wrote the vault through a temporary file next to it whose name was predictable, and opened it even if a file or link was already there (B-752). Another account that could create files in the vault's folder could make a save write the vault somewhere else, or overwrite another file the user can write. The temporary file now has a random name and is only created new; a file or link already at that path is never opened
   * An SSH key entry's private key had the `Note` field type, so apps showed it in clear like any note (B-734). It now has a new value type, `EntryPropertyValueType.SecretNote` (`"secret_note"`, a hidden multi-line value: shown only on request, with its line breaks kept), also listed in `FIELD_VALUE_TYPES`. **Apps must handle this type** before they take this version, or they show the private key as they show an unknown type. Versions before this one keep showing the private key as a note, and read the type on a custom field as `Text`
   * `webdav`'s `minimatch` 11.0.9 → 11.0.11 (GHSA-3924-r96c-gp9w, low), and the `overrides` entry for it is raised to `^11.0.11`. Without that override, `webdav` 5.12.0 installs `minimatch` 11.0.3, which has three more advisories (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate). None is reached through this library: `webdav` uses `minimatch` only for its `glob` option, which this library does not pass. The production `npm audit` is clean with the overrides in the README
 * **Fixed**:
   * Format A vaults could lose changes, or get an older password back, when three or more devices synced in different orders (B-861). The merge looked for one point where the two histories split, but devices that sync in different orders hold the same changes in different places, so changes before that point were dropped and older values were replayed over newer ones. Saving or updating now keeps the shared file's history as it is and adds only the changes it doesn't have yet, compared by each change's ID, in the order the other side made them. A field gets a new value only if the other side's last change to it is new, so an older value never replaces a newer one. Creating something that is already there and deleting something that is already gone are skipped, and a deletion removes every copy of an item, but deleting a group for good keeps the items in it that the other side still has. When every command of a change is skipped, the merge writes the comment `b861-skipped` before the change's pad, so the file keeps the change's ID and an old copy can't add it again (Format A drops a pad that follows a pad); every version reads it as a comment, and this version's flattening removes it. An entry that one device deleted for good stays deleted when another device edited it without seeing the deletion. A group that one device deleted for good comes back, under a new ID, when another device added or moved entries into it without seeing the deletion, holding only those entries. **Changed behaviour:** before, an entry moved into such a group stayed where it was. Histories that can't be compared this way (shares, comments, a file that another device flattened, a history without a final pad) are merged as before, and so is any pair the new merge runs into an error on, so a save doesn't fail where it worked before; histories with no common start are still refused. A vault flattened at unlock remembers the IDs of the changes it replaced (in memory only), so it can still be compared with the unflattened file; saving it without an edit writes the file's own history back instead of the flattened one, until the file has more than 30,000 lines (`Flattener.KEEP_UNFLATTENED_MAX_LINES`), so other devices keep comparing by change ID. Above that, and after a master password change (`write()` doesn't read the file), the flattened history is written and other devices merge with it as before for a while. The vault format is unchanged: older versions read and merge what this one writes
   * Changing the master password could leave a vault source that neither the old nor the new password unlocked, if the write failed, a save or lock was queued, the source was locked by force or the app closed during the change. The vault itself still opened with one of them. This doesn't repair a source that is already locked out. See [Changing the master password](docs/GUIDE.md#changing-the-master-password) for what apps should do. Now:
     * The change is never joined to a save. Before the vault is written, the source's credentials are stored for both passwords. If storing them fails, the vault isn't written. A source that was removed from its `VaultManager`, or a second instance with the same ID, isn't stored, but its vault is still written
     * If the write fails, the vault is read again. The change only succeeds if it's the same vault, in the same format, and opens with the new password. If its content isn't exactly what was sent (eg. an earlier try arrived instead), it's merged and written again first (in Format A this relies on the merge by change ID in this release; the previous merge could drop an edit here). Otherwise the change fails. The write could still arrive later, so the credentials for both passwords are kept
     * `unlock()` uses the credentials that the password opens, if they also open the same vault. If the password only fits credentials that are kept for a change, and the remote holds another vault, it fails with `ErrorCode.VaultMismatch`. These credentials are never used to open an offline copy, or with `initialiseRemote`. The offline copy is removed before the vault is written, and again once the new password is in use
     * After a failed change, and until the source is locked, `save()` and `update()` first read the vault to find out which password it has, as long as the result isn't known. If it has the new one, they switch to it. If it has another vault's ID, they fail with `ErrorCode.VaultMismatch`. If they can't find out (eg. while offline), they fail and write nothing. After a switch, edits saved with the old password may only be in memory. So the next `save()` or `update()` always merges the vault and writes it, even if it finds no differences, because the comparison doesn't find everything (eg. deletions). `vault.format.dirty` stays `true` until a write works. **Locking before that loses those edits, even though they had been saved.** `dirty` doesn't show every unsaved edit, though: Format B doesn't set it for edits, and in Format A `update()` resets it while an edit is only in memory. The same can happen if the change fails while writing merged content. `localDiffersFromRemote()` and `mergeFromRemote()` never switch, and `write()` doesn't check the password: it writes with the one in use
     * Once the source uses a new password, the old credentials are removed when the source is next stored (if storing fails, they stay until it works), with those of any changes made before that one. Those of later changes are kept. If the vault still has the old password, the new credentials are kept until a later change succeeds. This is also true for a write that failed before it was sent, because core can't tell, and for a change whose credentials were stored but whose vault was never written (eg. removing the offline copy failed). **Until then, every password that was tried, even one the vault never had, can decrypt the sign-in details stored with the source.** Each try can add a copy, unless it's the same password as the last one, and copies can have outdated sign-in tokens
     * The copies are stored in a new field, `pendingCredentials`. Each also has the vault's ID, which isn't encrypted (it isn't a password or a key). Earlier versions ignore this field, and remove it when they store the source, so a source used with one can still be locked out
     * **Known limits:** (1) if a delayed save made with the old password (before the change, or while its result wasn't known), or an earlier change's write, arrives after the source switched to the new password, the vault can have a password that the source no longer has credentials for. The source then can't be unlocked, but the vault still opens with that password: remove the source (keep the vault itself) and add the vault again. Edits that were only in the version it replaced are lost. If the source is still unlocked, `write()` writes the open vault with the new password instead and avoids the lockout, but overwrites other devices' changes since. To avoid this, don't save while a change's result isn't known. (2) If the new password's write arrives before a save or update notices it, **edits saved after the change was sent can be lost without an error, while `vault.format.dirty` is `false`**. It can arrive before or after the source is locked, and even after an `update()` that still found the old password. If it arrives after the source was unlocked again with the old one, saves and updates fail. Locking it and unlocking with the new password works, but **edits made after the change was sent are lost, even if they had been saved**. While the source is still unlocked, `write()` keeps them (it writes with the password in use, which also works after a lock or restart, and overwrites other devices' changes since); otherwise copy or export them before locking. (3) After a retry with the same password works, or a later request confirms the change, another try can still arrive and undo edits that were saved since it was sent. There's no error: `update()` keeps them in the open vault, but doesn't write them back, and `dirty` is `false`, so locking loses them unless they're saved again first. A late save without a password change can undo edits in the same way. (4) If a different vault replaces this one at the same location while a change's result isn't known, and the master password is changed there too, credentials that are still needed can be removed or not be used. The right password for the vault at that location can then fail with `ErrorCode.VaultMismatch` or `ErrorCode.DecryptionFailed`, but that vault still opens with it: remove the source (keep the vault itself) and add the vault again. To avoid this, check that it's the right vault before changing the password again. (5) Another device's save that lands between the change's last read of the vault and its write is overwritten without an error, as with any crossing save; this window is about twice as long as a save's
     * **Changed behaviour:** while the source is locked, `testMasterPassword()` accepts every password it has credentials for. When `save()`, `update()` or `unlock()` finds out that an earlier change did happen, the source emits `passwordChanged` and `updated`; an error in a listener doesn't make them fail. The change no longer fails if only updating the insights does
   * Attachments could be lost for good when two devices each added a vault's first attachment before syncing, because each device made its own attachments key and a merge kept only one. Now the key in the shared file wins, whatever the devices' clocks say. A key that is made, or kept, when an attachment is added is saved before it is used. The exception: after `update()`, merging a conflict copy or restoring a live snapshot, the open vault can have a key or kept copy that the shared file doesn't have, and the key can then be used before that is saved. Safe keys are also kept in the encrypted vault (attributes named `BC_ATTACHMENTS_KEY_<vault ID>_<UUID>`), and an attachment that doesn't open with the main key is tried with the kept ones. Kept keys with another vault's ID, which an import by an older version can copy into a vault, are never used. Saving an outdated vault facade no longer deletes or replaces the key, and reading an attachment no longer makes one. Kept keys only decrypt attachments and never become the main key, but a safe one also stops an unsafe main key from being used (see below); if a vault has no main key that can be used, a new one is made. A vault that already has a single safe key keeps a copy of it when this version next adds an attachment, and otherwise doesn't change. Reading an attachment isn't enough: until then, a device with an older version that hasn't synced can still replace that key, and the attachments made with it no longer open. Versions before this one keep the new attributes when they merge, but still only open attachments made with the main key, and can delete the attributes when they save an outdated vault facade. This version doesn't recover attachments whose key was lost earlier. A key of one repeated character, which web builds before 8.0.0 could make, is never kept, never replaces a safe key and is never used beside a safe kept key (even if an older version makes it the main key again), because anyone can guess it; once a vault has a safe key, attachments made with the unsafe one no longer open. A vault whose only key is unsafe still uses it
   * A vault that holds an entry of a type this version doesn't know (made by a newer app, eg. an Access Token) failed to open, because making its facade threw for that one entry (B-838). Such an entry now opens with its title and every other value as fields, and keeps its type, so saving it changes nothing else. Creating a new entry of an unknown type still fails.
   * Opening or merging a Format A vault with a line holding many quoted values could block the app for seconds to minutes, because each quoted value made the parser search the line from the start again (B-753). The line is now read in one pass; the result is the same

## v8.1.1 (CodeKunde fork, 2026-11-27)

 * **Changed**:
   * Published on npm as `@buttercup-fork/core`, staged from GitHub Actions through trusted publishing with provenance (`publish.yml`, started by hand); the package name `buttercup` on npm stays upstream's. Install it as `npm install buttercup@npm:@buttercup-fork/core` so imports stay `buttercup` (see the README, which also lists the `overrides` to copy into your own project)
   * The four forked libraries now come from npm instead of git: `@buttercup-fork/channel-queue` 2.0.0, `@buttercup-fork/dropbox-client` 3.0.0, `@buttercup-fork/googledrive-client` 3.0.0 and `@buttercup-fork/onedrive-client` 0.1.0, installed under their old `@buttercup/...` names, so the source is unchanged. Their code is the same as the git commits 8.1.0 used (only their package names and publishing changed), and the built `dist/` differs from 8.1.0's only by the size-limit fix below. The `@buttercup/fetch` override points at `@buttercup-fork/fetch` 0.4.0 on npm. The lockfile has no git dependencies left, so npm 12 installs it without `--allow-git`
   * The TypeScript configs name NodeJS' types (`"types": ["node"]`). TypeScript 6 includes no `@types` packages by default, and the build had found NodeJS' types only through the old git copy of onedrive-client, whose typings imported `node-fetch`
 * **Security**:
   * The WebDAV datasource's 200 MB size limit now also holds when the `webdav` client runs on `node-fetch`, which it does on NodeJS when it gets upstream's `@buttercup/fetch` 0.2.1 (a project that installs this library without copying its `overrides`). A `node-fetch` body is a NodeJS stream, not a web stream, so the download was read in full before its size was checked; it is now read with a byte count and stopped once it passes the limit, like a web stream. Desktop and the cli were not affected (their own overrides give `webdav` the fork's fetch, which uses NodeJS' built-in `fetch`), and neither were browsers (B-831)

## v8.1.0 (CodeKunde fork, 2026-11-26)

 * **Changed**:
   * Login entries have a built-in **URL** field (optional), so apps no longer need a separate Website type: the only difference was that field. A Login with an address is matched to its site by the browser extension, which reads URL fields by name. A stored Website entry gets the same fields as a Login and keeps its stored type, so vaults opened by older apps are unchanged. A Login that already has a custom field named `URL` (any case other than `url`) shows it as the URL field, without copying or renaming the property. `EntryType.Website` and its `ENTRY_TYPES` entry stay for reading old vaults.

## v8.0.0 (CodeKunde fork, 2026-11-24)

 * **Breaking**:
   * Requires NodeJS 22 or newer (was 14+). NodeJS 14 to 20 are end-of-life and no longer receive security fixes (20 since April 2026), and current releases of several dependencies need 22+. CI now tests on NodeJS 22 and 24
   * The web build no longer exports `LocalFileDatasource` or `localFileClient`, and the `localfile` datasource type is gone. They reached vault files through Buttercup Desktop's Secure File Host on `localhost:12821`, which desktop has removed; no current app used them (the browser extension talks to desktop's browser access API instead)
 * **Security**:
   * Vault encryption no longer depends on the unmaintained `iocane` package (last release 2023-12) or on `pbkdf2`, `duplexer` and `stream-each`: it lives in `source/crypto` and uses NodeJS' `node:crypto` and the browsers' WebCrypto directly. The format is unchanged byte for byte: every earlier vault (AES-CBC with HMAC, AES-GCM, the older four-part strings, binary attachments) still opens, and new encryption is still AES-256-GCM with PBKDF2-SHA256, so earlier versions can read what this one writes. Known-answer vectors and an independent `node:crypto` reference decryptor pin the format, and differential tests check it against `iocane` (now a dev dependency) in both directions, in NodeJS and in the browser. A vault that asks for more than 10,000,000 derivation rounds is refused before any key is derived (the count is read from the unauthenticated header)
   * The browser/React Native build's `crypto/v1/randomString` never filled its array of random values, so it returned one character repeated (`AAAA...`). Its only caller makes the 48-character attachments key, so a vault whose attachments were first added by a web-build app got a publicly known attachments key. It now draws from `crypto.getRandomValues` (unbiased) and throws if that is missing. NodeJS (desktop) was not affected. Vaults that already hold an all-one-character attachments key are not re-keyed yet
   * `pbkdf2` override raised to `^3.1.7` (3.1.6 and older: a long password is rehashed on every iteration, a denial of service); production `npm audit` is clean
   * Cleared 9 of 10 `npm audit` findings (5 critical, 2 high, 2 moderate, 1 low) via `overrides`: `pbkdf2` (now reached only through `iocane`, a dev dependency, since vault key derivation moved into `source/crypto`; the override stays so a dev install is clean too), `sha.js`, `min-document`, and a nested `webdav > minimatch` override. The remaining `uuid` finding is fixed by the bump below.
   * `npm audit` is now clean (0 findings). Bumped `uuid` 9 → 14 (GHSA-w5hq-g745-h8pq; used only for internal ID generation, not part of the public API; now ESM-only, imported the same way in the NodeJS and web builds). Dev tooling: `mocha` 10 → 12 (its `serialize-javascript` dependency had a high-severity RCE advisory, GHSA-5c6j-r48x-rmvq), and test coverage moved from `nyc` to `c8` (V8's built-in coverage), since even the latest `nyc` still depends on a vulnerable `uuid` through `istanbul-lib-processinfo`. `nyc` never measured the ESM build (its reports were 0%), so coverage is now a separate `npm run test:coverage`; `test:node` runs without instrumentation, as before.
   * Two advisories published after the clean audit above, both reached through `webdav`, are cleared, so the production `npm audit` is clean again: `fast-xml-parser` 5.11.1 → 5.12.1 (GHSA-474x-hrwr-fgx4, low: quadratic CPU time on a WebDAV server's reply with an unterminated tag) and the `webdav > minimatch` override raised from `^10.2.6` to `^11.0.9` (GHSA-g3hv-75wg-m249, moderate: denial of service through glob patterns; every 10.x release is affected). `webdav` uses `minimatch` only for its `glob` option, which core does not pass; its results are unchanged under 11.
   * Raised the PBKDF2 derivation round count from 125,000 to 600,000 (`CRYPTO_PBKDF2_ROUNDS`), OWASP's current recommendation for PBKDF2-HMAC-SHA256 (an earlier step in this release went to 250,000). Fully backwards compatible - the round count is stored per-vault in the encrypted blob's own header, so existing vaults keep decrypting exactly as before and move to the new count on their next save (buttercup/buttercup-core#325). One derivation takes about 75 ms at 600,000 on a current desktop CPU (33 ms at 250,000); an unlock or save runs two or three derivations, about 0.25 s in all on that CPU.
   * New salts for the key derivation have 144 random bits (18 bytes, 24 base64 characters; were 72 bits, 12 characters), above NIST SP 800-132's minimum of 128. The salt is stored with each ciphertext and read at any length, so earlier vaults open as before, and earlier versions (and `iocane`) can read what this one writes; the tests check both.
   * Switched default vault encryption from AES-CBC (+ separate HMAC-SHA256) to AES-GCM, an authenticated cipher with hardware acceleration and a smaller/simpler attack surface. Also backwards compatible for the same reason - the algorithm used is stored per-vault in the header, so existing CBC-encrypted vaults keep decrypting fine (buttercup/buttercup-core#201).
   * Encrypted strings and files with a malformed header are now refused the same way on NodeJS and in the browser: an initialisation vector that is not 16 bytes of hex, an authentication tag that is not exactly 16 (AES-GCM) or 32 (AES-CBC) bytes of hex, or content that is not canonical base64. Before, a longer tag that swallowed the end of the content opened in the browser only, and an invalid base64 character opened on NodeJS only. Nothing could be forged this way (the password was still needed), and vaults written by any earlier version are unaffected.
   * Fixes from the review of that encryption code: encrypted text of about 4 MiB or more could be written but not opened again (the check for canonical base64 ran out of stack; it is now a linear loop, same rules); decrypted text no longer loses a leading U+FEFF character; a binary file whose encrypted content happens to hold the border bytes followed by a length that reaches the end of the file is no longer refused as corrupt (a false end of content is skipped when what follows is not a footer); and a number of derivation rounds that is not a whole number from 1 to 10,000,000 is refused when encrypting, in NodeJS and in the browser alike (the browser used to write a fractional count that its own binary reader refused).
   * Finding entries for a web address (`searchByURL`, used for autofill) no longer treats a longer host name as a subdomain just because it ends with the same letters: an entry for `example.com` was offered on `evilexample.com`, and one for `bank.co.nz` on `notbank.co.nz`. Host names are now compared label by label (lowercase, without a trailing dot, non-ASCII names as punycode); IP addresses and `localhost` must match exactly. Unchanged: subdomains still match in both directions, the port must still be the same, and the scheme is still ignored
   * Finding entries for a web address now reads the host the way a browser does: the address part ends at the first `/`, `?`, `#` or `\` (a backslash counts as a slash), so text after one of them can no longer pass for part of the host. Before, `https://evil.com?@example.com` and `https://evil.com#.example.com` (as a page address or as an entry's address) were read as `example.com`, and an entry such as `https://example.com?x=1` or `https://example.com#login` never matched its own site. An address with no host (`https://?@example.com`) matches nothing. Not changed: IPv4 shorthand (`127.1`) and explicit default ports (`:443`) are still compared as written
   * Finding entries for a web address now checks the scheme: an entry saved with an `https://` address is offered only on an `https` page, so a plain `http` page for the same host (for example one answered by an attacker on the network) no longer gets it, and only `http` and `https` pages are offered anything (`ftp:`, `about:` and other schemes get nothing). Entries saved without a scheme or with `http://` still match both `http` and `https` pages; each address an entry holds is checked on its own, so an entry that also holds an `http://` address is still offered on that `http` page. Not changed yet: an entry for a shared hosting name such as `neocities.org` is still offered on its users' subdomains (`alice.neocities.org`), as the public suffix list is not used (B-621)
   * The WebDAV datasource's 200 MB size limit is now enforced. It was passed to the `webdav` client as `maxContentLength` and `maxBodyLength`, which webdav 5.11 ignores, so a hostile or compromised WebDAV server (or a man-in-the-middle on plain http) could send an endless vault or attachment and fill the app's memory. Downloads are now read with a byte count and stopped once they pass the limit (a declared `Content-Length` over it is refused before reading; React Native, which has no response streams, checks the declared length and then the size after reading), and vaults and attachments over the limit are refused before upload. Both fail with the error code `ErrorCode.DataTooLarge` (`DATA_TOO_LARGE`)
   * Merging a vault facade (`consumeVaultFacade` with `mergeMode`, as desktop's import does) no longer keeps links that point at entries already in the target vault. An imported entry could carry a linked property (`BC_ENTRY_PROPERTY_LINK:password` holding an existing entry's ID) or a login entry (`BC_ENTRY_LOGIN_ENTRY`), so a hostile import file that knew an entry's ID showed that entry's password on its own entry, for its own web address, and the next save stored a copy of it. Every merged-in entry gets a new ID, so links are now pointed at the new IDs when their target came in with the same import, and dropped otherwise (the entry keeps its own stored value). This also fixes links between imported entries, which pointed at the old IDs and were broken after every import (B-681)
   * The WebDAV refusal of plain `http` (below, B-684) no longer lets an endpoint through when the platform's `URL` does not work (React Native 0.72 without a polyfill throws, or gives no `protocol` or `hostname`): the endpoint is then read as text, and only `https://` or `http://` to this computer (`localhost`, `127.x.x.x`, `[::1]`, with optional user info and port) is accepted; anything else fails with `ErrorCode.InsecureEndpoint` unless `allowInsecure` is set, including text that is not a URL (B-754)
   * The WebDAV datasource refuses a plain `http` endpoint on another host, which sent the account username and password in clear text to anyone on the network path (shared Wi-Fi, LAN). It fails with the new `ErrorCode.InsecureEndpoint` before any request is made. `http` to this computer (`localhost`, `127.x.x.x`, `[::1]`) is still allowed, and so is any endpoint whose datasource settings have `allowInsecure: true`. A source that already uses such an endpoint fails to unlock with that code; unlocking it with the new option `allowInsecureEndpoint: true` (for the app to pass once the user agrees) stores `allowInsecure` in its credentials, so later unlocks work without the option once the app stores the source again (B-684)
   * Attachments can no longer be written, read or deleted outside the vault's attachments folder. The vault ID (from the vault's own content, so a shared vault could set it) and the attachment ID were joined into the storage path unchecked (`<vault folder>/.buttercup/<vault ID>/<attachment ID>.bcatt`), so a vault ID such as `../../somewhere` made adding an attachment create folders and write a file elsewhere, and removing an attachment could delete another vault's attachment. Both IDs must now be UUIDs (what core and the apps have always generated), checked in `AttachmentManager` and again in the file, WebDAV and Dropbox datasources, and anything else fails with the new `ErrorCode.InvalidStorageID` (`INVALID_STORAGE_ID`) before any file or request. `AttachmentManager#removeAttachment` now deletes only an attachment the entry holds, and fails with "Attachment not available" otherwise (B-685)
 * **Features**:
   * Sign-in entries: an entry for an account you sign in to with another account (eg. "Sign in with Google") can point to that account's entry - `Entry#setLoginEntry(entry | null)`, `getLoginEntry()`, `getLoginEntryLink()` (`{ entryID, title }`, also when broken) and `isLoginEntryBroken()`, plus `Vault#findEntriesUsingLogin(entry)`. The link is stored in a `BC_ENTRY_LOGIN_ENTRY` attribute with a copy of the linked entry's title, refreshed on save, so a broken link (entry trashed or deleted) can still name it. Links to the entry itself, another vault, Trash, or that would loop are refused. New `Vault#findEntriesLinkingTo(entry)` finds every entry that signs in with an entry or has fields linked to its fields, eg. to warn before deleting it. Usage in `docs/GUIDE.md`, "Signing in with another entry" (buttercup/buttercup-core#318)
   * Password expiry: an entry's password can expire a number of days after it was last changed - `Entry#setPasswordExpiry(days)` (`null` removes it), `getPasswordExpiry()`, `getPasswordExpiryTime()`, `hasExpiredPassword(at = now)`, and `Vault#findEntriesByExpiredPassword(at = now)` (outside of Trash; pass a later time for passwords expiring soon). Setting the password to a new value, directly or through an entry facade, stores the change time as a UTC timestamp in a `BC_ENTRY_PASSWORD_CHANGED` attribute (`getPasswordChangedTime()`), which starts the period again; for passwords last changed before that, `setPasswordExpiry` starts the period from now. The period is stored in a `BC_ENTRY_PASSWORD_EXPIRY` attribute. A linked password uses the linked entry's change time. Vault insights gain an `expiredPasswords` count (buttercup/buttercup-core#163)
   * Single-use passwords: an entry can hold a list of passwords used once each, in order (eg. transaction numbers) - `Entry#setSingleUsePasswords(passwords)`, `popSingleUsePassword()` (discards the current password and moves the next one in, returning it, or `null` when none are left), `getSingleUsePasswords()`, `hasSingleUsePasswords()` and `unsetSingleUsePasswords()`. Following the design in the issue, the current password is the entry's normal `password` field and the rest are queued one per line in a `Single-use passwords` field (`Entry.SingleUsePasswordsProperty`, a password field so apps hide it), with a `BC_ENTRY_SINGLE_USE_PASSWORDS` attribute marking the entry. Used passwords stay in the entry's history. Usage in `docs/GUIDE.md`, "Single-use passwords" (buttercup/buttercup-core#118)
   * Field ordering: an entry's fields can be put in a custom display order - `Entry#setPropertyOrder(property, order)` moves one field and shifts the others along (`Infinity` or past the end moves it last), `setPropertyOrders(properties)` sets the whole order at once (eg. after drag and drop; unlisted fields follow), `getPropertyOrder(property)` (`Infinity` when unset), `getPropertyOrders()` (all property names in order), `hasPropertyOrders()` and `resetPropertyOrders()`. Positions are stored in `BC_ENTRY_FIELD_ORDER:<property>` attributes, as proposed in the issue. Fields without a position, eg. added later, come after the ordered ones, and `deleteProperty` removes a field's position. Entry facades follow the order, and `consumeEntryFacade` saves a new order when fields were moved in the facade (a facade whose fields weren't moved writes nothing). Usage in `docs/GUIDE.md`, "Ordering fields" (buttercup/buttercup-core#165)
   * Recovery codes fields: a field can hold a list of recovery codes (eg. 2FA backup codes), each of which can be marked as used - `Entry#setRecoveryCodes(property, codes?)` (without codes, converts the field's current value, one code per line), `getRecoveryCodes(property)` (`[{ code, used }]`), `markRecoveryCodeUsed(property, code, used = true)`, `isRecoveryCodesProperty(property)` and `unsetRecoveryCodes(property)`. The codes are stored one per line as the field's value and the field becomes a password field, so apps without recovery codes support still hide it. Used codes are kept in a `BC_ENTRY_RECOVERY_CODES:<property>` attribute, and stay marked when the list is edited as long as the code is still in it. Usage in `docs/GUIDE.md`, "Storing recovery codes" (buttercup/buttercup-core#317)
   * `Group#getAllEntries()` and `Group#getAllGroups()`: every entry or group inside a group, including its sub-groups at any depth, matching the existing `Vault#getAllEntries()` / `getAllGroups()` (buttercup/buttercup-core#145)
   * Linked entry fields: a field can show the current value of a field on another entry in the same vault, eg. several logins sharing one Google account's password - `Entry#linkProperty(property, targetEntry, targetProperty?)`, `unlinkProperty(property, { keepValue })`, `getPropertyLink(property)` and `isPropertyLinkBroken(property)`. Linked values are read everywhere values are (`getProperty`, `getProperties`, `getURLs`, facades, search), and a linked password isn't counted as reused in vault insights. Editing a linked field, directly or through a facade, replaces the link with its own value and never changes the other entry. The link is stored in a `BC_ENTRY_PROPERTY_LINK:<property>` attribute, and the field also stores a copy of the value, refreshed on save, so apps without link support still show a real value. If the other entry is trashed or deleted, or loses the field, the link is broken and the field shows its last synced value. Links to another vault, to Trash, to a missing field, or that would loop are refused. Usage in `docs/GUIDE.md`, "Linking a field to another entry" (buttercup/buttercup-core#223)
   * Entry type filters, alongside tags: `Vault#getAllEntryTypes()` (the types in use, eg. for offering filter options) and `Vault#findEntriesByType(type)`, and a `type:<entry type>` search filter for `searchByTerm` (eg. `type:credit_card`, also written `type:creditcard`), which combines with `#tag` filters and search text. Several types match any of them. Unknown types, eg. `type:foo`, are searched as plain text (buttercup/buttercup-core#225)
   * Translated default groups: new vaults can be created with the "General" and "Trash" groups titled in the user's language - `VaultSource#unlock(credentials, { initialiseRemote: true, defaultGroupTitles: { general, trash } })`, or `Vault.createWithDefaults({ groupTitles: { general, trash } })` (it also still takes a vault format on its own, as before). Trash keeps working under any title, since it's identified by its role attribute. Omitted or empty titles fall back to "General"/"Trash"; existing vaults are unchanged (buttercup/buttercup-core#191)
   * Merging sync-service conflict copies: when two devices change a synced vault file at once, services like Dropbox keep the other version as eg. `vault (Jane's conflicted copy 2026-09-24).bcup`. New `findConflictCopies(vaultFilename, filenames)` / `isConflictCopy()` recognise Dropbox, Nextcloud, ownCloud, Syncthing and Seafile conflict names, and the new `VaultSource#mergeFromCredentials(credentials)` merges such a copy into the unlocked vault the same way remote changes are merged on save (the copy may use a different password). It refuses a file that is a different vault (`ErrorCode.VaultMismatch`) or in the other vault format (`ErrorCode.VaultFormatMismatch`, since converting would let the copy's stale values win). Usage in `docs/GUIDE.md`, "Merging conflict copies" (buttercup/buttercup-core#243)
   * Error codes: errors now carry a machine-readable code, read with the new `getErrorCode(err)` export (compare against the exported `ErrorCode` enum) instead of string-matching messages. A wrong password (or tampered vault/attachment content) gives `ErrorCode.DecryptionFailed` - across AES-CBC and AES-GCM vaults, in both NodeJS and the browser, and through `VaultSource#unlock`'s error wrapping. That includes a wrong master password on `VaultSource#unlock`, which fails while the source's stored credentials are decrypted (`Credentials.fromSecureString`), before the vault file is read (B-117). Non-vault content gives `ErrorCode.InvalidVaultSignature`. Existing messages are unchanged apart from a `Failed decrypting vault: ` (or `Failed decrypting credentials: `) prefix on decryption failures (buttercup/buttercup-core#66)
   * OneDrive datasource (`OneDriveDatasource`, type `"onedrive"`) using the Microsoft Graph API through the new dedicated `@buttercup/onedrive-client` library (fetch + `hot-patcher`, created via the `net/onedrive/v1/newClient` app-env property, like Dropbox), following the upstream pattern of one small in-house client per storage provider. Vault files are referenced by drive item `fileID` or by `path` (saving to a new path creates the file). Token refresh follows the Google Drive pattern: on a 401, the `DatasourceAuthManager` handlers for `"onedrive"` run and the request is retried once. Optional `endpoint` for national clouds. `@buttercup/onedrive-client` also provides the Microsoft sign-in (`OAuth2Client`, with PKCE) that applications need to obtain tokens (buttercup/buttercup-core#302, #332)
   * Attachment support for `DropboxDatasource` and `GoogleDriveDatasource` (`supportsAttachments()` is now `true` for both). Requests go through each client's own patchable `request` method, so application patches apply to attachments too. Downloads return a `Buffer` in NodeJS and an `ArrayBuffer` in the browser (new `encoding/v1/arrayBufferToBufferLike` app-env property), like WebDAV.
     * Dropbox: stored next to the vault like file/WebDAV vaults (`<vault folder>/.buttercup/<vault ID>/<attachment ID>.bcatt`). Supports the browser "compat" request mode.
     * Google Drive: stored in `/.buttercup/<vault ID>/` at the Drive root. Drive is ID-based, and clients using the `drive.file` scope (eg. the browser extension) can only see files the app created, so attachments live in folders Buttercup creates itself rather than next to the vault. As with vault load/save, a 401 runs the `"googledrive"` auth handlers and retries once. (buttercup/buttercup-core#276, #277)
   * `VaultSource#restoreOfflineCopy()`: after unlocking from the offline copy (`unlock(credentials, { loadOfflineCopy: true })`), writes that copy back to the remote, replacing what is there, eg. a vault file cut off by an interrupted write, and makes the vault editable again. The remote isn't read or merged first, so changes saved elsewhere since the copy was stored are lost. Until now an offline copy could only be viewed: saving it read the damaged remote first and failed, and Format B vaults ignored the read-only flag
   * `VaultSource#lock({ force: true })`: locks without waiting for a save or update that is still running, eg. when a stalled WebDAV or cloud connection never answers. Until now such a request blocked every later save, and the lock, for good, and the vault couldn't be locked until the app restarted. A forced lock drops what was running or queued: those calls reject with the new `ErrorCode.SourceLocked`, and unsaved changes are lost. The request itself can't be cancelled; if it ever finishes, it no longer touches the vault, also after it was unlocked again. `lock()` without `force` still waits, as before
 * **Documentation**:
   * Added a task-oriented usage guide (`docs/GUIDE.md`): creating/opening a vault through `VaultManager`/`VaultSource`, then listing, reading, finding, creating, updating and deleting entries, plus saving/locking and the other storage backends. Every example was run against the real build (buttercup/buttercup-core#298, #342)
   * Generated API reference (`docs/api/`) from the source's TSDoc comments using TypeDoc + `typedoc-plugin-markdown`, via `npm run docs`. This replaces the old `generate:docs` script, which ran `jsdoc2md` over `source/**/*.js` and produced nothing since the source moved to TypeScript. `_`-prefixed internal members are left out. `VaultSourceSaveOptions`, `ConsumeEntryFacadeOptions` and `AppEnvMapper` are now exported (type-only), since public method signatures already referenced them
   * Documented hiding a custom field's value in the apps, like a password: `entry.setPropertyValueType(property, EntryPropertyValueType.Password)`. Field value types, added after the request, already cover it, so no new attribute was added. See `docs/GUIDE.md`, "Hiding a custom field" (buttercup/buttercup-core#136)
 * **Types** (TypeScript `"strict": true` is now on; no runtime changes unless listed under Bugfix):
   * Types that were `any` are now specific, eg. `GoogleDriveDatasource#save` returns `Promise<string>`, `registerDatasource`'s flags are `{ open?: boolean }`, `MemoryStore.attachments` is typed
   * Now include `null` where the value really can be null: `EntryFacade.id` (new facades, like `GroupFacade.id` already), `VaultInsights.longPassLen`/`shortPassLen` (no passwords), `AttachmentManager#getAttachmentDetails` (not found, as documented), `VaultComparator#calculateDifferences` (no common base, as documented), the `VaultFormat` `find*` methods, `EntryChange.ts`/`value` and `FormatBValueHistoryItem` (legacy/converted history)
   * `Entry#getProperty()` gets overloads like `getAttribute()`: no argument returns `PropertyKeyValueObject`, a property name returns `string | undefined`
   * `BaseSearch` is generic (`BaseSearch<Vault>`, `BaseSearch<VaultFacade>`)
   * Unchanged on purpose, to avoid breaking strict apps: `VaultSource#vault` / `#attachmentManager` and `VaultItem#vault` stay non-null although they're `null` while locked/cleaned up
   * Built with TypeScript 6. The NodeJS build type-checks with `moduleResolution: "nodenext"` (Node's real ESM rules), the web build with `"bundler"`, replacing the deprecated `"node"` (removed in TypeScript 7). `eventemitter3` is imported by its named export, which is the same class, so `Vault`, `VaultSource`, `VaultManager` etc. still extend the same `EventEmitter`
 * **Dependencies**:
   * `fuse.js` 6 → 7 (search); same options, search tests unchanged
   * Removed `is-promise`: its one check is now inline
   * `layerr` 2 → 3 (error wrapping): only removes `Layerr#cause()`, which neither core nor the apps call
   * `crypto-random-string` 5 → 6 (NodeJS random strings): same API, needs NodeJS 22+
   * `pako` 1 → 3 (vault compression). pako 2+ dropped "binary string" output, which Format A's compression v1 stores, so core now converts gzip bytes to and from binary strings itself (`source/tools/binaryString.ts`), exactly as pako 1 did. Existing Format A vaults open unchanged, and vaults saved now open with older versions of core. New tests decompress stored pako 1 output. The compressed bytes can differ slightly from pako 1 (newer zlib encoder), but both are standard gzip and decompress to the same text
   * HTTP requests (Dropbox, Google Drive, OneDrive, WebDAV) now use NodeJS's built-in `fetch` instead of `node-fetch`. `@buttercup/dropbox-client` and `@buttercup/googledrive-client` now come from the CodeKunde forks, which use `fetch` directly, and `@buttercup/fetch` is overridden with the CodeKunde fork (0.3.0), which re-exports the built-in `fetch` on every platform. `node-fetch` is still installed because `webdav` lists it as a dependency, but nothing uses it
   * Browser specs run with Web Test Runner instead of Karma, which is deprecated and was the last source of the deprecated `glob` 7, `rimraf` 3 and `inflight`. webpack still bundles the specs with the web build's config (`webpack.test.config.cjs`), so the same code is tested; CI runs them in Chrome and Firefox (Playwright's build) as before. `npm run test:web` locally uses Chrome only
   * `@buttercup/channel-queue` 1.5 → 2.0.0, from the CodeKunde fork (git): ESM, needs NodeJS 22+; a failed task no longer leaves its time-limit timer running, and the parallel channel fills free slots (B-561, B-586 to B-590, B-662). Core only calls `channel(name).enqueue()`, which is unchanged
   * The storage clients from the CodeKunde forks are updated to their reviewed versions: every request has a time limit. Dropbox leaves the query string out of its error details and follows the listing cursor, so folders with many files are listed in full (B-632 to B-634); Google Drive encodes file IDs in the address, refuses `.` and `..`, and leaves trashed files out of listings (B-636 to B-638); OneDrive refuses `.` and `..` path segments, sends its token only to `https` Graph hosts, keeps page links on the endpoint and caps the pages, leaves the query string out of its error details, and its sign-in requires state and PKCE and refuses a token reply without an access token (B-641 to B-648)
 * **Bugfix**:
   * Credit cards: the Card Number field is now a hidden (password) field like the CVV, so apps no longer show it in clear; cards saved before show hidden too (B-715). Its format takes up to 19 digits in groups of 4: with the old 4-4-4-4 format an app that applies it while typing (desktop) cut a longer card number off at 16 digits (B-716)
   * Format A: when two devices moved groups into each other (one moved group 1 into group 2, the other group 2 into group 1), the next save's merge replayed both moves and both groups, with every entry in them, dropped out of the vault without an error. A move of a group into itself or into one of its own subgroups is now skipped, so the first device's move stands and nothing is lost; this also covers moving a group into itself (B-689)
   * Format A: after one device deleted a group and another moved an entry or a group into it, every save on the second device failed with `Invalid group ID` (the merge's clean-up read the moved item's ID where it meant the target group's). The move into the deleted group is now dropped, so the item stays where it was and saving works again (B-690)
   * Format B: a property or attribute deleted on one device was not seen as a change by another (deleting sets only the value's deletion time, which the comparison skipped), so `localDiffersFromRemote()` returned `false`, and a save there without edits of its own wrote the deleted value back into the file, for example an old PIN the user had removed. The comparison now counts a different deletion time, on the value and on its history, as a change, so the save merges the deletion in (B-691)
   * Format B: a vault whose groups formed a parent loop (a group that is its own parent, or two groups that are each other's parent, from a broken or crafted file or from `moveTo` onto the group itself) froze the app on its first Trash check, search or group lookup, because every walk up the parent chain ran forever. The walks (`Group#findGroupByID`, `findGroupsByTitle` and `getAllGroups`, finding a group's entries at any depth, `getEntryPath`, `getEntryFacadePath`) now stop at a group they have already seen; opening the vault re-attaches one group of each loop to the orphans group so everything in it can be seen again; and `Group#moveTo` refuses to move a group into itself (B-692)
   * Merging a vault facade (`consumeVaultFacade` with `mergeMode`, as desktop's import does) no longer deletes the target vault's own attributes. The imported vault has none, so every import removed them all, including the attachments key: afterwards every existing attachment failed to decrypt, and the next read saved a new key (B-672)
   * Saving or updating a vault no longer merges in a different vault found at its remote. When the file or cloud copy had been replaced with another vault that opens with the same master password (another of the user's vaults, or a reused password), Format B merged the two into one vault with the other vault's ID and wrote it back, and Format A failed with an unclear error. Both now fail with `ErrorCode.VaultMismatch` and leave the open vault and the remote unchanged, as merging a conflict copy already did. The check reads the remote vault once more when it has changed (about 11 ms for 5,000 entries in Format B, about 1.8 s in Format A, measured on NodeJS 24) (B-683)
   * Setting a field to the value it already has no longer adds a history entry: the field's current value showed up as a "previous value" (eg. right after creating an entry in the desktop app). Applies to entry properties in both formats, and to Format B attributes
   * Format B: a field that was deleted and then set again lost its deletion from `Entry#getChanges`, so the field's history no longer said it had been removed. The deletion is now kept with the value it removed (an optional `deleted` time on the history item), merges keep it, and the value written afterwards counts as created again - the same list as Format A
   * Format B: merging two copies of a vault (eg. on save, after another device changed it) added each field's current value to its own history, so it showed up as a previous value. A merge now only keeps values that really came before
   * Changing a field's type through an entry facade (eg. Note to Password) was undone on save when the field already had a type: the facade also carries the type as a `BC_ENTRY_FIELD_TYPE:<field>` attribute field, applied after the field, which wrote the old type back. That attribute field now follows the field's `valueType` (buttercup-desktop#1218). Renaming or deleting a field (`Entry#deleteProperty`, also through a facade) now removes its type attribute too, so a field added later under the old name no longer inherits the type, and consuming a facade removes type attributes already left behind by fields that no longer exist
   * Locking a vault twice at the same time (eg. from the browser extension while the app also locks it) left it "unlocked" with no vault, and it couldn't be unlocked again until the app restarted ("Source in invalid state (unlocked)"). `VaultSource#lock()` checked the state before queueing, so both calls passed and the second failed half-way. A lock queued behind another one now does nothing (buttercup-desktop#1317)
   * `FileDatasource` no longer leaves a half-written vault file behind: it writes a temporary file next to the vault, flushes it to disk and renames it over the vault. Writing in place left a cut-off vault when the app was killed, the power went or a sync tool copied the file mid-write, and such a vault no longer unlocks ("Failed deriving key: Salt must be provided", [buttercup-desktop#1233](https://github.com/buttercup/buttercup-desktop/issues/1233)). The file's permissions are kept, a read-only vault is still refused, and when the vault can't be replaced (Windows: another program holds it open, after a few retries; or the folder doesn't allow new files) it is written in place as before. `save()` now resolves with the encrypted content, as its type always said.
   * `Vault#emptyTrash()` returned `undefined` instead of the vault when there was no Trash group (documented as returning self)
   * `TextDatasource#hasContent` returned `""` instead of `false` for empty content
   * `VaultFacadeEntrySearch` returned entries in Trash (and in groups inside Trash), unlike `VaultEntrySearch` - upstream left this as a `@todo` with the tests skipped. Trash is now excluded, and the two skipped tests run
   * Saving failed with `TypeError: Cannot read properties of null` after another device permanently deleted an entry or group (deleted from Trash, or skipping Trash) that was still loaded on this device - in both vault formats, and every later save failed the same way until the vault was reopened. Merging in the remote changes left the deleted items behind in the `Vault` with no data. `Vault` now drops items a merge removes
   * `Vault#findEntriesByTag` logged `"SEARCHING"` plus the vault's entire tag map (entry IDs and tags) to the console on every exact-match call - a debug leftover from upstream
   * Format B lost edits and deletions when the system clock went backwards (NTP corrections, VM/WSL clock sync, a user fixing their clock). Merges keep the value with the later timestamp, so an edit stamped earlier than the value it replaced was reverted by the next save's merge, and a deletion stamped earlier than the value's last update was undone. Writes are now always stamped later than the value they replace, and deletions no earlier than its last update, whatever the clock says. This was the cause of intermittent CI failures in `VaultSource` "saves changes" and merging "does not duplicate a renamed entry property" on this fork's CI host, whose clock steps back by around 5s every few tens of seconds
   * Format B: setting a property or attribute that had been deleted left it hidden (its deletion marker wasn't cleared) until a later merge happened to clean it up. Writing a value now un-deletes it
   * Format B vault merge (`mergeValues` / `cloneValue`) discarded each property/attribute's deletion tombstone, so a delete was undone by the next save's merge - deleted entry fields reappeared and renamed fields were duplicated (buttercup/buttercup-desktop#1342)
   * `findGroupsByTitle` threw if a group's title was `undefined` (e.g. a legacy nameless group) (buttercup/buttercup-mobile#153)
   * `VaultFormatB#deleteEntry`/`#deleteGroup` threw when permanently deleting an item (e.g. from Trash) on a vault persisted before deletion tombstones existed, since `execute()` can replace `this.source` wholesale and drop the `del` key (buttercup/buttercup-mobile#334)
   * `isOTPURI` rejected valid `otpauth://` URIs containing a literal space in the label (e.g. `"Slack (workspace)"`) - some real-world OTP QR generators don't percent-encode spaces. Now only rejects newlines (buttercup/buttercup-core#278)
   * `TextDatasource`'s constructor called `restrictPurposes()` on the caller's own `Credentials` instance, silently stripping `PURPOSE_DECRYPT_VAULT`/`PURPOSE_ENCRYPT_VAULT` from it - breaking a later `.load()`/`.save()` call reusing that same instance (exactly the pattern the README's own usage example follows) with `"Provided credentials don't allow vault decryption"`. The call was dead weight (checked nowhere else in the codebase) and has been removed. Also fixed the README's `.then(Vault.createFromHistory)` example, which didn't match `.load()`'s actual `{ Format, history }` return shape (buttercup/buttercup-core#326)
   * Tightened `VaultEntrySearch`'s fuzzy-match threshold (`0.5` → `0.4`) - it was loose enough to return clearly unrelated results (e.g. searching `flickr` could surface `slack.com`, matching on scattered/disjoint characters rather than anything meaningful) (buttercup/buttercup-core#305)
   * `consumeVaultFacade`/`consumeEntryFacade` in merge mode now strip entry attachment attributes (`BC_ENTRY_ATTACHMENT:*`) instead of copying them across - attachment data isn't part of a facade (only its metadata is), so merging an entry from another vault (e.g. importing) left dangling attachment references pointing at data that was never actually transferred (buttercup/buttercup-core#283)
   * Field and attribute names that exist on every JavaScript object (`toString`, `constructor`, `hasOwnProperty`, `valueOf`...) broke vaults. In Format B (the default for new vaults) setting one threw `Cannot read properties of undefined (reading 'unshift')`, so a custom field called `toString` couldn't be saved, and merging or comparing vaults misread them. In Format A a field called `hasOwnProperty` broke reading, deleting and saving. Both formats, and the entry, group and vault getters, facades and merge/compare code, now only look at the vault's own names. `__proto__` can't be stored safely, so setting it now throws an error with the new `ErrorCode.InvalidPropertyName` (vaults that already contain it still open)
   * `VaultFormatA#getEntryChanges` set a deletion's `value` through an always-true condition (`type === Created || Modified`). The output doesn't change (a deletion's `value` is still `null`, as in Format B), but it is now explicit
   * Large vaults and imports were very slow: after every single change (each property or attribute written), `Vault` rescanned all groups and entries with a lookup per item and recomputed every entry's tags, so building or merging a vault was roughly O(n^3). Importing ~2,000 1Password items froze desktop until the OS offered to force-quit (buttercup/buttercup-importer#67). The item lists are now brought up to date when next read, with ID sets, and the tag map is rebuilt only when tags are read. 1,000 entries: 22.6 s → 0.45 s to build and merge; 2,000: 1.6 s
   * Large vaults were still slow to edit: `Entry#getGroup()` searched every entry in the vault for the entry's own record, and `Group#getEntries()` called it for every entry in the vault, so listing one group's entries was O(n^2), and building or applying a vault facade (what desktop does on each save) did that for every group. Both now read the parent ID the entry's record already holds. On a 5,000-entry vault, one edit's facade round trip (create, apply, save) went from about 14 s to 2.4 s
   * `Entry#getChanges` (the entry facade's `_changes`) now means the same in both formats: a field's **previous values**, oldest first, plus a deletion marker. Format A also listed the current value, so the desktop "Previous Value" dialog showed it as a previous one. Format B listed its history newest first and dropped the last value of a deleted field
   * Converting a Format A vault to Format B copied the field history with the current value included and in the wrong order (oldest first, where Format B keeps newest first). Converted history is now previous values only, newest first. Vaults converted before this fix keep their mixed-up history

## v7.7.1
_2024-05-12_

 * **Bugfix**:
   * `group` parameter in `createGroupFacade` was not optional

## v7.7.0
_2024-03-18_

 * WebDAV automatic auth type detection

## v7.6.0
_2024-02-06_

 * `VaultSourceEntrySearch` for searching vault sources rather than vaults/facades

## v7.5.0
_2024-01-29_

 * [#224](https://github.com/buttercup/buttercup-core/issues/224) Entry **tags**

## v7.4.0
_2023-12-09_

 * `Credentials` master password handling upgrade
   * [#336](https://github.com/buttercup/buttercup-core/issues/336) CVE-2023-41646

## v7.3.0
_2023-11-11_

 * Update dependencies

## v7.2.4
_2023-07-16_

 * React-Native entry point in `package.json`

## v7.2.3
_2023-05-12_

 * **Bugfix**:
   * [#333](https://github.com/buttercup/buttercup-core/issues/333): Unable to save Format B vaults ("Cannot read properties of undefined (reading 'e')")

## v7.2.2
_2023-05-12_

 * **Bugfix**:
   * Format B vaults unable to be opened: "Cannot read properties of undefined (reading 'e')"

## v7.2.1
_2023-05-11_

 * Removed Format A merge skipping check (was for performance) to ensure stability
 * **Bugfix**:
   * Saving Google Drive vaults would write "Untitled" files and never update original vault ([Buttercup Desktop issue](https://github.com/buttercup/buttercup-desktop/issues/1208))

## v7.2.0
_2023-05-11_

 * **Major changes**
   * Default format changed from **A** to **B**
 * Connect vault format optimisation to unlock process
 * Improve format merging during saving (deleted items)
 * **Bugfix**:
   * [#329](https://github.com/buttercup/buttercup-core/issues/329): Unable to empty trash

## v7.1.1
_2023-02-19_

 * **Bugfix**:
   * `VaultManager` missing vault source live snapshot handling

## v7.1.0
_2023-02-18_

 * Vault source live snapshots

## v7.0.0
_2023-02-13_

 * **Major Update**
   * ESM
   * Node v12 support dropped
   * Google Drive shared folders and files support
   * **Bugfix**:
     * [#321](https://github.com/buttercup/buttercup-core/issues/321): Format B merging ignores entry parent changes

## v6.17.0
_2023-01-09_

 * Dependency updates & audit

## v6.16.5
_2022-09-03_

 * Dropbox client upgrade: Global compat fix for CORS hack

## v6.16.4
_2022-09-03_

 * Dropbox client upgrade: Compatibility for CORS hack

## v6.16.2
_2022-08-31_

 * **Bugfix**:
   * Dropbox client updated: Bad `headers` option type

## v6.16.1
_2022-08-31_

 * Dropbox client update for custom headers

## v6.16.0
_2022-08-30_

 * New Dropbox client, for compatibility

## v6.15.3
_2022-08-29_

 * **Bugfix**:
   * Prevent setting Google Drive refresh token if empty (unavailable)

## v6.15.2
_2022-08-16_

 * **Bugfix**:
   * Saving new properties in format B vaults throws error

## v6.15.1
_2022-08-15_

 * **Bugfix**:
   * Transfer history in format A -> B conversion

## v6.15.0
_2022-08-03_

 * `VaultSource#convert` method for converting vault format

## v6.14.0
_2022-05-25_

 * Dropbox client upgrade for Node / Web compatibility

## v6.13.1
_2022-04-13_

 * Dropbox client improved web compatibility

## v6.13.0
_2022-04-12_

 * Dropbox client improved web compatibility

## v6.12.0
_2022-02-14_

 * `Credentials#setCredentialsData` and `Credentials#getCredentialsData` for setting and getting credentials data in closed environments
 * `Credentials#getData` deprecated

## v6.11.0
_2022-02-13_

 * Format A/B signature test methods

## v6.10.0
_2022-02-07_

 * `init` method app env map method for modifying individual properties

## v6.9.1
_2022-01-31_

 * **Bugfix**:
   * `VaultSource#save` correctly detecting saved content

## v6.9.0
_2022-01-31_

 * `VaultSource` `save` options parameter, with `storeOfflineCopy` (default `true`)

## v6.8.2
_2022-01-30_

 * `cowl` upgrade for `Layerr` info pass-through

## v6.8.1
_2022-01-30_

 * **Bugfix**:
   * Revert `is-in-browser` for `cowl`

## v6.8.0
_2022-01-30_

 * Improved `VaultSource#unlock` stability
   * Bugfix: `cowl` request dependency update to fix request failures when offline

## v6.7.0
_2022-01-17_

 * `TextDatasource.sourceID` for tracking parent `VaultSource`

## v6.6.0
_2021-11-09_

 * Explicit datasource config types
 * Datasource config exports

## v6.5.0
_2021-10-21_

 * `Entry#getPropertyValueType`
 * `Entry#setPropertyValueType`

## v6.4.0
_2021-10-18_

 * Search results include `groupID`

## v6.3.0
_2021-10-03_

 * `VaultSource#rename`

## v6.2.0
_2021-08-17_

 * `setEntryFacadePropertyValueType` For setting facade entry property value types
 * Exposed `getEntryPropertyValueType` and `setEntryPropertyValueType` helpers

## v6.1.0
_2021-08-14_

 * `createEntryFromFacade` for creating new entries from facades

## v6.0.0
_2021-06-06_

 * **Major release** (breaking changes)
   * My Buttercup support removed
   * New `iocane` version: New attachment encoding
   * Attachment support for WebDAV datasource

## v5.13.1
_2021-05-18_

 * **Bugfix**:
   * Merging Format-A vaults would break due to incorrectly modified PAD IDs
   * Decryption would break if the file contents contained a new-line

## v5.13.0
_2021-04-07_

 * `VaultSource#testMasterPassword`

## v5.12.2
_2021-03-21_

 * **Bugfix**:
   * `VaultManager` auto-update race condition

## v5.12.1
_2021-03-16_

 * `getEntryPath` and `getEntryFacadePath` helpers

## v5.12.0
_2021-03-16_

 * Search result `entryType` property

## v5.11.0
_2021-03-14_

 * `Search` deprecated
 * `VaultEntrySearch` replaces `Search` as vault entry searching utility
 * `VaultFacadeEntrySearch` added to support _facade_ searching for entries

## v5.10.0
_2021-03-13_

 * Dependencies update

## v5.9.1
_2021-01-26_

 * **Bugfix**:
   * `crypto-random-string` in devDependencies rather than dependencies

## v5.9.0
_2021-01-23_

 * Dependency upgrades
 * **Bugfix**:
   * Types not referenced correctly
   * URL-based search results ordered incorrectly

## v5.8.0
_2020-12-09_

 * Separated search portions for downstream use

## v5.7.0
_2020-12-06_

 * Reduced key derivation rounds for improved performance

## v5.6.2
_2020-12-06_

 * Upgrade `cowl`: Remove warning for invalid `responseType`

## v5.6.1
_2020-11-26_

 * `Search` preparation performance improvement

## v5.6.0
_2020-10-11_

 * `LocalStorageDatasource` for web

## v5.5.0
_2020-09-06_

 * Replaced `js-base64` with `base64-js` for `Buffer`-less base64 encoding and decoding
 * Added base64 encoding and decoding to app-env parameters

## v5.4.0
_2020-09-05_

 * UUID app-env method (for mobile compatibility)

## v5.3.1
_2020-09-04_

 * **Bugfix**:
   * Poor facade handling performance
   * Entries not able to be moved to another group (eg. to Trash)

## v5.3.0
_2020-09-04_

 * Persistent `Group` and `Entry` items (no spawn on request)
 * **Bugfix**:
   * ([#282](https://github.com/buttercup/buttercup-core/issues/282)) Memory leak while auto-updating

## v5.2.1
_2020-08-30_

 * **Bugfix**:
   * `Search` would fail to search due to bad `Fuse.js` import on web

## v5.2.0
_2020-08-30_

 * Upgrade `cowl` to remove `Buffer` dependencies

## v5.1.0
_2020-08-29_

 * Replace `VError` with [`Layerr`](https://github.com/perry-mitchell/layerr) for better portability

## v5.0.1
_2020-08-26_

 * Un-hide Credit Card dates

## v5.0.0
_2020-08-24_

 * **Major release** (breaking changes)
   * Codebase converted to **Typescript**
   * `VaultFormatB` introduced
   * Vault format routing (default: Format A)
   * New gzip compression utilities
   * Removed `getAttachmentDetails` method on datasources

## v4.13.1
_2020-08-19_

 * **Bugfix**:
   * ([#287](https://github.com/buttercup/buttercup-core/issues/287)) Vaults grow to enormous size

## v4.13.0
_2020-08-02_

 * Improved vault merging behaviour when using `VaultSource#save`

## v4.12.0
_2020-08-01_

 * Attachments for My Buttercup

## v4.11.1
_2020-07-28_

 * Prevent attachments crypto key override during import

## v4.11.0
_2020-07-28_

 * **Important attachments update**: Use new auto-generated attachments crypto key instead of master password. Avoid using earlier versions for attachments.

## v4.10.0
_2020-07-21_

 * Attachment `created` and `updated` timestamps

## v4.9.2
_2020-07-11_

 * **Bugfix**:
   * `reorderSource` on `VaultManager` wouldn't change source order

## v4.9.1
_2020-07-09_

 * **Bugfix**:
   * `pify` not installed (required for `FileDatasource`)

## v4.9.0
_2020-07-07_

 * No results from trash when using `Search`
 * `createVaultFacade` option for preventing groups and entries from trash being returned

## v4.8.2
_2020-07-07_

 * `Group.createNew` group ID parameter

## v4.8.1
_2020-07-06_

 * Emit `sourcesUpdated` event on `VaultManager` when `locked`/`unlocked` events fired

## v4.8.0
_2020-07-06_

 * _Open_ credentials support to allow for custom **external** datasources
 * **Node 10 deprecated**
 * Reduce `VaultManager` & `VaultSource` update events

## v4.7.1
_2020-07-05_

 * **Bugfix**:
   * `VaultSource` wouldn't emit updates for all changes
   * Fuse.js import in `Search` wouldn't work in web environment

## v4.7.0
_2020-07-02_

 * `Search` class for searching vaults
 * `EntryFinder` deprecated and disabled
 * `fieldsToProperties` for converting entry facade fields to a properties key-value object
 * Merge mode for consuming vault facades
 * **Bugfix**:
   * `VaultSource#changeMasterPassword` threw when getting datasource support for changing passwords

## v4.6.0
_2020-06-30_

 * `LocalFileDatasource` for web clients (from browser extension)

## v4.5.1
_2020-06-28_

 * **Bugfix**:
   * Broken `COLOUR_TEST` in VaultSource

## v4.5.0
_2020-06-24_

 * Environment override `env/v1/isClosedEnv` for handling primary passwords in credentials

## v4.4.1
_2020-06-22_

 * Improved safe-guards for `VaultManager#rehydrate` and `new TextDatasource()`

## v4.4.0
_2020-06-21_

 * `VaultManager` auto migrate legacy vaults
 * `TextDatasource` loads content from credentials if provided

## v4.3.0
_2020-06-21_

 * Attachments support for `FileDatasource`
 * Use live domain for My Buttercup

## v4.2.3
_2020-06-21_

 * **Bugfix**:
   * `GoogleDriveDatasource` failing upon initialisation in React Native

## v4.2.2
_2020-06-20_

 * **Bugfix**:
   * `GoogleDriveDatasource` couldn't be instantiated without an exception being thrown

## v4.2.1
_2020-06-12_

 * **Bugfix**:
   * Fix web build for compatibility

## v4.2.0
_2020-06-12_

 * Attachments
 * `MemoryDatasource` for in-memory vaults
 * `Entry#getType` helper
 * Additional vault insights

## v4.1.0
_2020-05-31_

 * Upgrade iocane -> 4.1.0 for better PBKDF2 override support
 * Audit and upgrade dependencies

## v4.0.0
_2020-05-30_

 * **Major release** (breaking changes)
   * Secure credentials handling
   * Stable **My Buttercup** client and datasource
   * Renamed the following structures:
     * `Archive` to `Vault`
     * `ArchiveManager` to `VaultManager`
     * `ArchiveSource` to `VaultSource`
   * Removed `Workspace`, moving functionality into `VaultSource`
   * Re-introduced the following libraries back into the core:
     * `@buttercup/datasources`
     * `@buttercup/facades`
     * `@buttercup/credentials`
     * `@buttercup/signing`
     * `@buttercup/app-env`
   * Require `init()` call to initialise the environment (app-env)
   * Moved **web** export to `buttercup/web`
   * Added _formats_ to support eventual vault format migrations
   * Alternate datasource `load()` output, à la `TextDatasource#load`, to output `Format` _and_ `history`
   * `VaultManager` support for dual storages for cache and vault config

## v3.0.0
_2020-03-15_

 * **Major release**
   * App-Env environment handling
   * Improved WebDAV client

## v3.0.0-rc3.2
_2020-01-26_

 * Upgrade WebDAV library - reduced bundle size

## v3.0.0-rc3.1
_2020-01-24_

 * Support for Regular Expressions in entry property searching

## v3.0.0-rc3.0
_2020-01-14_

 * Improved Entry property history structure
 * Many deprecated methods removed

## v3.0.0-rc2.1
_2020-01-05_

 * Reduced bundle / web size

## v3.0.0-rc2.0
_2020-01-03_

 * App-env usage
   * crypto simplification for web

## v3.0.0-rc1.1
_2019-12-20_

 * Change password support

## v3.0.0-rc1.0
_2019-11-03_

 * Pre-release v3
   * My Buttercup client/datasource
   * Shares (not yet connected)
   * Refactorings

## v2.16.1
_2019-10-10_

 * **Bugfix**:
   * Vault meta changes wouldn't write when storing an offline cache

## v2.16.0
_2019-10-06_

 * Datasources upgrade for Google Drive and Dropbox request functionality

## v2.15.4
_2019-08-02_

 * Google Drive client upgrade for `UInt8Array` incompatibilities

## v2.15.3
_2019-08-02_

 * **Bugfix**:
   * Google Drive Datasource not re-authorising on failure

## v2.15.2
_2019-07-23_

 * **Bugfix**:
   * Dropbox client PUT requests failing

## v2.15.1
_2019-07-22_

 * Dropbox / Google Drive request client upgrades (browser stability)

## v2.15.0
_2019-07-16_

 * Dropbox client upgrade: New request library (cowl)

## v2.14.0
_2019-07-11_

 * Entry property time prefix attribute

## v2.13.0
_2019-06-03_

 * TOTP URI attribute
 * Deprecations for entry facade methods

## v2.12.0
_2019-04-14_

 * Improved Google Drive authorisation handling

## v2.11.0
_2019-03-05_

 * Google Drive support
 * Support for updating source credentials (eg. expired API token renewal)

## v2.10.0
_2019-01-14_

 * Entry history

## v2.9.2
_2018-12-08_

 * Execute datasource instantiation callbacks for _each_ datasource type

## v2.9.1
_2018-12-05_

 * Datasource instantiation register for post processing datasource instances

## ~~v2.9.0~~
_2018-12-03_

 * Expose Dropbox request patcher

## v2.8.1
_2018-11-16_

 * New Dropbox client
 * New WebDAV client
 * Add `Entry#getProperties` method

## v2.7.0
_2018-10-27_

 * Ability to disable caching of vaults from within `ArchiveSource`

## v2.6.5
_2018-10-07_

 * **Bugfix**:
   * `Workspace#localDiffersFromRemote` and `Workspace#mergeFromRemote` used invalid instance-of check for detecting `TextDatasource`s

## v2.6.4
_2018-10-06_

 * Update datasources dependencies (security)
 * **Bugfix**:
   * `webdav` wouldn't connect with Seafile instances

## v2.6.3
_2018-10-03_

 * Add missing event for auto-update
 * **Bugfix**:
   * Auto update wouldn't run on _clean_ archives
   * `Workspace#localDiffersFromRemote` and `Workspace#mergeFromRemote` used cached copy of archive, preventing loading again

## v2.6.0
_2018-10-02_

**Deprecated**

 * Auto-update interrupt on `ArchiveManager`

## v2.5.0
_2018-10-02_

 * Auto-update functionality for `ArchiveManager`
 * Update dependencies to latest stable

## v2.4.1
_2018-08-27_

 * **Bugfix**:
   * Handle `ArchiveSource#unlock` calls when no `storageInterface` is set

## v2.4.0
_2018-08-11_

 * Add offline support to `ArchiveManager` and `ArchiveSource`
 * Add readOnly mode operation for `ArchiveSource` loading when content is overridden

## v2.3.0
_2018-07-28_

 * Add ID parameter to `Group.createNew()` (for importing purposes)

## v2.2.0
_2018-07-10_

 * Bugfix: Entry property names could not be made up of special characters
 * `Entry#getURLs`

## v2.1.0
_2018-06-26_

 * Add `removeable: false` property to Entry facades
 * Add `note` facade type

## v2.0.4
_2018-07-03_

 * Support `ArchiveSource` creation with type

## v2.0.3
_2018-06-25_

 * Bugfix: Remove meta references from Entry facades

## v2.0.2
_2018-06-22_

 * Bugfix: `Archive#getID()` call

## v2.0.1
_2018-06-22_

 * Bugfix: `Workspace#mergeFromRemote` bad load for `ArchiveComparator`

## v2.0.0
_2018-06-21_

 * Stable 2.0 release!

## v2.0.0-1 - v2.0.0-3
_2018-06-19_

 * Upgrade credentials to 1.1.1
   * Fix typo in `Credentials.fromSecureString`
 * Upgrade datasources to 1.1.1
   * Fix webdav file fetching (force text)
 * Fix `Workspace#localDiffersFromRemote`

## **v2.0.0-0**
_2018-06-16_

 * **New major** pre-release
   * Refactored codebase
   * Datasources, Credentials and signing split to separate repos
   * iocane upgrade and new API
   * Deprecation of meta
     * Meta is now mapped to properties within the archive instance (meta commands do not create meta properties internally)
   * Removed debug statements
   * Fixed several minor bugs
   * Improved flattening algorithm to prevent excessive operations

## v1.7.1
_2018-05-27_

 * Update `iocane` to `0.10.2` (future proofing)

## v1.7.0
_2018-05-27_

 * Update `webdav-fs` to `1.10.1`

## v1.6.2
_2018-03-15_

 * Update `webdav-fs` to `1.9.0`
 * Bugfix: Changing password in new `ArchiveManager` would fail in deadlock

## v1.5.1
_2018-02-15_

 * Add queues to `ArchiveManager` and `ArchiveSource` classes

## v1.5.0
_2018-02-14_

 * Add new `ArchiveManager` and `ArchiveSource` classes

## v1.4.0
_2017-01-11_

 * `ArchiveManager#updateArchiveCredentials` to call `Workspace.save` after updating the credentials

## v1.3.1
_2017-01-10_

 * Fix master password update process (`ArchiveManager` integration)

## v1.3.0
_2017-01-10_

 * Support for changing archive names in `ArchiveManager` ([#193](https://github.com/buttercup/buttercup-core/issues/193))

## v1.2.0
_2017-01-10_

 * Support for changing the master password ([#197](https://github.com/buttercup/buttercup-core/issues/197))

## v1.1.2
_2017-12-08_

 * **Bugfix**:
   * Fixed `ArchiveManager#removeSource` functionality in web context (`LocalStorageInterface` had no remove method)

## v1.1.1
_2017-11-18_

**Security release**

 * Upgrade iocane to 0.10.1
   * Fixes [DOS vulnerability in `debug` module](https://github.com/perry-mitchell/iocane/pull/21)

## v1.1.0
_2017-11-08_

 * Added `EntryFinder` for fuzzy searching entries

## **v1.0.0**
_2017-11-05_

 * Major release! Hooray!
 * `getAttributes` added to `Archive`, `Group` and `Entry` classes

## v1.0.0-rc1 - rc4
_2017-10-21_

 * Inclusion of core-web

## v0.50.0
_2017-10-16_

 * Allow overriding of already-registered datasources

## v0.49.0
_2017-09-04_

 * Add override methods for salt and IV generation in iocane

## v0.48.0
_2017-09-02_

 * Add [overridable crypto methods](https://github.com/buttercup/buttercup-core/blob/b285c1449ae4a0430729388559524ba13d85c6ca/source/tools/overridable.js#L26)

## v0.47.1
_2017-08-29_

 * Upgrade iocane to 0.9.0
   * Core crypto now async

## v0.46.0
_2017-08-26_

 * Upgrade iocane to 0.8.0
   * Expose ability to override built-in encryption/decryption methods

## v0.45.0
_2017-07-24_

 * **Bugfix**: Entry facades remove meta/attributes that no longer exist
 * Entry `getProperty`/`getMeta`/`getAttribute` return base objects when no parameters specified

## v0.44.1
_2017-07-16_

 * Expose `webdav-fs` via vendor props: `Buttercup.vendor.webdavFS` (for `fetch` override support)

## v0.43.0
_2017-07-07_

 * Entry facades: Dynamic field editing

## v0.42.1
_2017-07-07_

 * **Bugfix**: `ArchiveManager` `unlockedSources` returns array of booleans

## v0.42.0
_2017-07-06_

 * Change event emitters (`ArchiveManager`, `Archive` & `Westley`) to be asynchronous: [#169](https://github.com/buttercup/buttercup-core/issues/169)

## v0.41.2
_2017-07-03_

 * **Bugfix**: Wrong password when unlocking source in `ArchiveManager` breaks state

## v0.41.1
_2017-06-30_

 * **Bugfix**: Wrong credentials passed to `Workspace` in `ArchiveManager`: [#167](https://github.com/buttercup/buttercup-core/issues/167)

## v0.41.0
_2017-06-24_

 * Upgrade webdav-fs to 1.3.0
   * Disable browser `window.fetch` for stability
 * Add `remove` method to `ArchiveManager`

## v0.40.1
_2017-06-10_

 * Add missing event for source rehydration in `ArchiveManager`

## v0.40.0
_2017-05-28_

 * Add event emitters to `Westley` and `Archive` instances for when archive changes occur
 * Add event emitter to `ArchiveManager` for state updates
 * Upgrade **webdav-fs** to `1.0.0`
 * **Bugfix**: Empty values for properties/meta/attributes

## v0.39.1
_2017-05-22_

 * Add support for credentials to be stringified and parsed _insecurely_ (`TextDatasource` deferred encoding hander support for separated interfaces like React Native and WebViews).
 * Expose `TextDatasource` default encoding handlers

## v0.39.0
_2017-05-21_

 * Add support for deferring encryption and packaging in `TextDatasource`

## v0.38.1
_2017-05-02_

 * Expose `StorageInterface`

## v0.38.0
_2017-04-29_

 * Add [MyButtercup](https://github.com/buttercup/roadmap/blob/9da2fad70941f5eda056c2de6d6c112f49470878/roadmap/OVERALL.md#mybuttercup) integration
 * Add [Nextcloud](https://nextcloud.com/) integration

## v0.37.1
_2017-04-16_

 * Bugfix: Fix merge stripping deletion commands when no changes occurred on the remote side

## v0.37.0
_2017-03-27_

 * Add `Group.getGroup()` support for getting parent groups

## v0.36.0
_2017-03-20_

 * Add searching tool for fetching all entries from an archive
 * Expose searching tools

## v0.35.0
_2017-03-11_

 * Serialisation of all string-type values in history
   * _Old versions of Buttercup **will not be able to read** archives from this version!_

## v0.34.0
_2017-03-06_

 * Upgrade iocane to 0.6.0
    * Increase PBKDF2 rounds to 200-250k
 * New credentials factory
 * **Breaking:**
    * Remove old `Workspace`
    * Rename `SharedWorkspace` to `Workspace`
    * Remove `Credentials` class
    * All password authentication methods to use new credentials structure

## v0.33.2
_2017-01-07_

 * Type checking getter `type` on `Archive` and `Group` instances
 * Better type checking in group moving

## v0.33.0
_2017-01-07_

 * Add `getHistory` method for `Archive` instances
 * Add `createFromHistory` factory method to `Archive`

## v0.32.0
_2017-01-06_

 * Add `emptyTrash` method to `Archive`

## v0.31.0
_2017-01-04_

 * Add `findEntryByID` to `Archive` and `Group` classes
 * Throw errors when creating entries/groups within trash

## v0.30.2
_2016-12-30_

 * Fix OwnCloudDatasource's [`fromObject` bug](https://github.com/buttercup-pw/buttercup-core/issues/129)

## v0.30.0
_2016-12-27_

 * Ensure archive ID always generated
 * Added Entry `isInTrash` method
 * Datasource registration (support for 3rd party datasources)
 * `TextDatasource` stores content when using `toObject` or `toString`
 * **Breaking:**
    * Datasource `toString` format rewrite
    * Datasource `toObject`
    * Datasource tools removed (`Buttercup.tools.datasource`)

## v0.29.0
_2016-11-30_

 * Credentials meta support
 * Debug support

## v0.28.0
_2016-11-07_

 * Read-only archives
 * Shared groups
 * Added `SharedWorkspace` for managing several archives
 * Support for moving groups between archives

## v0.27.0
_2016-10-30_

 * Group & Entry searching decorators for Archives and Groups
 * Renamed ManagedGroup to Group
 * Renamed ManagedEntry to Entry
 * Deprecated `Archive.getGroupByID` and `Group.getGroupByID` in favour of `findGroupByID`

## v0.26.0
_2016-10-23_

 * Attributes for archives

## v0.25.0
_2016-10-16_

 * Entry deletion improved (trash and then deleted)
 * Group deletion improved (trash and then deleted)
 * Fixed group `toObject` not passing options to recursive calls
 * Group `toString` takes `toObject` output options

## v0.24.0
_2016-10-15_

 * Group `toObject` upgrade (deep output)

## v0.23.0
_2016-10-02_

 * Buttercup server integration -> datasource

## v0.22.0
_2016-09-27_

 * Key file support

## v0.21.0
_2016-08-07_

 * JSON exporting
 * Datasource to/from strings

## v0.20.1
_2016-07-17_

 * Added datasources
 * Workspace saving -> async

## v0.19.0
_2016-04-09_

 * Support for overriding iocane's PBKDF22 method externally (core-web)

## v0.18.0
_2016-04-03_

 * Integrated iocane
 * ES6 support
    * Dropped Node 0.12

## v0.17.0
_2016-02-27_

 * Set PBKDF2 iteration count to 6-8k
 * Archive searching for entries & groups

## v0.16.0
_2016-02-21_

 * Archive searching
 * WebDAV-fs upgrade -> 0.4.0

## v0.15.1
_2016-02-20_

 * Fixed removed link script (npmignore)

## v0.15.0
_2016-02-19_

 * Increased PBKDF2 iterations

## v0.14.0
_2016-02-12_

 * Added `Credentials`
