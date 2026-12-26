# Password migration

1. Install dependencies with `npm ci` and deploy the updated backend to every instance sharing the database. Stop old instances before enabling logins. Old builds cannot verify upgraded accounts.
2. From CodingBackend, run `npm run migrate:passwords` to count legacy records using the configured MongoDB connection. This command only prints counts.
3. Run `npm run migrate:passwords -- --apply` once the target database and deployment are confirmed. Each successful update replaces the original password with a salted Argon2id hash in one write. It cannot recover the original password. Concurrent password changes take precedence.
4. Repeat the count and confirm both numbers are zero. The migration can resume after interruption. Investigate any remaining malformed or mixed records individually. Use a password reset if needed.

Successful legacy sign-ins also upgrade individual accounts. Users keep their existing passwords. Only roll back to a version that supports password hashes. Treat existing backups containing plaintext credentials as sensitive and restrict access to them.
