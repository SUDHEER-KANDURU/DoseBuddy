import test from "node:test";
import assert from "node:assert/strict";
import { disposableMysqlUrl } from "./integration/safe-db.ts";

test("MySQL integration URL fails closed outside the local disposable schema", () => {
  const original = process.env.DOSEBUDDY_TEST_MYSQL_URL;
  const originalDatabase = process.env.DOSEBUDDY_TEST_MYSQL_DATABASE;
  try {
    delete process.env.DOSEBUDDY_TEST_MYSQL_URL;
    delete process.env.DOSEBUDDY_TEST_MYSQL_DATABASE;
    assert.equal(disposableMysqlUrl(), undefined);
    for (const unsafe of [
      "mysql://user:secret@production.example/dosebuddy_test",
      "mysql://user:secret@127.0.0.1/dosebuddy",
      "mysql://user:secret@localhost/dosebuddy_test",
      "https://127.0.0.1/dosebuddy_test"
    ]) {
      process.env.DOSEBUDDY_TEST_MYSQL_URL = unsafe;
      assert.throws(() => disposableMysqlUrl(), /loopback dosebuddy test schema/);
    }
    process.env.DOSEBUDDY_TEST_MYSQL_URL = "mysql://test:dummy@127.0.0.1:3306/dosebuddy_test";
    assert.equal(disposableMysqlUrl(), process.env.DOSEBUDDY_TEST_MYSQL_URL);
    process.env.DOSEBUDDY_TEST_MYSQL_URL = "mysql://test:dummy@127.0.0.1:3306/dosebuddy_test_caregiver_20261205_a1b2c3d4";
    assert.throws(() => disposableMysqlUrl(), /loopback dosebuddy test schema/);
    process.env.DOSEBUDDY_TEST_MYSQL_DATABASE = "dosebuddy_test_caregiver_20261205_a1b2c3d4";
    assert.equal(disposableMysqlUrl(), process.env.DOSEBUDDY_TEST_MYSQL_URL);
    process.env.DOSEBUDDY_TEST_MYSQL_DATABASE = "dosebuddy_test_caregiver_20261205_deadbeef";
    assert.throws(() => disposableMysqlUrl(), /loopback dosebuddy test schema/);
  } finally {
    if (original === undefined) delete process.env.DOSEBUDDY_TEST_MYSQL_URL;
    else process.env.DOSEBUDDY_TEST_MYSQL_URL = original;
    if (originalDatabase === undefined) delete process.env.DOSEBUDDY_TEST_MYSQL_DATABASE;
    else process.env.DOSEBUDDY_TEST_MYSQL_DATABASE = originalDatabase;
  }
});
