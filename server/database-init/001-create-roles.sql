\getenv runtime_role DB_USER
\getenv runtime_password DB_PASSWORD
\getenv migrator_role DB_MIGRATOR_USER
\getenv migrator_password DB_MIGRATOR_PASSWORD
\getenv target_database POSTGRES_DB

CREATE ROLE :"runtime_role"
  LOGIN PASSWORD :'runtime_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

CREATE ROLE :"migrator_role"
  LOGIN PASSWORD :'migrator_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

GRANT CONNECT ON DATABASE :"target_database" TO :"runtime_role", :"migrator_role";
GRANT CREATE ON DATABASE :"target_database" TO :"migrator_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT USAGE, CREATE ON SCHEMA public TO :"migrator_role";
