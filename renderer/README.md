# Start the PIMS renderer

The renderer is a local web app. Start it on the device where you want to use it, then choose a compatible PIMS host in the browser. All commands below run from the repository root.

## With Docker Compose

Start Docker and use Node.js 24 for the demo initializer.

```sh
npm run demo:init
docker compose up --build -d renderer
```

Only the renderer service starts. The shared demo Compose file reads the database password at configuration time, so run the initializer once per checkout. The renderer itself uses only the host API.

## With Node.js

With Node.js 24 installed, the renderer can also run directly.

```sh
npm run renderer
```

This starts a static file server using Node's built-in modules. Keep the terminal open while using it. Choose one startup method per port.

## Connect to a host

1. Open the [renderer](http://127.0.0.1:4173/). The connection screen works even before a host is running.
2. Enter the host address. The local demo defaults to `http://127.0.0.1:8080`. For a remote deployment, enter its HTTPS origin.
3. Obtain a signed identity token from the issuer trusted by that host. For the [local host setup](../host/README.md), select `owner` in the [demo issuer](http://127.0.0.1:4100/) and copy the token.
4. Paste the token and choose **Connect**. The renderer exchanges it for a short-lived PIMS session and displays the tables available to that identity. The footer shows the estimated end of this sign-in in your local time. Reconnect with a fresh identity token when prompted. Closing the page clears the session from memory.
