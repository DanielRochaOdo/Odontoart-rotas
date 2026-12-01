import { Pool } from "pg";
import { config } from "./config.js";

export const createDatabasePool = (max = config.PG_POOL_MAX, applicationName = "odontoart-api") =>
  new Pool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    max,
    application_name: applicationName,
  });
