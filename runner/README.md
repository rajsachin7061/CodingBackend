# Isolated compiler deployment

Until configured, the API refuses execution. No public compiler is used. The API sends source and one stdin value to the runner for each execution. Keep request bodies, credentials and hidden test data out of logs.

## Prepare a dedicated host

Use a disposable Linux VM with Docker Compose and cgroup v2 only. Piston uses privileged mode for its sandbox, so treat the entire VM as untrusted. Keep it separate from the application host and its private network. Block access to cloud metadata, management networks and databases. Do not copy the backend repository, application .env, database credentials or Docker socket to the runner. Transfer only compose.yaml and Caddyfile from this folder. Review and pin image digests before production rollout.

Point a DNS name at the VM. Allow Caddy to obtain a trusted TLS certificate on ports 80 and 443. Keep port 2000 accessible only on the VM loopback interface. Limit access to the gateway to backend egress addresses where possible, preserving certificate validation. For upstream prerequisites see [Piston installation](https://github.com/engineer-man/piston#installation) and [runner limits](https://github.com/engineer-man/piston/blob/master/api/src/config.js).

## Start and install runtimes

In the folder containing the two deployment files, create a private .env on the VM. Replace the example DNS name. Generate the token once and transfer it to the backend through a secret manager. Do not use this command to overwrite an existing configuration.

```sh
umask 077
test ! -e .env && printf 'RUNNER_HOST=runner.example.org\nPISTON_API_TOKEN=%s\n' "$(openssl rand -hex 32)" > .env
docker compose config --quiet
docker compose up -d
curl -fsS http://127.0.0.1:2000/api/v2/packages
```

Select versions from the package list for Python 3, Java and GCC (C++). Install each package locally on the runner by replacing PACKAGE and VERSION below with its language and language_version values.

```sh
curl -fsS -H 'Content-Type: application/json' -d '{"language":"PACKAGE","version":"VERSION"}' http://127.0.0.1:2000/api/v2/packages
curl -fsS http://127.0.0.1:2000/api/v2/runtimes
```

Confirm Python, Java and C++ are listed. Check that unauthenticated requests to the HTTPS runtimes endpoint receive 403 and that package management is unreachable externally. Restrict outbound access after installation. Piston disables networking for submissions. Verify network isolation and resource enforcement on the target host before opening traffic.

## Connect the backend

Set these only on the backend, including Render if deployed there.

- COMPILER_PROVIDER=piston
- PISTON_API_URL=https://runner.example.org/api/v2 (a bare HTTPS origin also defaults to /api/v2)
- PISTON_API_TOKEN must match the VM gateway token (64 hexadecimal characters).

Restart the backend and run `npm run compiler:check` from CodingBackend with the same settings. Each language must read and echo a line of standard input. Test a sample problem through Run, Verify and Submit. Stop the runner and confirm the application reports unavailable without awarding credit. To disable execution, remove both the URL and token and restart the API. Production startup requires the two settings together.

The gateway accepts only authenticated runtime lookup and execution. The client allows four simultaneous jobs per API process and the VM allows four total. Each job gets 10 seconds and 512 MiB to compile, then 3 seconds and 256 MiB to run. Each output stream is limited to 16 KiB. Test normal workloads, especially JVM startup, before adjusting both client and server limits together. These checks cannot establish sandbox isolation on their own.
