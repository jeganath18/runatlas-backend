# Framework deployment examples

These upstream projects are useful for checking the generated container recipes. For the hosted console, follow the [step-by-step RunAtlas examples](https://runatlas.tech/docs/#examples). Import a copy you own with the application files at its root, then click Deploy. GitHub Actions builds on an isolated temporary branch and publishes to your GHCR package. RunAtlas verifies the workflow identity and image digest before pulling the container.

The examples below returned HTTP 200 in disposable ARM64 containers under the hosted plan's CPU and memory limits. The ASP.NET Core and Laravel examples also ran under gVisor on the Mumbai EC2 host. Example preparation is listed for layouts that require small changes or generated lockfiles.

| Framework | Upstream example | Project preparation |
| --- | --- | --- |
| Spring Boot | [Spring Boot getting-started guide](https://github.com/spring-guides/gs-spring-boot/tree/38a8f98982d8055279709e1db1278d48be562412/complete) | Use the completed Maven project. |
| Flask | [Flask JavaScript example](https://github.com/pallets/flask/tree/49943b5a94413a530761350f04e896f76e8d620e/examples/javascript) | Add a root `app.py` that imports the example's Flask app and list Flask in `requirements.txt`. |
| FastAPI | [FastAPI first steps](https://github.com/fastapi/fastapi/blob/a54b1613cc42a79de761d436d9e38e3c9dbed811/docs_src/first_steps/tutorial001.py) | Name the module `main.py` and list FastAPI in `requirements.txt`. |
| Node.js / Express | [Express hello-world](https://github.com/expressjs/express/blob/43fca52d28a422c8be48fd489cbd4f2d6152bab6/examples/hello-world/index.js) | Use the published `express` dependency, a start script, and an npm lockfile. |
| Laravel | [Laravel application skeleton](https://github.com/laravel/laravel/tree/238e7861b16b8ee97a20488fc239e4c614e2793e) | Generate and commit a `composer.lock`. The default managed recipe uses temporary files and in-memory sessions. |
| ASP.NET Core | [Microsoft minimal API sample](https://github.com/dotnet/AspNetCore.Docs.Samples/tree/df6d0a3aa5e3f0af44394495f3a8ce40a94ad361/fundamentals/minimal-apis/samples/ValidateOnBuildWeb) | Use the .NET 8 web project. In the validation example, resolve the scoped service from `context.RequestServices` so the test endpoint returns a successful response. |
| React | [Official Vite React template](https://github.com/vitejs/vite/tree/530dcb2e2bd25f641d058c73b4bf23c0693d7b54/packages/create-vite/template-react) | Generate and commit an npm lockfile. |
| Next.js | [Next.js hello-world example](https://github.com/vercel/next.js/tree/dd45957cf1aac970cfdbb7b88719c2fbf5a4c96c/examples/hello-world) | Generate and commit an npm lockfile. Keep a production start script. |
| Angular | [Angular CLI](https://github.com/angular/angular-cli) | Scaffold with `ng new`, choose a static build, and commit the npm lockfile. |
| Vue.js | [Official Vite Vue template](https://github.com/vitejs/vite/tree/530dcb2e2bd25f641d058c73b4bf23c0693d7b54/packages/create-vite/template-vue) | Generate and commit an npm lockfile. |
| Svelte | [Official Vite Svelte template](https://github.com/vitejs/vite/tree/530dcb2e2bd25f641d058c73b4bf23c0693d7b54/packages/create-vite/template-svelte) | Generate and commit an npm lockfile for the static build. |

## Deployment requirements

- The hosted plan uses one HTTP container with 256 MiB RAM, no outbound network access, and no persistent storage. Applications that depend on remote databases, third-party APIs, or persistent files need a different hosting configuration.
- The hosted console checks `/` and determines the container port from the generated recipe or Dockerfile. Servers must listen on all container interfaces and use the port supplied to the app. The health endpoint must respond successfully without authentication.
- Hosted npm and Composer builds can resolve dependencies when a lockfile is missing. Commit lockfiles for repeatable builds. Local automatic builds still require lockfiles for dependency installation.
- Keep credentials out of the source tree and image. A public repository can publish a private GHCR package. Use a temporary package-read token if required.
- Use a project-specific Dockerfile for monorepos, special operating-system dependencies, or build conventions outside the generated recipes.
