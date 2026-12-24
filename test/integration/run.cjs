// Runs the integration tests against a throwaway database and a real copy of the API.
//
//   TEST_DATABASE_URL=mysql://user:pass@localhost:3306/myukchef_test npm run test:integration
//
// The database name must contain "test" or "scratch": it is emptied and rebuilt every run.
const { spawn, execSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
require(path.join(root, "node_modules/dotenv")).config({ path: path.join(root, ".env"), quiet: true });
const mysql = require(path.join(root, "node_modules/mysql2/promise"));

const url = process.env.TEST_DATABASE_URL;
if (!url) { console.error("Set TEST_DATABASE_URL to a throwaway database (its name must contain 'test' or 'scratch')."); process.exit(1); }
const parsed = new URL(url);
const dbName = parsed.pathname.slice(1);
if (!/test|scratch/i.test(dbName)) { console.error(`Refusing to wipe "${dbName}": the name must contain "test" or "scratch".`); process.exit(1); }

const PORT = Number(process.env.TEST_PORT || 3077);
const work = fs.mkdtempSync(path.join(os.tmpdir(), "myukchef-test-"));
const env = {
    ...process.env,
    DATABASE_URL: url,
    PORT: String(PORT),
    NODE_ENV: "test",
    AUTH_SECRET: "integration-test-secret-not-for-production-0123456789",
    BREVO_API_KEY: "",
    STRIPE_SECRET_KEY: "",
    YOUTUBE_STUB: "1",
    GEOCODE_STUB: "1",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT + 1000}`, // 99j runs a stand-in for Claude here; nothing leaves this computer
    TEST_CLAUDE_PORT: String(PORT + 1000),
    UPLOAD_DIR: path.join(work, "uploads"),
    PRIVATE_UPLOAD_DIR: path.join(work, "private"),
    LOG_DIR: path.join(work, "logs"),
    SEED_ADMIN_EMAIL: "admin@test.local",
    SEED_ADMIN_PASSWORD: "AdminTest-2026x",
    TEST_API: `http://localhost:${PORT}/api`,
    TEST_DB_NAME: dbName,
};

(async () => {
    const conn = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) });
    await conn.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await conn.query(`CREATE DATABASE \`${dbName}\``);
    await conn.end();
    const run = (cmd) => execSync(cmd, { cwd: root, env, stdio: "pipe" });
    run("npx drizzle-kit push --force");
    run("npx tsx src/seed.ts --demo");
    // Collecting is off by default. Most files cover it switched on; 99j checks the default.
    await (async () => {
        const c = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), database: dbName });
        await c.query("INSERT INTO site_settings (`key`, `value`) VALUES ('collection_config', '{\"enabled\":true}')");
        await c.end();
    })();

    const server = spawn(process.execPath, [path.join(root, "node_modules/tsx/dist/cli.mjs"), "src/index.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    // The server's own output, shown when a test file fails.
    let serverLog = "";
    const keep = (d) => { serverLog = (serverLog + d).slice(-20000); };
    server.stdout.on("data", keep);
    server.stderr.on("data", keep);
    let serverErrors = "";
    server.stderr.on("data", (d) => { serverErrors += d; });
    const stop = () => { try { server.kill(); } catch { /* already gone */ } };
    process.on("exit", stop);

    for (let i = 0; i < 60; i++) {
        const ok = await fetch(`http://localhost:${PORT}/api/health`).then((r) => r.ok).catch(() => false);
        if (ok) break;
        if (i === 59) { console.error("The API didn't start.\n" + serverErrors); process.exit(1); }
        await new Promise((r) => setTimeout(r, 1000));
    }

    // TEST_ONLY=30-,97 runs just the files whose names contain one of these (30 sets the demo chefs' passwords).
    const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.cjs") && (!process.env.TEST_ONLY || process.env.TEST_ONLY.split(",").some((part) => f.includes(part)))).sort();
    let failed = 0;
    for (const file of files) {
        process.stdout.write(`\n▶ ${file}\n`);
        // Run asynchronously: a blocking call would stop us reading the server's output, and on Linux the
        // server then freezes as soon as the pipe fills up (its console writes to a pipe are synchronous).
        const code = await new Promise((resolve) => {
            const child = spawn(process.execPath, [path.join(__dirname, file)], { cwd: root, env, stdio: "inherit" });
            child.on("exit", (c) => resolve(c ?? 1));
            child.on("error", () => resolve(1));
        });
        if (code !== 0) {
            failed++;
            const NL = String.fromCharCode(10);
            console.log(`${NL}--- last server output ---${NL}${serverLog.split(NL).slice(-60).join(NL)}${NL}--- end ---`);
        }
    }
    stop();
    // Windows can keep files locked for a moment after the server stops.
    await new Promise((res) => setTimeout(res, 500));
    try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* temp files, cleaned up by the system later */ }
    const drop = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) });
    // KEEP_TEST_DB=1 leaves the data in place (for demos and screenshots).
    if (process.env.KEEP_TEST_DB !== "1") await drop.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await drop.end();
    console.log(failed ? `\n${failed} test file(s) failed` : "\nAll integration tests passed");
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
