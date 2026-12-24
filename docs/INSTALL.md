# Install PostScope

Pick one of the three ways below. Analysis of a collection runs in your browser in all of them.

## What you need

- Git, to get the source
- [Node.js](https://nodejs.org/) 22 or newer (24 LTS recommended), with npm
- Docker with Compose, only for the Docker way

```bash
git clone https://github.com/winksen/Postscope-App.git
cd Postscope-App
```

## Run it for development

```bash
npm ci
npm run dev
```

Open `http://localhost:3010`.

## Run it from source for daily use

```bash
npm ci
npm run build
npm run start
```

Open `http://localhost:3010`. The defaults store nothing on the server (`LOGGING_MODE=off`).

## Run it with Docker

```bash
docker compose up -d --build
```

Open `http://localhost:3010`. The port is bound to this machine only. Stop it with `docker compose down`.

## Use the command line

```bash
npm ci
npm run scan -- path/to/collection.json
npm run scan -- --help
```

## Settings and team use

Before others can reach the app, read the [deployment guide](DEPLOYMENT.md) and the [security guide](SECURITY.md). `.env.example` lists the settings, and `npm run scan -- doctor` reports unsafe ones.

## Update

```bash
git pull
npm ci
npm run build
```

Then restart the server, or run `docker compose up -d --build` again. Read the [changelog](../CHANGELOG.md) first, and back up the team library if you use one ([recovery guide](RECOVERY.md)).

## Problems

See [Report a bug](REPORTING_BUGS.md).
