# Cedar

Cedar is the Node.js backend for [runatlas](https://runatlas.tech). [Launchpad](https://github.com/Jeganath18/launchpad-console) serves as the frontend.

Cedar handles GitHub OAuth, repository imports, framework detection, Dockerfile and workflow generation, container deployment, domain routing, and deployment expiry. Hosted applications are built in the repository owner's GitHub Actions workflow and pulled from GitHub Container Registry. The runatlas production runtime uses AWS ARM64 compute in Mumbai.

## Stack

Node.js 22, Express, Docker, Python 3, and Caddy. The cloud package includes AWS, Azure, and Google Cloud SDKs. AWS is the current production target.

## Run locally

```sh
npm ci
node local/server.js
```

The local API listens on `127.0.0.1:5001`. Use Docker Desktop to deploy sample applications. See [LOCAL.md](LOCAL.md) for GitHub OAuth, Postman, and local deployment instructions. Put local OAuth credentials in the ignored `.env.local` file.

## Tests and cloud setup

```sh
node --test local/*.test.js
npm --prefix cloud ci
npm --prefix cloud test
```

See [cloud/SETUP.md](cloud/SETUP.md) and [cloud/AWS.md](cloud/AWS.md) for hosted deployment. Use the configuration templates in `cloud/` and keep populated credentials outside Git.
