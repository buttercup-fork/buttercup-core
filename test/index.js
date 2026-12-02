import { getSharedAppEnv, init } from "../dist/node/index.js";

let closed = false;

// Few key derivation rounds, as in test/web/index.js: at the default (600,000) every unlock in
// the specs takes a fraction of a second, and the suite takes an hour on CI. Specs that check
// the default set it with setDerivationRounds(null) and put this value back afterwards.
const TEST_DERIVATION_ROUNDS = 10;

init((env) => ({
    ...env,
    "env/v1/isClosedEnv": () => closed
}));

getSharedAppEnv().getProperty("crypto/v1/setDerivationRounds")(TEST_DERIVATION_ROUNDS);

Object.assign(global, {
    setClosedEnv: (isClosed) => {
        closed = isClosed;
    },
    TEST_DERIVATION_ROUNDS
});
