// Auth + public live lobby + Public/Private custom rooms (Lab 5/6 pattern).
// Mounted by server.js.

const fs = require("fs");
const path = require("path");
const argon2 = require("argon2");

const USERS_FILE = path.join(__dirname, "..", "data", "users.json");
const VALID_COLORS = new Set(["blue", "red", "green", "yellow"]);

const waiting = [];          // Quick-match queue: [{ socketId, username, name, color }]
const openRooms = new Map(); // Custom rooms: roomId -> { id, name, password, host }
const occupied = new Set();  // Usernames currently inside an active match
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
        users[username] = {
            avatar,
            name: displayName,
            password: await argon2.hash(password),
            stats: defaultStats()
        };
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

function publicRoomList() {
    // Never expose raw room password to clients — only `isPrivate` boolean
    return Array.from(openRooms.values()).map((r) => ({
        id: r.id,
        name: r.name,
        hostUsername: r.host.username,
        hostName: r.host.name,
        hostColor: r.host.color,
        isPrivate: Boolean(r.password)
    }));
}

function broadcastLobby(io) {
    io.emit("lobbyUpdate", {
        waiting: publicWaitingList(),
        rooms: publicRoomList()
    });
}

function removeFromWaiting(socket) {
    const sessionUser = sessionUserOf(socket);
    const username = (sessionUser && sessionUser.username) || socketUsers.get(socket.id);
    let removed = false;
    for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].socketId === socket.id || (username && waiting[i].username === username)) {
            waiting.splice(i, 1);
            removed = true;
        }
    }
    return removed;
}

function removeHostedRooms(socket) {
    const sessionUser = sessionUserOf(socket);
    const username = (sessionUser && sessionUser.username) || socketUsers.get(socket.id);
    let removed = false;
    for (const [id, r] of openRooms.entries()) {
        if (r.host.socketId === socket.id || (username && r.host.username === username)) {
            openRooms.delete(id);
            removed = true;
        }
    }
    return removed;
}

function launchMatch(io, roomId, p1, p2, gameEngine) {
    const pair = [p1, p2];
    for (const player of pair) occupied.add(player.username);
    for (const player of pair) {
        const s = io.sockets.sockets.get(player.socketId);
        if (s) s.emit("lobbyReady", { players: pair.map((p) => p.username) });
    }

    const started = gameEngine && typeof gameEngine.startRoom === "function"
        ? gameEngine.startRoom(io, roomId, p1, p2)
        : false;

    if (!started) {
        for (const player of pair) occupied.delete(player.username);
        for (const player of pair) {
            const s = io.sockets.sockets.get(player.socketId);
            if (s) s.emit("lobbyError", "Could not start the match. Please try again.");
        }
    }
}

