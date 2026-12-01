import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const migrationDirectory = resolve(fileURLToPath(new URL("../migrations/", import.meta.url)));
const migrationNamePattern = /^\d{3}_[a-z0-9_]+\.sql$/;

export type MigrationFile = {
  name: string;
  checksum: string;
  sql: string;
};

export const loadMigrationManifest = async (): Promise<MigrationFile[]> => {
  const names = (await readdir(migrationDirectory))
    .filter((name) => migrationNamePattern.test(name))
    .sort();

  if (names.length === 0) {
    throw new Error(`No SQL migrations found in ${migrationDirectory}`);
  }

  return Promise.all(names.map(async (name) => {
    const sql = await readFile(resolve(migrationDirectory, name), "utf8");
    return {
      name,
      checksum: createHash("sha256").update(sql).digest("hex"),
      sql,
    };
  }));
};
