import v8 from "node:v8";
import vm from "node:vm";

// Node only: makes `gc()` available without a command line flag
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");

/**
 * Run the garbage collector until `check()` is true: finalization callbacks
 * run some time after a collection, so give them a few turns
 * @param {() => boolean} check
 * @returns {Promise<boolean>} The last result of `check()`
 */
export async function collectUntil(check) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        gc();
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (check()) return true;
    }
    return check();
}

/**
 * Run the garbage collector a few times and let finalization callbacks run
 */
export async function collectGarbage() {
    await collectUntil(() => false);
}
