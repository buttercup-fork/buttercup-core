/**
 * [entry URL, page URL, should the entry be offered on the page]
 * Hosts are compared label by label, never as string suffixes. Today's subdomain
 * behaviour (in both directions) and the port are unchanged. Scheme (B-621): a page
 * must be http or https (or carry no scheme); an entry saved as https is offered only
 * on https pages, and so is an entry saved without a scheme (C-114), unless its host
 * is on this computer (localhost, 127.x.x.x, [::1]). The public suffix boundary is not
 * checked yet (B-621, after 8.0.0).
 * Shared by the Node spec (test/integration/search/urlMatching.spec.js) and the
 * browser spec (test/web/urlMatching.spec.js): Node and browsers parse URLs
 * differently, so the same table runs in both.
 */
export const URL_MATCHING_CASES = [
    // Wrong sites: a string suffix is not a parent domain
    ["paypal.com", "https://mypaypal.com/", false],
    ["https://example.com/login", "https://evilexample.com/", false],
    ["bank.co.nz", "https://notbank.co.nz/", false],
    ["evilexample.com", "https://example.com/", false],
    ["mybank.com", "https://bank.com/", false],
    ["login.victim.com", "https://ictim.com/", false],
    ["https://example.com@evil.com/", "https://example.com/", false],
    // IP addresses and localhost match exactly
    ["1.2.3.4", "http://11.2.3.4/", false],
    ["11.2.3.4", "http://1.2.3.4/", false],
    ["1.2.3.4", "https://1.2.3.4/login", true],
    ["http://1.2.3.4", "http://1.2.3.4/login", true],
    ["localhost", "http://foo.localhost/", false],
    ["foo.localhost", "http://localhost/", false],
    ["localhost", "http://localhost:3000/", false],
    ["http://localhost:3000/", "http://localhost:3000/app", true],
    // Matches that stay as they are
    ["example.com", "https://example.com/", true],
    ["https://example.com/login", "https://www.example.com/account", true],
    ["https://example.com", "https://a.b.example.com/", true],
    ["a.example.com", "https://example.com/", true],
    ["bank.co.nz", "https://www.bank.co.nz/", true],
    ["https://example.com:8443/", "https://example.com:8443/x", true],
    ["https://example.com@evil.com/", "https://evil.com/", true],
    // Host normalisation: case, trailing dot, punycode
    ["Example.COM", "https://example.com/", true],
    ["https://example.com/", "https://EXAMPLE.com./", true],
    ["https://münchen.example/", "https://xn--mnchen-3ya.example/", true],
    ["https://xn--mnchen-3ya.example/", "https://münchen.example/", true],
    ["https://münchen.example/", "https://xn--chen-3ya.example/", false],
    ["https://example.com./", "https://example.com/", true],
    ["https://example.com./", "https://www.example.com./", true],
    ["MÜNCHEN.example", "https://münchen.example./", true],
    ["https://münchen.example/", "https://www.xn--mnchen-3ya.example/", true],
    ["https://www.münchen.example/", "https://xn--mnchen-3ya.example/", true],
    ["https://münchen.example/", "https://evilxn--mnchen-3ya.example/", false],
    // The authority ends at the first / ? # or \ (a browser reads \ as /), so none of these
    // can smuggle another host in. Page side (the page URL is not in serialised form):
    ["example.com", "https://evil.com?@example.com", false],
    ["example.com", "https://evil.com?.example.com", false],
    ["example.com", "https://evil.com#@example.com", false],
    ["example.com", "https://evil.com#.example.com", false],
    ["example.com", "https://evil.com\\.example.com", false],
    ["example.com", "https://evil.com\\@example.com", false],
    ["example.com", "https://example.com\\@evil.com", true],
    ["evil.com", "https://example.com\\@evil.com", false],
    ["example.com", "https://example.com/a@evil.com", true],
    ["evil.com", "https://example.com/a@evil.com", false],
    ["example.com", "https://example.com?next=https://evil.com/", true],
    ["evil.com", "https://example.com?next=https://evil.com/", false],
    // Entry side (a stored entry URL is whatever was typed or imported):
    ["https://evil.com?@example.com", "https://example.com/", false],
    ["https://evil.com?.example.com", "https://example.com/", false],
    ["https://evil.com#@example.com", "https://example.com/", false],
    ["https://evil.com#.example.com", "https://example.com/", false],
    ["https://evil.com\\.example.com", "https://example.com/", false],
    ["https://evil.com\\@example.com", "https://example.com/", false],
    ["https://example.com\\@evil.com", "https://evil.com/", false],
    ["https://example.com\\@evil.com", "https://example.com/", true],
    ["https://evil.com?@example.com", "https://evil.com/", true],
    ["https://example.com/a@evil.com", "https://evil.com/", false],
    ["https://example.com?next=https://evil.com/", "https://evil.com/", false],
    // Entries that carry a query, fragment, port, user info or backslash still match their own host
    ["https://example.com?x=1", "https://example.com/", true],
    ["https://example.com#frag", "https://www.example.com/", true],
    ["https://example.com\\login", "https://example.com/", true],
    ["https://example.com:8443?x=1", "https://example.com:8443/", true],
    ["https://example.com:8443#frag", "https://example.com:8443/x", true],
    ["https://example.com:8443?x=1", "https://example.com/", false],
    ["https://user:pw@example.com/path", "https://example.com/", true],
    ["https://user:pw@example.com?x=1", "https://example.com/", true],
    ["https://user@example.com:8443#frag", "https://example.com:8443/", true],
    ["https://a@b@example.com/", "https://example.com/", true],
    ["example.com?x=1", "https://example.com/", true],
    ["example.com", "https://example.com?x=1", true],
    ["example.com", "https://example.com#frag", true],
    // Scheme (B-621): an https entry is never offered on a page that is not https, and
    // only http and https pages are offered anything
    ["https://bank.example/login", "http://bank.example/login", false],
    ["HTTPS://bank.example/", "http://bank.example/", false],
    ["https://bank.example/", "http://www.bank.example/", false],
    ["https://localhost:3000/", "http://localhost:3000/", false],
    ["https://bank.example/", "ftp://bank.example/", false],
    ["bank.example", "ftp://bank.example/", false],
    ["http://bank.example/", "ftp://bank.example/", false],
    ["https://bank.example/login", "https://bank.example/", true],
    ["https://bank.example/", "HTTPS://bank.example/", true],
    ["bank.example", "https://bank.example/", true],
    ["http://router.lan/", "http://router.lan/", true],
    ["http://router.lan/", "https://router.lan/", true],
    ["ftp://files.example/", "https://files.example/", true],
    ["https://bank.example/", "bank.example", false],
    ["bank.example", "bank.example", false],
    // An entry saved without a scheme is read as https (C-114): not offered on an http
    // page, wherever the host is, unless the host is on this computer
    ["bank.example", "http://bank.example/", false],
    ["Bank.Example/login", "http://bank.example/login", false],
    ["bank.example", "http://www.bank.example/", false],
    ["user@bank.example", "http://bank.example/", false],
    ["router.lan", "http://router.lan/", false],
    ["192.168.1.1", "http://192.168.1.1/", false],
    ["localhost.evil.example", "http://localhost.evil.example/", false],
    ["127.0.0.1.evil.example", "http://127.0.0.1.evil.example/", false],
    ["http://bank.example/", "http://bank.example/", true],
    ["localhost", "http://localhost/", true],
    ["LOCALHOST/app", "http://localhost/app", true],
    ["127.0.0.1", "http://127.0.0.1/", true],
    ["127.0.0.1:8080/x", "http://127.0.0.1:8080/", true],
    ["[::1]:3000", "http://[::1]:3000/", true],
    ["localhost", "localhost", true],
    // Scheme spellings: read the same way as the host is read
    ["https:1.2.3.4", "http://1.2.3.4/", false],
    ["https:1.2.3.4", "https://1.2.3.4/", true],
    ["https:bank.example", "http://bank.example/", false],
    ["https:/bank.example/", "http://bank.example/", false],
    ["https:\\\\bank.example\\", "http://bank.example/", false],
    ["https://bank.example/", "http:bank.example", false],
    ["https://bank.example/", "HTTP://bank.example/", false],
    ["https://[::1]:3000/", "http://[::1]:3000/", false],
    // No host at all: nothing to compare, nothing is offered
    ["https://?@example.com", "https://example.com/", false],
    ["https://example.com/", "https://?@example.com", false]
];