function registerSocketHandlers(io, socket, gameEngine) {
    // Send live waiting queue & open rooms immediately to every visitor
    socket.emit("lobbyUpdate", {
        waiting: publicWaitingList(),
        rooms: publicRoomList()
    });

    // 1. Quick Search: Auto-join an open Public Room first, otherwise join Waiting Queue
    socket.on("joinLobby", (data) => {
        const sessionUser = sessionUserOf(socket);
        if (!sessionUser || !sessionUser.username) {
            socket.emit("lobbyError", "You must be signed in.");
            return;
        }
        const username = sessionUser.username;
        const requestedColor = data && typeof data === "object" ? data.color : "blue";
        const color = VALID_COLORS.has(requestedColor) ? requestedColor : "blue";

        if (occupied.has(username)) {
            socket.emit("lobbyError", "Account already in a match.");
            return;
        }
        if (waiting.some((w) => w.username === username)) return;

        // Close any custom room this player was hosting before joining quick search
        removeHostedRooms(socket);

        // Auto-join the first open Public Room (never joins Private rooms)
        let publicRoom = null;
        for (const r of openRooms.values()) {
            if (!r.password && r.host.username !== username) {
                publicRoom = r;
                break;
            }
        }
        if (publicRoom) {
            openRooms.delete(publicRoom.id);
            broadcastLobby(io);
            socketUsers.set(socket.id, username);
            const joiner = {
                socketId: socket.id,
                username,
                name: sessionUser.name || username,
                color
            };
            launchMatch(io, publicRoom.id, publicRoom.host, joiner, gameEngine);
            return;
        }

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
            const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            launchMatch(io, roomId, pair[0], pair[1], gameEngine);
        }
    });

    // 2. Quick Search: Cancel Search immediately (matches socket.id OR username)
    socket.on("leaveLobby", () => {
        const changed = removeFromWaiting(socket);
        if (changed) {
            broadcastLobby(io);
        } else {
            socket.emit("lobbyUpdate", {
                waiting: publicWaitingList(),
                rooms: publicRoomList()
            });
        }
    });

    // 3. Custom Room: Create Public (blank password) or Private (with password) Room
    socket.on("createRoom", (data = {}) => {
        const sessionUser = sessionUserOf(socket);
        if (!sessionUser || !sessionUser.username) {
            socket.emit("lobbyError", "You must be signed in to create a room.");
            return;
        }
        const username = sessionUser.username;
        if (occupied.has(username)) {
            socket.emit("lobbyError", "Account already in a match.");
            return;
        }

        // Remove from quick queue or any previous hosted room
        removeFromWaiting(socket);
        removeHostedRooms(socket);

        const roomName = String(data.roomName || "").trim().slice(0, 20) || `${sessionUser.name || username}'s Room`;
        const password = String(data.password || "").trim().slice(0, 20);
        const color = VALID_COLORS.has(data.color) ? data.color : "blue";
        const roomId = `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

        const host = {
            socketId: socket.id,
            username,
            name: sessionUser.name || username,
            color
        };

        // If creating a Public Room while someone is already in Quick Search, pair immediately
        if (!password) {
            const wIdx = waiting.findIndex((w) => w.username !== username);
            if (wIdx >= 0) {
                const opponent = waiting.splice(wIdx, 1)[0];
                broadcastLobby(io);
                socketUsers.set(socket.id, username);
                launchMatch(io, roomId, host, opponent, gameEngine);
                return;
            }
        }

        socketUsers.set(socket.id, username);
        openRooms.set(roomId, {
            id: roomId,
            name: roomName,
            password,
            host
        });

        socket.emit("roomHosted", { roomId, name: roomName, isPrivate: Boolean(password) });
        broadcastLobby(io);
    });

    // 4. Custom Room: Host closes their open room
    socket.on("closeRoom", () => {
        const changed = removeHostedRooms(socket);
        if (changed) {
            broadcastLobby(io);
        } else {
            socket.emit("lobbyUpdate", {
                waiting: publicWaitingList(),
                rooms: publicRoomList()
            });
        }
    });

    // 5. Custom Room: Join an open Public or Private Room
    socket.on("joinRoom", (data = {}) => {
        const sessionUser = sessionUserOf(socket);
        if (!sessionUser || !sessionUser.username) {
            socket.emit("lobbyError", "Please sign in first to join a room.");
            return;
        }
        const username = sessionUser.username;
        const room = openRooms.get(data.roomId);
        if (!room) {
            socket.emit("lobbyError", "Room no longer exists.");
            broadcastLobby(io);
            return;
        }
        if (room.host.username === username) {
            socket.emit("lobbyError", "You cannot join your own room.");
            return;
        }
        if (occupied.has(username)) {
            socket.emit("lobbyError", "Account already in a match.");
            return;
        }
        if (room.password && String(data.password || "").trim() !== room.password) {
            socket.emit("lobbyError", "Incorrect room password.");
            return;
        }

        // Remove challenger from quick search or their own hosted room
        removeFromWaiting(socket);
        removeHostedRooms(socket);
        openRooms.delete(room.id);
        broadcastLobby(io);

        const color = VALID_COLORS.has(data.color) ? data.color : "red";
        socketUsers.set(socket.id, username);
        const joiner = {
            socketId: socket.id,
            username,
            name: sessionUser.name || username,
            color
        };
        launchMatch(io, room.id, room.host, joiner, gameEngine);
    });

    // Returning to the home screen frees the account for a new match
    socket.on("leaveGameOver", () => {
        releaseOccupied(socket);
        broadcastLobby(io);
    });

    socket.on("getLobby", () => {
        releaseOccupied(socket);
        socket.emit("lobbyUpdate", {
            waiting: publicWaitingList(),
            rooms: publicRoomList()
        });
    });

    socket.on("disconnect", () => {
        const wChanged = removeFromWaiting(socket);
        const rChanged = removeHostedRooms(socket);
        if (wChanged || rChanged) broadcastLobby(io);
        releaseOccupied(socket);
        socketUsers.delete(socket.id);
    });
}

module.exports = { registerRoutes, registerSocketHandlers };
