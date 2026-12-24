# Mafia

Multiplayer Mafia for 4 to 16 players. Everyone joins from their own phone or laptop with a room code.

## Run it on your computer

Needs Node 20 or newer.

    npm install
    npm start

Open http://localhost:3000. To try it alone, open four tabs: each tab is a separate player.
Friends on the same Wi-Fi can use http://YOUR-COMPUTER-IP:3000.

## Put it online

### Render (free)

1. Put these files in a GitHub repository, with `package.json` at the top level.
2. On render.com choose New, then Blueprint, and pick the repository. `render.yaml` holds the settings.
3. When the deploy finishes, open the `onrender.com` link and share it.

The free plan sleeps after 15 minutes without traffic and takes about a minute to wake.

### Your own server

    docker build -t mafia .
    docker run -d --restart unless-stopped -p 3000:3000 mafia

Put it behind HTTPS. With Caddy that is the whole config:

    mafia.example.com {
        reverse_proxy localhost:3000
    }

## Good to know

- Rooms live in memory. Restarting or redeploying the server ends running games.
- Run one instance only. Two instances would not share rooms.
- Serverless hosts such as Vercel and Netlify don't suit this server, because it needs to keep running.
- `PORT` and `MAX_ROOMS` (default 500) are optional environment variables.

## Code

- `game.js`: rules, roles and what each player may see
- `server.js`: web server, rooms and connections
- `public/`: the page
- `npm test`: rule checks and 2,000 simulated games

Fonts: Caprasimo and Hanken Grotesk, both under the SIL Open Font License.
