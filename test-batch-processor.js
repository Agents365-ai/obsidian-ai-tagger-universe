// Run with: node test-batch-processor.js
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { buildSync } = require("esbuild");

const code = buildSync({
    stdin: {
        contents: `export { BatchProcessor } from './src/utils/batchProcessor';`,
        resolveDir: __dirname,
    },
    bundle: true,
    platform: "browser",
    format: "cjs",
    external: ["obsidian"],
    write: false,
}).outputFiles[0].text;

class TFile {
    constructor(path) {
        this.path = path;
    }
}

const notices = [];
const delays = [];
const obsidian = {
    TFile,
    Notice: class {
        constructor(message) {
            notices.push(message);
        }
    },
};

const context = {
    module: { exports: {} },
    require: (name) => {
        assert.equal(name, "obsidian");
        return obsidian;
    },
    Error,
    console,
    setTimeout: (cb, ms) => {
        delays.push(ms);
        cb();
        return 1;
    },
    clearTimeout: () => {},
};
context.window = context;
vm.runInNewContext(code, context);

const { BatchProcessor } = context.module.exports;

function makeFiles(count) {
    return Array.from({ length: count }, (_, i) => new TFile(`note-${i + 1}.md`));
}

async function main() {
    // 1. Cancellation mid-batch stops calling the LLM callback and counts accurately
    {
        delays.length = 0;
        const called = [];
        const batch = new BatchProcessor({
            batchSize: 5,
            delayBetweenFiles: 200,
            delayBetweenBatches: 1000,
            silent: true,
        });

        const result = await batch.processBatch(makeFiles(5), async (file) => {
            called.push(file.path);
            if (file.path === "note-2.md") {
                batch.cancel();
            }
        });

        assert.deepEqual(called, ["note-1.md", "note-2.md"], "Cancelled files must not be passed to processor");
        assert.equal(result.processed, 2, "processed should match attempted files, not full batch.length");
        assert.equal(result.successCount, 2);
        assert.equal(result.success, false);
        assert.equal(result.cancelled, true);
        assert.equal(result.errors.length, 0);
        assert.deepEqual(delays, [200], "Should not wait after cancellation");
    }

    // 2. Cancellation before next batch prevents subsequent batches from running
    {
        delays.length = 0;
        const called = [];
        const batch = new BatchProcessor({
            batchSize: 2,
            delayBetweenFiles: 0,
            delayBetweenBatches: 1000,
            silent: true,
        });

        const result = await batch.processBatch(makeFiles(6), async (file) => {
            called.push(file.path);
            if (file.path === "note-2.md") {
                batch.cancel();
            }
        });

        assert.deepEqual(called, ["note-1.md", "note-2.md"]);
        assert.equal(result.processed, 2);
        assert.equal(result.successCount, 2);
        assert.deepEqual(delays, [], "Should not wait for delayBetweenBatches after cancel");
    }

    // 3. Errors are captured per file without stopping the rest of the batch
    {
        const called = [];
        const batch = new BatchProcessor({
            batchSize: 3,
            delayBetweenFiles: 0,
            delayBetweenBatches: 0,
            silent: true,
        });

        const result = await batch.processBatch(makeFiles(4), async (file) => {
            called.push(file.path);
            if (file.path === "note-2.md") {
                throw new Error("Simulated LLM failure");
            }
        });

        assert.equal(called.length, 4);
        assert.equal(result.processed, 4);
        assert.equal(result.successCount, 3);
        assert.equal(result.success, false);
        assert.deepEqual(
        JSON.parse(JSON.stringify(result.errors)),
            [{ file: "note-2.md", error: "Simulated LLM failure" }],
        );
    }

    console.log("BatchProcessor cancellation and error checks passed.");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});