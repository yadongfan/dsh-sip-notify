# TLS test fixtures

`server.crt` and `server.key` are a throwaway, self-signed certificate and private key generated only for the offline TLS/SRTP tests. The certificate is its own CA (`CN=127.0.0.1`, SAN `IP:127.0.0.1, DNS:localhost`) and is created from `openssl.cnf`.

These files are **not** production credentials, must never be used to protect a real service, and must not be copied into a user's DSH profile. Tests read them from this directory to start the local mock SIP server; replacing them requires regenerating the certificate and key together.
