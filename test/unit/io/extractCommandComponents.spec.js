import { expect } from "chai";
import { extractCommandComponents } from "../../../dist/node/io/formatA/tools.js";

// The parser before B-753, to check the new one returns exactly the same
function extractCommandComponentsBefore(cmd) {
    const patt = /("[^"]*")/;
    const matches = [];
    let match;
    let command = cmd.replace(/\\\"/g, "__ESCAPED_QUOTE__");
    while ((match = patt.exec(command))) {
        const [matched] = match;
        command =
            command.substr(0, match.index) +
            "__QUOTEDSTR__" +
            command.substr(match.index + matched.length);
        matches.push(matched.substring(1, matched.length - 1));
    }
    return command.split(" ").map((part) => {
        let item = part.trim();
        if (item === "__QUOTEDSTR__") {
            item = matches.shift();
        }
        item = item.replace(new RegExp("__ESCAPED_QUOTE__", "g"), '"');
        return item;
    });
}

function outcome(fn, line) {
    try {
        return { value: fn(line) };
    } catch (err) {
        return { error: err.constructor.name };
    }
}

// A small seeded generator, so a failure can be repeated
function createRandom(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

describe("extractCommandComponents (Format A)", function () {
    it("parses a line with many quoted arguments quickly (B-753)", function () {
        this.timeout(60000);
        const line = `cmm ${Array.from({ length: 50000 }, (_, i) => `"v${i}"`).join(" ")}`;
        const start = Date.now();
        const parts = extractCommandComponents(line);
        const took = Date.now() - start;
        expect(parts).to.have.lengthOf(50001);
        expect(parts[50000]).to.equal("v49999");
        expect(took).to.be.below(2000);
    });

    it("returns what the parser before B-753 returned for tricky lines", function () {
        const lines = [
            "tgr 1 2",
            'aen 1 2 "Title with spaces"',
            'sep 1 username "a \\"quoted\\" name"',
            'sep 1 note ""',
            'sem 1 "a""b"',
            'sem 1 x"in"side "next"',
            'sem 1 "unclosed',
            'sem 1 "one" "two" "three"',
            'sem 1 __QUOTEDSTR__ "real"',
            'sem 1 __QUOTEDSTR__ __QUOTEDSTR__ "only"',
            "sem  1   double  spaces",
            'sem 1 "tab\tinside"',
            'sem 1 \\" "\\""',
            ""
        ];
        lines.forEach((line) => {
            expect(outcome(extractCommandComponents, line), line).to.deep.equal(
                outcome(extractCommandComponentsBefore, line)
            );
        });
    });

    it("returns what the parser before B-753 returned for random lines", function () {
        const random = createRandom(753);
        const pieces = [
            '"',
            '\\"',
            " ",
            "a",
            "b",
            "__QUOTEDSTR__",
            "__ESCAPED_QUOTE__",
            "\t",
            "x y"
        ];
        for (let i = 0; i < 5000; i += 1) {
            const length = Math.floor(random() * 20);
            let line = "";
            for (let j = 0; j < length; j += 1) {
                line += pieces[Math.floor(random() * pieces.length)];
            }
            expect(outcome(extractCommandComponents, line), JSON.stringify(line)).to.deep.equal(
                outcome(extractCommandComponentsBefore, line)
            );
        }
    });
});
