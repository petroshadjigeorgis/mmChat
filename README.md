# mmChat

Small Greek chat rooms. No dependencies.

## Run locally

Requires Node.js 20+.

```sh
node mmchat-server.js
```

Open http://localhost:3001. Enter a name and a room, then share the room name with others.

## Deploy

GitHub stores the code. Live chat needs the Node server, so GitHub Pages cannot host it. `render.yaml` is a Render web service: build `npm install`, start `node mmchat-server.js`, listen on `process.env.PORT`.

Rooms stay in memory and reset if the service restarts or the free instance sleeps.
