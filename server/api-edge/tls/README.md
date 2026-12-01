Place the valid TLS certificate chain for `api.rotas.odontoart.com` in `fullchain.pem` and its matching private key in `privkey.pem` before starting `compose.api-edge.yaml`.

Keep both files on the server only. Do not commit or send the private key through chat. The gateway validates TLS at startup; it has no HTTP or insecure-certificate mode.
