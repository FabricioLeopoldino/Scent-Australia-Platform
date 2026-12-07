// Proves that no script can quietly destroy live data, and that the guards
// which stop them are still there.
//
// WHY THIS EXISTS (2026-08-14). Four scripts carried a scope that was correct
// when written and silently stopped being correct:
//
//   cleanup-sm-test-data.cjs   `DELETE FROM production_orders` with no WHERE.
//                              Its pre-flight reported "no order belongs to a
//                              non-test client" — but that check JOINs clients,
//                              and MUSE orders are defined by client_id IS NULL,
//                              so every real MUSE order was invisible to it. It
//                              would have deleted SM-001 (#1020) and SM-002
//                              (#1021, a real customer order) while reporting
//                              that nothing real was touched.
//   e2e-muse-retail.cjs        creates and COMPLETES a real order on the Muse
//   e2e-muse-webhooks.cjs      store. Both headers still said the store was a
//                              playground with no live sales. It went retail on
//                              2026-08-10.
//   import-muse-catalog.cjs    rebuilds the catalogue from a CSV, written for an
//                              empty database. The catalogue now exists and has
//                              been hand-corrected — eleven wrong SKUs fixed on
//                              11 August would be overwritten.
//
// None of that was carelessness. A scope written down once goes stale in
// silence, and "I read it before running" is luck, not a mechanism. So the
// guards test a property that does not go stale: a real order carries a Shopify
// order number.
//
// Read-only, except that it RUNS two guarded scripts to prove they refuse.
// Those exit before touching anything.
//
// Run: node scripts/regression-script-guards.cjs
require('dotenv').config();
const { readFileSync, readdirSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = join(__dirname, '..');
const SCRIPTS = join(ROOT, 'scripts');
let failed = 0;
const check = (ok, label, detail = '') => {
  console.log(ok ? `  ok    ${label}` : `  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
};

// Comments are stripped before any of this is applied. The first version of
// this test matched raw source, so three scripts passed on their own header
// prose ("--commit" appearing in a usage comment), and a new file containing
// `// no ROLLBACK needed here` would have passed identically.
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');

// Each pattern must match a STATEMENT, not a keyword. `TRUNCATE` on its own
// matched regression-oil-position.cjs, whose line 45 asserts the ABSENCE of
// writes with `/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/` — a test that checks for
// no writes is not a script that writes.
const WRITES_DB = /\b(DELETE\s+FROM\s+\w|TRUNCATE\s+(TABLE\s+)?\w|UPDATE\s+\w+\s+SET|INSERT\s+INTO\s+\w)/i;
// Damage is not only SQL. muse-fix-wrong-skus.mjs and muse-assign-skus.mjs
// rewrite SKUs on the LIVE Shopify store; eleven wrong ones were fixed by hand
// on 11 August, so those are precisely the scripts that must not re-run blind.
//
// Only real mutations count. `graphql.json` and `method: 'POST'` are how you
// READ from Shopify's GraphQL API too, and matching them flagged
// check-muse-launch-readiness.mjs, which is read-only (verified: no mutation,
// no SQL write anywhere in it).
const WRITES_SHOPIFY = /\bmutation\s|productVariantsBulk|productUpdate|productSet\b|productCreate|inventorySetQuantities|\b(draft_)?orders\.json|\/variants\/\d+\.json/i;
// isTestCopy() (scripts/lib/test-copy.js; a hard-coded host check from 5 Nov to 8 Dec 2026):
// the test-copy guard. A suite carrying it
// exits before it can open the live database at all, so it cannot write there.
const GUARDED = /--apply|--commit|CLEANUP_DATABASE_URL|assertStoreNotLive|ROLLBACK|REFUSING TO RUN|process\.exit\(2\)|isTestCopy\(/;
// Offline by content: the store is the literal 'stub', fetch is replaced, and no
// database is opened — so a mutation name in it is a fake's answer, not a write.
// (regression-shopify-product-pattern.js, P7, matched only through its stub.)
const OFFLINE_STUB = (src) => /SHOP_DOMAIN = 'stub'/.test(src) && /globalThis\.fetch = /.test(src) && !/new Pool|DATABASE_URL/.test(src);

(async () => {
  console.log('\n1. Every script that writes to production data has some guard');
  // The audit that found these five, kept as a test so a sixth cannot appear
  // unnoticed — migrate-sa.js was found by this check, not by reading.
  //
  // Exemption is by CONTENT, not by filename. The first version skipped
  // anything called regression-*/integrity-*/check-*, which meant a file named
  // check-and-purge.cjs would be invisible to this test forever, and
  // cleanup-regression-residue.cjs was one rename away from exempting itself.
  // A regression is recognised by what it does: assert, and not offer to apply.
  const looksLikeATest = (src) =>
    /\bcheck\(|\bok\(|process\.exit\(fail/.test(src) && !/--apply|--commit/.test(src);

  // Suites that write test fixtures into the live database. This is a real
  // problem, not an exemption: running two of them on 2026-08-14 left 456 live
  // MUSE finished goods where there were 454, plus two production orders, a
  // test client and stock drift on three fixtures. The root cause is that they
  // have no teardown, and fixing that was explicitly deferred by the owner.
  //
  // So the list is a BASELINE, not a pardon. It must not grow: a new suite that
  // writes to production has to either clean up after itself or be argued for
  // here. cleanup-regression-residue.cjs is the cure until then.
  const WRITES_FIXTURES = [
    'regression-sm.js', 'regression-d16-makeorder.cjs', 'regression-fragrance-library-e2e.cjs',
    'regression-fragrance-library-naming.cjs', 'regression-fragrance-library-rf.cjs',
    'regression-muse-fulfillment.cjs', 'regression-muse-fragrance-register.js',
    'regression-muse-unmatched-alarm.js', 'verify-webhooks-d12.cjs',
    'regression-sa.js', 'regression-shopify-order-ingest.js',
    'regression-variant-oil-relink.js', 'regression-muse-fulfilment-model.js',
    // Added 2026-08-18 and, unlike the rest of this list, it DOES tear down —
    // its own product, audit rows and webhook_processed rows all go in a
    // finally block, verified by re-running and seeing the counts unchanged.
    // It is listed because this check classifies by what a file writes, not by
    // whether it cleans up, and inventing a "has teardown" detector to keep one
    // name off a list would be the wrong kind of clever.
    'regression-awaiting-shipment.js',
    // Also tears down, and asserts it: it writes to SA, which is a production
    // system in daily use, so it deletes its product and every transaction it
    // caused and then FAILS if a single row is left behind.
    'regression-warehouse-operators.js',
    // Added 2026-08-24. Tears down its product, its production order and lines,
    // its audit rows and its webhook_processed rows, and preflight's residue
    // check is the backstop that proves it.
    'regression-unmatched-orders.js',
    // Added 2026-08-25. Writes to SA, which is production: it removes its oil,
    // its movements, its tech-stock row and its batch receipts, then counts what
    // is left and fails if anything is.
    'regression-tech-stock-author.js',
    // Added 2026-08-31. Writes to SA: creates one oil, removes it and every
    // transaction it caused, then counts what is left and fails if anything is.
    'regression-stock-reason.js',
    // Added 2026-09-02. Writes to SM: one disposable client, two masters and one
    // production order. Removes all of it in dependency order and restores the
    // component's stock via a ledger row, then counts what is left.
    'regression-major-client-quick-order.js',
    // Added 2026-09-02. Writes to platform.users (+ its sa/sm mirrors) and
    // sa.warehouse_operators. Removes every row it created, in dependency
    // order, and fails if anything is left behind.
    'regression-warehouse-operator-on-create.js',
    // Added 2026-09-09. Writes one disposable SM product plus whatever
    // production_orders/lines/components the webhook creates from it. Deletes
    // in dependency order (components, lines, orders, transactions, product),
    // then the audit_log and webhook_processed rows it caused.
    'regression-atelier-line-properties.js',
    // Added 2026-09-09 (previously a read-only suite). One disposable SA
    // product and its single transaction, needed to prove a real ledger-vs-
    // shelf mismatch is still caught — no real product currently drifts, so
    // the only way to exercise that path is to build one that does. Deletes
    // the transaction then the product, and fails if the row is still there.
    'regression-statement.js',
    // Added 2026-09-11. Four disposable SA products (active, inactive, one with
    // a zero forecast, one whose value is typed as text) plus the forecast rows
    // its own .xlsx import creates, all stamped imported_by='regression'.
    // Deletes all of them and the temp spreadsheet, then counts what is left.
    'regression-forecast-import-report.js',
    // Added 2026-09-14. Three disposable SA oils (ZZFF_*) and one forecast row
    // each: one dated 200 days back, one dated today, one 200 days back but
    // worth zero litres. They exist to prove the staleness warning fires on the
    // first, stays quiet on the second, and — the point of the third — does not
    // shout about an old forecast that moves no number. Deleted in the finally
    // block, which then counts what is left and fails if anything remains.
    'regression-forecast-freshness.js',
    // Added 2026-09-15. One disposable spare part, one BOM line hung off the
    // empty REFURB_SCENTPRO_700 variant, and a real fulfilment of ONE unit of a
    // real refurbished machine — the resolver reads a static map, so a
    // throwaway machine cannot exercise the path at all. Sale and cancellation
    // both run; the cancellation is the restore and is verified, and the finally
    // block puts the machine back by hand if the run dies between the two. It
    // uses the 700 Medium because that variant is empty, so no real component is
    // ever dragged in — the first attempt used a variant holding the real PRO
    // bottle and left it one unit out.
    'regression-machine-bom-consumption.js',
  ];

  const unguarded = [];
  const newFixtureWriters = [];
  for (const f of readdirSync(SCRIPTS)) {
    if (!/\.(cjs|js|mjs)$/.test(f)) continue;
    const src = stripComments(readFileSync(join(SCRIPTS, f), 'utf8'));
    if (!(WRITES_DB.test(src) || WRITES_SHOPIFY.test(src))) continue;
    if (GUARDED.test(src) || OFFLINE_STUB(src)) continue;
    if (looksLikeATest(src)) {
      if (!WRITES_FIXTURES.includes(f)) newFixtureWriters.push(f);
      continue;
    }
    unguarded.push(f);
  }
  check(unguarded.length === 0,
    'no script that reshapes production data is unguarded', unguarded.join(', '));
  check(newFixtureWriters.length === 0,
    'no NEW suite writes test fixtures into the live database', newFixtureWriters.join(', '));
  console.log(`     (${WRITES_FIXTURES.length} known suites write fixtures to the live DB — `
    + `no teardown, cleaned by cleanup-regression-residue.cjs)`);

  console.log('\n2. Every delete of an order is scoped, not just the ones I noticed');
  // The first version asserted that one particular string was absent. That
  // passes on `DELETE FROM production_orders WHERE true`. So instead: find EVERY
  // delete against the orders table and require each one to carry the scope.
  const cleanupRaw = stripComments(readFileSync(join(SCRIPTS, 'cleanup-sm-test-data.cjs'), 'utf8'));
  // The scope is held in a `SAFE` constant and interpolated, so the literal does
  // not appear at the delete sites. Resolve it before matching — otherwise this
  // check fails on correct code, which is how it first behaved.
  const safeDef = cleanupRaw.match(/const SAFE = `([^`]+)`/);
  check(!!safeDef && /shopify_order_id IS NULL/.test(safeDef[1])
        && /shopify_order_number IS NULL/.test(safeDef[1]),
    'SAFE excludes orders carrying either Shopify identifier', safeDef?.[1]);
  const cleanup = safeDef ? cleanupRaw.split('${SAFE}').join(safeDef[1]) : cleanupRaw;
  const orderDeletes = [...cleanup.matchAll(/DELETE FROM production_orders([^`'"]*)/gi)]
    .map((m) => m[1].trim());
  check(orderDeletes.length > 0, 'the file still deletes orders (otherwise this check is vacuous)');
  const unscoped = orderDeletes.filter((tail) => !/shopify_order_id IS NULL/i.test(tail));
  check(unscoped.length === 0, 'every DELETE FROM production_orders is scoped',
    unscoped.map((t) => `"…${t.slice(0, 40)}"`).join(', '));
  check(/shopify_order_id IS NOT NULL OR shopify_order_number IS NOT NULL/.test(cleanup),
    'and its pre-flight refuses outright if any order came from the store');
  // The disjunct that deleted every orphan regardless of the order guard.
  check(!/DELETE FROM external_processing[\s\S]{0,120}production_order_id IS NULL/i.test(cleanup),
    'external_processing is no longer deleted unconditionally via an OR');

  console.log('\n3. The live-store guard is shared, and actually reached');
  check(existsSync(join(SCRIPTS, 'lib/live-store-guard.cjs')), 'the shared guard exists');
  for (const f of ['e2e-muse-retail.cjs', 'e2e-muse-webhooks.cjs', 'import-muse-catalog.cjs']) {
    const src = stripComments(readFileSync(join(SCRIPTS, f), 'utf8'));
    check(/assertStoreNotLive\(/.test(src), `${f} calls the shared guard`);
  }
  // Reaching it matters as much as calling it: the call must come before the
  // script's first write. Searched only inside the main block — helper
  // functions are DEFINED earlier in the file but run later, and scanning the
  // whole file made this fail on correct code.
  for (const f of ['e2e-muse-retail.cjs', 'e2e-muse-webhooks.cjs']) {
    const whole = stripComments(readFileSync(join(SCRIPTS, f), 'utf8'));
    const mainAt = whole.indexOf('(async () => {');
    const main = mainAt === -1 ? whole : whole.slice(mainAt);
    const at = main.indexOf('assertStoreNotLive');
    const firstWrite = Math.min(
      ...[/method:\s*['"]POST['"]/i, /UPDATE\s+products/i, /draft_orders\.json/i]
        .map((re) => { const m = re.exec(main); return m ? m.index : Infinity; }));
    check(at !== -1 && at < firstWrite,
      `${f} calls it before its first write`, `guard@${at} write@${firstWrite}`);
  }
  // NOT asserted: that these files contain no rule of their own. The earlier
  // version failed the build if anyone added a second inline check, which
  // punishes defence in depth. What must not happen is a DIVERGENT rule, and
  // section 4b pins the shared one instead.

  console.log('\n4. The guard itself refuses — not just present, but firing');
  //
  // The first version of this section ran e2e-muse-retail.cjs and
  // e2e-muse-webhooks.cjs for real, and trusted the guard to stop them. That was
  // the most dangerous thing in this whole change set:
  //
  //   · those scripts talk to Shopify with MUSE_SHOPIFY_*, while the guard reads
  //     PLATFORM_DATABASE_URL. Different systems, no linkage — point the DB at a
  //     Neon branch (the documented rehearsal workflow) and the "safety test"
  //     creates, pays and fulfils a REAL order on the live store;
  //   · the 60s test timeout was shorter than the script's own 90s timeout, so a
  //     run that got past the guard would be killed AFTER the paid order and the
  //     forced stock change, but BEFORE its cleanup.
  //
  // A guard test must never invoke the guarded thing against production. The
  // guard is now exercised directly in a child process — process.exit(2) has to
  // be observable — and the scripts are only checked structurally, above.
  // GitHub's check (no .env, no database) cannot ask the live database, so this
  // one check runs on a developer machine only; the structural checks run everywhere.
  if (!process.env.PLATFORM_DATABASE_URL) console.log('  skip  assertStoreNotLive against the live database — no database here (CI)');
  else {
    const harness = `
      process.env.PLATFORM_DATABASE_URL = ${JSON.stringify(process.env.PLATFORM_DATABASE_URL || '')};
      require(${JSON.stringify(join(SCRIPTS, 'lib/live-store-guard.cjs'))})
        .assertStoreNotLive('regression harness — writes nothing')
        .then(() => { console.log('GUARD_ALLOWED'); process.exit(0); });
    `;
    let code = 0, out = '';
    try {
      out = execFileSync(process.execPath, ['-e', harness],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
    } catch (e) { code = e.status; out = `${e.stdout || ''}${e.stderr || ''}`; }
    check(code === 2 && /REFUSING TO RUN/.test(out),
      'assertStoreNotLive exits 2 and refuses against the live database', `exit ${code}`);
    check(!/GUARD_ALLOWED/.test(out), 'it did not fall through');
  }

  console.log('\n4b. It reads evidence the guarded scripts cannot erase');
  const guardSrc = readFileSync(join(SCRIPTS, 'lib/live-store-guard.cjs'), 'utf8');
  // production_orders alone was the original signal and it was wrong twice over:
  // a retail sale covered by finished stock creates no production order at all
  // (webhooks.js returns order: null), and those rows live in the table the
  // guarded scripts delete from.
  check(/webhook_processed/.test(guardSrc), 'webhook history is one of the signals');
  check(/shopify_sale/.test(guardSrc), 'the sale ledger is another');
  check(/shopify_order_id IS NOT NULL/.test(guardSrc),
    'and orders are matched by Shopify id, not only by display number');
  check(/treated as live/.test(guardSrc),
    'a signal that cannot be READ counts as live — the guard fails closed');

  console.log('\n5. The acknowledgement cannot be muscle memory');
  const guard = readFileSync(join(SCRIPTS, 'lib/live-store-guard.cjs'), 'utf8');
  check(/I_KNOW_THE_MUSE_STORE_IS_LIVE/.test(guard),
    'the override names the store, so it cannot be typed by habit');
  check(/process\.exit\(2\)/.test(guard), 'refusing exits non-zero, so CI or a wrapper notices');

  console.log('\n6. The one-time SA migration cannot run a second time');
  // Found by check 1 above, not by eye — the manual sweep had classified it as
  // guarded because it protects its SOURCE thoroughly. Nothing protected the
  // TARGET: `node scripts/migrate-sa.js` with no arguments drops schema sa and
  // public and deletes platform users, and asked nothing before doing it.
  const mig = readFileSync(join(SCRIPTS, 'migrate-sa.js'), 'utf8');
  check(/REFUSING TO RUN — the platform is already in service/.test(mig),
    'it refuses once the platform is in service');
  check(/exclusivity/.test(mig) && /platform\.users/.test(mig) && /sm\.products WHERE sku IS NOT NULL/.test(mig),
    'it decides that from three independent signals, not one');
  check(/MIGRATE_SA_I_HAVE_A_BACKUP/.test(mig),
    'the override demands a backup was taken, in its own name');
  // --reconcile-only reads and must stay usable, or the guard would cost a
  // legitimate tool. Measured by position rather than a regex window: the guard
  // must open inside `if (!RECONCILE_ONLY)` and close before the next `\n  }`
  // at that indentation.
  const guardAt = mig.indexOf('REFUSING TO RUN — the platform is already in service');
  const openAt = mig.lastIndexOf('if (!RECONCILE_ONLY) {', guardAt);
  const closeAt = mig.indexOf('\n  }', openAt);
  check(openAt !== -1 && guardAt > openAt && closeAt > guardAt,
    'and --reconcile-only is still allowed through',
    `open=${openAt} guard=${guardAt} close=${closeAt}`);

  console.log('\n7. The importer will not overwrite a catalogue that exists');
  const imp = readFileSync(join(SCRIPTS, 'import-muse-catalog.cjs'), 'utf8');
  check(/IMPORT_OVER_LIVE_CATALOGUE/.test(imp), 'it refuses when MUSE products with SKUs exist');
  check(/sku IS NOT NULL/.test(imp), 'and it measures that from the SKUs actually present');

  console.log('');
  console.log('8. The server verifies the database certificate');
  // Static, because the failure is silent: a copied pool config with
  // rejectUnauthorized:false connects perfectly and says nothing. Set to true
  // on 2026-08-25 after measuring that Neon already presents a trusted chain.
  // The SECURITY WARNING in the Render log is separate - it comes from
  // sslmode=require in the connection string, which is an environment variable.
  for (const rel of ['../server/db.js', '../server/sm/db.js']) {
    const src = stripComments(readFileSync(join(SCRIPTS, rel), 'utf8'));
    check(!/rejectUnauthorized:\s*false/.test(src),
      `${rel.replace('../', '')} does not accept any certificate`);
  }

  // A suite that boots its own server runs the startup migrations on whatever
  // database it is given, and dotenv gives it the LIVE one. Every such suite must
  // refuse anything but the test copy (5 Nov 2026: 22 of them did not). A new
  // suite written without the guard fails here, before anyone runs it.
  // regression-webhook-lazy-connect.js is exempt: it boots with NO database, on purpose.
  console.log('\nSuites that boot their own server refuse anything but the test copy');
  const booters = readdirSync(SCRIPTS).filter((f) => /^regression-.*\.(c?js|mjs)$/.test(f))
    .filter((f) => f !== 'regression-webhook-lazy-connect.js')
    .filter((f) => /server\/index\.js/.test(stripComments(readFileSync(join(SCRIPTS, f), 'utf8'))));
  // Comments stripped: a guard that was commented out must not count (code review, 5 Nov).
  const bootersUnguarded = booters.filter((f) => !/isTestCopy\(/.test(stripComments(readFileSync(join(SCRIPTS, f), 'utf8'))));
  check(booters.length > 0 && bootersUnguarded.length === 0,
    `all ${booters.length} server-booting suites carry the test-copy guard`, bootersUnguarded.join(', '));

  // One definition of the test copy, and no way round it (8 Dec 2026, reliability plan phase 3).
  console.log('\nThe test-copy check refuses the live database, always');
  const { isTestCopy } = require('./lib/test-copy.js');
  const saved = process.env.TEST_DB_HOST_PREFIX;
  process.env.TEST_DB_HOST_PREFIX = 'ep-green-sun-';
  check(isTestCopy('postgres://u@ep-green-sun-1.neon.tech/db') && !isTestCopy('postgres://u@ep-cold-fog-1.neon.tech/db') && !isTestCopy(''),
    'test copy accepted, live and empty refused');
  process.env.TEST_DB_HOST_PREFIX = 'ep-cold-fog-';
  check(!isTestCopy('postgres://u@ep-cold-fog-1.neon.tech/db'), 'live refused even when the prefix is mis-set to it');
  process.env.TEST_DB_HOST_PREFIX = '';
  check(!isTestCopy('postgres://u@ep-green-sun-1.neon.tech/db'), 'no prefix set → nothing is the test copy');
  if (saved === undefined) delete process.env.TEST_DB_HOST_PREFIX; else process.env.TEST_DB_HOST_PREFIX = saved;
  const overrides = readdirSync(SCRIPTS).filter((f) => /\.(c?js|mjs)$/.test(f) && f !== 'regression-script-guards.cjs')
    .filter((f) => /REGRESSION_ALLOW_PRODUCTION/.test(stripComments(readFileSync(join(SCRIPTS, f), 'utf8'))));
  check(overrides.length === 0, 'no script keeps the old "run on live anyway" override', overrides.join(', '));

  // Start-up runs on every deploy, against LIVE. A seed there that UPDATEs on
  // conflict silently undoes what someone set on screen: the supplier seed reset
  // every lead time it knew on each start, from July to 7 Nov 2026.
  console.log('\nStart-up seeds never overwrite what people set');
  const saIndex = stripComments(readFileSync(join(ROOT, 'server/sa/index.js'), 'utf8'));
  // Since 9 Nov 2026 there is no supplier seed at all: even an insert-only one
  // brings back a supplier someone deleted or merged (BELL, the six fragrance
  // houses nobody here buys from). The registry is people's, not code's.
  const supplierSeeds = saIndex.match(/INSERT INTO suppliers \(name, lead_time\) VALUES \(\$1, \$2\)\s*ON CONFLICT/g) || [];
  check(supplierSeeds.length === 0, `no start-up code seeds the supplier list (${supplierSeeds.length} found)`);

  console.log(failed === 0 ? '\n✅ script-guards: all checks passed' : `\n❌ ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
