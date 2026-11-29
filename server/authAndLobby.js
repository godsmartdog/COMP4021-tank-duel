// Auth + public live lobby (Lab 5/6 pattern). Mounted by server.js.
// Endpoints: /register, /signin, /signout, /validate.
// Lobby: visitors see live waiting queue; two different signed-in accounts pair into an isolated room.

const fs = require("fs");
const path = require("path");
const argon2 = require("argon2");

const USERS_FILE = path.join(__dirname, "..", "data", "users.json");
const VALID_COLORS = new Set(["blue", "red", "green", "yellow"]);
const waiting = [];
const occupied = new Set();
const socketUsers = new Map();

function readUsers() {
    const raw = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    const users = {};
    for (const key of Object.keys(raw)) {
        if (key === "_comment" || key === "users") continue;
        const value = raw[key];
        if (value && typeof value === "object" && value.password) users[key] = value;
    }
    return users;
}

function writeUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf8");
}

function defaultStats() {
    return {
        wins: 0, losses: 0, draws: 0, gamesPlayed: 0,
        kills: 0, deaths: 0, shotsFired: 0, hits: 0,
        ricochetKills: 0, powerupsCollected: 0
    };
}

function wordCharsOnly(text) {
    return /^\w+$/.test(text);
}

function registerRoutes(app) {
    app.post("/register", async (req, res) => {
        const { username, name, password } = req.body;
        const avatar = VALID_COLORS.has(req.body.avatar) ? req.body.avatar : "blue";
        const users = readUsers();
        if (!username || !name || !password) {
            res.json({ error: "Username/name/password cannot be empty." });
            return;
        }
        if (!wordCharsOnly(username)) {
            res.json({ error: "Username can only contain underscores, letters or numbers." });
            return;
        }
        if (password.length < 4) {
            res.json({ error: "Password must be at least 4 characters." });
            return;
        }
        if (users[username]) {
            res.json({ error: "Username has already been used." });
            return;
        }
        const displayName = name.trim();
        const duplicateName = Object.values(users).some(function (account) {
            return String(account.name || "").trim().toLowerCase() === displayName.toLowerCase();
        });
        if (duplicateName) {
            res.json({ error: "Display name has already been used." });
            return;
        }
        users[username] = { avatar, name: displayName, password: await argon2.hash(password), stats: defaultStats() };
        writeUsers(users);
        res.json({ success: true });
    });

    app.post("/signin", async (req, res) => {
        const { username, password } = req.body;
        const users = readUsers();
        const user = username ? users[username] : null;
        if (!user) {
            res.json({ error: "Incorrect username/password." });
            return;
        }
        const verified = await argon2.verify(user.password, password);
        if (!verified) {
            res.json({ error: "Incorrect username/password." });
            return;
        }
        req.session.user = { username, name: user.name || username, avatar: user.avatar || "blue" };
        res.json({ user: req.session.user });
    });

    app.post("/signout", (req, res) => {
        if (req.session.user) delete req.session.user;
        res.json({ success: true });
    });

    app.get("/validate", (req, res) => {
        if (!req.session.user) {
            res.status(401).json({ error: "You have not signed in." });
            return;
        }
        res.json({ user: req.session.user });
    });
}

function sessionUserOf(socket) {
    const session = socket.request && socket.request.session;
    return (session && session.user) || null;
}

function releaseOccupied(socket) {
    const user = sessionUserOf(socket);
    const username = socketUsers.get(socket.id) || (user && user.username);
    if (username) occupied.delete(username);
}

function publicWaitingList() {
    return waiting.map((w) => ({
        username: w.username,
        name: w.name || w.username,
        color: w.color || "blue"
    }));
}

function broadcastLobby(io) {
    io.emit("lobbyUpdate", { waiting: publicWaitingList() });
}

function registerSocketHandlers(io, socket, gameEngine) {
    // Immediately send live waiting queue to every connected browser (visitors included)
    socket.emit("lobbyUpdate", { waiting: publicWaitingList() });

    socket.on("joinLobby", (data) => {
        const sessionUser = sessionUserOf(socket);
        if (!sessionUser || !sessionUser.username) {
            socket.emit("lobbyError", "You must be signed in.");
            return;
        }
            // Lets a waiting player cancel matchmaking and pick another tank
    // Immediately removes the player from waiting queue by socketId OR username
    socket.on("leaveLobby", () => {
        const sessionUser = sessionUserOf(socket);
        const username = (sessionUser && sessionUser.username) || socketUsers.get(socket.id);

        let removed = false;
        for (let i = waiting.length - 1; i >= 0; i--) {
            if (waiting[i].socketId === socket.id || (username && waiting[i].username === username)) {
                waiting.splice(i, 1);
                removed = true;
            }
        }
        if (removed) {
            broadcastLobby(io);
        } else {
            socket.emit("lobbyUpdate", { waiting: publicWaitingList() });
        }
    });


        const username = sessionUser.username;
        const requestedColor = data && typeof data === "object" ? data.color : "blue";
        const color = VALID_COLORS.has(requestedColor) ? requestedColor : "blue";

        if (occupied.has(username)) {
            socket.emit("lobbyError", "Account already in lobby or match.");
            return;
        }
        if (waiting.some((w) => w.username === username)) return;

        socketUsers.set(socket.id, username);
        waiting.push({
            socketId: socket.id,
            username,
            name: sessionUser.name || username,
            color
        });
        broadcastLobby(io);

        if (waiting.length >= 2) {
            const pair = waiting.splice(0, 2);
            broadcastLobby(io);

            for (const player of pair) occupied.add(player.username);
            for (const player of pair) {
                const s = io.sockets.sockets.get(player.socketId);
                if (s) s.emit("lobbyReady", { players: pair.map((p) => p.username) });
            }

            const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const started = gameEngine && typeof gameEngine.startRoom === "function"
                ? gameEngine.startRoom(io, roomId, pair[0], pair[1])
                : false;

            if (!started) {
                for (const player of pair) occupied.delete(player.username);
                for (const player of pair) {
                    const s = io.sockets.sockets.get(player.socketId);
                    if (s) s.emit("lobbyError", "Could not start the match. Please try again.");
                }
            }
        }
    });

    // Returning to the home screen frees the account for a new match.
    socket.on("leaveGameOver", () => {
        releaseOccupied(socket);
        broadcastLobby(io);
    });

    socket.on("getLobby", () => {
        releaseOccupied(socket);
        socket.emit("lobbyUpdate", { waiting: publicWaitingList() });
    });

    socket.on("disconnect", () => {
        const index = waiting.findIndex((w) => w.socketId === socket.id);
        if (index >= 0) {
            waiting.splice(index, 1);
            broadcastLobby(io);
        }
        releaseOccupied(socket);
        socketUsers.delete(socket.id);
    });
}

module.exports = { registerRoutes, registerSocketHandlers };
