// Server-authoritative 1v1 match engine.
// Owns the 30 Hz room loop, tank/bullet physics, 4 tank perks, power-ups and match end.
// Clients only render snapshots and send input over Socket.IO.

const { performance } = require("perf_hooks");
const statsAndRank = require("./statsAndRank");

const CONFIG = {
    arenaW: 1200,
    arenaH: 800,
    tile: 50,
    killsToWin: 3,
    matchSeconds: 180,
    tickMs: 1000 / 30,
    countdownMs: 3000,
    tankRadius: 18,
    tankSpeed: 190,
    bulletRadius: 6,
    bulletSpeed: 420,
    cheatBulletSpeed: 1000,
    bulletLifeMs: 5000,
    maxBounces: 3,
    fireCooldownMs: 420,
    cheatCooldownMs: 80,
    tripleSpread: 0.16,
    respawnMs: 2000,
    spawnProtectMs: 1500,
    powerUpIntervalMs: 10000,
    maxPowerUps: 3,
    shieldMs: 15000,
    speedMs: 8000,
    tripleMs: 8000
};

// Pre-match tank class perks by selected color
// Pre-match tank class perks with tradeoffs (Blue = pure balanced)
const TANK_PERKS = {
    blue:   { tankSpeed: 190, bulletSpeed: 420, fireCooldownMs: 420 }, // Balanced
    red:    { tankSpeed: 165, bulletSpeed: 540, fireCooldownMs: 480 }, // Fast Shell, slower move/reload
    green:  { tankSpeed: 235, bulletSpeed: 360, fireCooldownMs: 460 }, // Fast Move, slower shell/reload
    yellow: { tankSpeed: 170, bulletSpeed: 370, fireCooldownMs: 300 }  // Fast Reload, slower move/shell
};


const MAZE = [
    "########################",
    "#......................#",
    "#..##..............##..#",
    "#..##..............##..#",
    "#......................#",
    "#....####......####....#",
    "#.......#......#.......#",
    "#.......#......#.......#",
    "#.......#......#.......#",
    "#....####......####....#",
    "#......................#",
    "#..##..............##..#",
    "#..##..............##..#",
    "#......................#",
    "#......................#",
    "########################"
];

const SPAWNS = [
    { x: 2 * CONFIG.tile + CONFIG.tile / 2, y: 7 * CONFIG.tile + CONFIG.tile / 2 },
    { x: 21 * CONFIG.tile + CONFIG.tile / 2, y: 7 * CONFIG.tile + CONFIG.tile / 2 }
];

const WALLS = buildWalls(MAZE, CONFIG.tile);

// roomId -> live room, and socket.id -> roomId for O(1) input routing.
const rooms = new Map();
const socketRooms = new Map();

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function buildWalls(rows, tile) {
    const walls = [];
    rows.forEach((row, ty) => {
        [...row].forEach((ch, tx) => {
            if (ch === "#") {
                walls.push({ x: tx * tile, y: ty * tile, w: tile, h: tile });
            }
        });
    });
    return walls;
}

function circleHitsRect(cx, cy, radius, rect) {
    const nx = clamp(cx, rect.x, rect.x + rect.w);
    const ny = clamp(cy, rect.y, rect.y + rect.h);
    return (cx - nx) ** 2 + (cy - ny) ** 2 < radius * radius;
}

function circleHitsAny(x, y, radius) {
    for (const wall of WALLS) {
        if (circleHitsRect(x, y, radius, wall)) return true;
    }
    return false;
}

/* ------------------------------------------------------------------
 * Room lifecycle
 * ---------------------------------------------------------------- */

function startRoom(io, roomId, p1Info, p2Info) {
    if (!io || !roomId || rooms.has(roomId)) return false;

    const p1 = resolvePlayer(io, p1Info, SPAWNS[0], "blue");
    const p2 = resolvePlayer(io, p2Info, SPAWNS[1], "red");
    if (!p1 || !p2) return false;

    p1.angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    p2.angle = Math.atan2(p1.y - p2.y, p1.x - p2.x);

    p1.socket.join(roomId);
    p2.socket.join(roomId);

    const now = performance.now();
    const room = {
        id: roomId,
        phase: "countdown",
        startsAt: now + CONFIG.countdownMs,
        startedAt: 0,
        timeLeft: CONFIG.matchSeconds,
        tick: 0,
        lastTick: now,
        players: [p1, p2],
        bullets: [],
        powerups: [],
        nextBulletId: 1,
        nextPowerupId: 1,
        nextPowerupAt: now + 2500,
        events: [],
        ended: false,
        loop: null
    };

    rooms.set(roomId, room);
    socketRooms.set(p1.socketId, roomId);
    socketRooms.set(p2.socketId, roomId);

    emitMatchStart(room, p1);
    emitMatchStart(room, p2);

    room.loop = setInterval(() => tick(io, room), CONFIG.tickMs);
    return true;
}

function resolvePlayer(io, info, spawn, fallbackColor) {
    if (!info || !info.username) return null;

    const socket = findSocket(io, info.socketId, info.username);
    if (!socket) return null;

    const users = statsAndRank.readUsers();
    const account = users[info.username] || {};
    const now = performance.now();
    const color = info.color || account.avatar || fallbackColor;
    const perks = TANK_PERKS[color] || TANK_PERKS.blue;

    return {
        username: info.username,
        name: info.name || account.name || info.username,
        color,
        perks,
        socketId: socket.id,
        socket,
        spawn: { x: spawn.x, y: spawn.y },
        x: spawn.x,
        y: spawn.y,
        angle: 0,
        input: { up: false, down: false, left: false, right: false, shoot: false },
        isMoving: false,
        kills: 0,
        deaths: 0,
        shotsFired: 0,
        hits: 0,
        ricochetKills: 0,
        powerupsCollected: 0,
        shieldUntil: 0,
        speedUntil: 0,
        tripleUntil: 0,
        cheatMode: false,
        deadUntil: 0,
        invulnUntil: 0,
        cooldownUntil: now + 600,
        connected: true
    };
}

function findSocket(io, socketId, username) {
    if (socketId) {
        const direct = io.sockets.sockets.get(socketId);
        if (direct) return direct;
    }

    for (const socket of io.sockets.sockets.values()) {
        const user =
            socket.request &&
            socket.request.session &&
            socket.request.session.user;
        if (user && user.username === username) return socket;
    }

    return null;
}

function emitMatchStart(room, player) {
    if (!player.socket) return;

    player.socket.emit("matchStart", {
        roomId: room.id,
        you: player.username,
        config: {
            arenaW: CONFIG.arenaW,
            arenaH: CONFIG.arenaH,
            tile: CONFIG.tile,
            killsToWin: CONFIG.killsToWin,
            matchSeconds: CONFIG.matchSeconds,
            tickMs: CONFIG.tickMs
        },
        walls: WALLS,
        pads: [],
        players: room.players.map(publicPlayer),
        startsInMs: CONFIG.countdownMs
    });
}

function publicPlayer(player) {
    return {
        username: player.username,
        name: player.name,
        color: player.color,
        x: player.x,
        y: player.y,
        angle: player.angle,
        kills: player.kills,
        deaths: player.deaths
    };
}

/* ------------------------------------------------------------------
 * 30 Hz simulation
 * ---------------------------------------------------------------- */

function tick(io, room) {
    if (room.ended) return;

    const now = performance.now();
    const dt = Math.min((now - room.lastTick) / 1000, 0.05);
    room.lastTick = now;
    room.tick += 1;
    room.events = [];

    if (room.phase === "countdown") {
        if (now >= room.startsAt) {
            room.phase = "playing";
            room.startedAt = now;
            room.events.push({ type: "fight" });
            spawnPowerUp(room, now);
            spawnPowerUp(room, now);
        }
        emitState(io, room, now);
        return;
    }

    if (room.phase !== "playing") return;

    room.timeLeft = Math.max(0, CONFIG.matchSeconds - (now - room.startedAt) / 1000);

    updatePlayers(room, now, dt);
    updateBullets(room, now, dt);
    updatePowerups(room, now);
    checkRespawns(room, now);
    separate(room, now);

    const [p1, p2] = room.players;
    let reason = null;
    let winner = null;

    if (p1.kills >= CONFIG.killsToWin) {
        reason = "kills";
        winner = p1.username;
    } else if (p2.kills >= CONFIG.killsToWin) {
        reason = "kills";
        winner = p2.username;
    } else if (room.timeLeft <= 0) {
        reason = "timeout";
        winner =
            p1.kills > p2.kills ? p1.username : p2.kills > p1.kills ? p2.username : null;
    }

    emitState(io, room, now);

    if (reason) endMatch(io, room, reason, winner, now);
}

function updatePlayers(room, now, dt) {
    room.players.forEach((player) => {
        if (player.deadUntil > now) {
            player.isMoving = false;
            return;
        }

        let dx = (player.input.right ? 1 : 0) - (player.input.left ? 1 : 0);
        let dy = (player.input.down ? 1 : 0) - (player.input.up ? 1 : 0);
        const length = Math.hypot(dx, dy);

        if (length > 0) {
            dx /= length;
            dy /= length;
        }

        player.isMoving = length > 0;
        const baseSpeed = (player.perks && player.perks.tankSpeed) || CONFIG.tankSpeed;
        const speed = player.speedUntil > now ? baseSpeed * 1.5 : baseSpeed;
        movePlayer(player, dx * speed * dt, dy * speed * dt);

        if (player.input.shoot && now >= player.cooldownUntil) {
            fire(room, player, now);
        }
    });
}

function movePlayer(player, dx, dy) {
    const radius = CONFIG.tankRadius;

    player.x += dx;
    if (circleHitsAny(player.x, player.y, radius)) player.x -= dx;

    player.y += dy;
    if (circleHitsAny(player.x, player.y, radius)) player.y -= dy;

    player.x = clamp(player.x, radius, CONFIG.arenaW - radius);
    player.y = clamp(player.y, radius, CONFIG.arenaH - radius);
}

function separate(room, now) {
    const [a, b] = room.players;
    if (!a || !b || a.deadUntil > now || b.deadUntil > now) return;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy) || 1;
    const overlap = CONFIG.tankRadius * 2 - distance;
    if (overlap <= 0) return;

    const ux = dx / distance;
    const uy = dy / distance;
    const ax = a.x - ux * (overlap / 2);
    const ay = a.y - uy * (overlap / 2);
    const bx = b.x + ux * (overlap / 2);
    const by = b.y + uy * (overlap / 2);

    if (!circleHitsAny(ax, ay, CONFIG.tankRadius)) {
        a.x = ax;
        a.y = ay;
    }
    if (!circleHitsAny(bx, by, CONFIG.tankRadius)) {
        b.x = bx;
        b.y = by;
    }
}

function checkRespawns(room, now) {
    room.players.forEach((player) => {
        if (!player.deadUntil || now < player.deadUntil) return;

        player.x = player.spawn.x;
        player.y = player.spawn.y;
        player.deadUntil = 0;
        player.invulnUntil = now + CONFIG.spawnProtectMs;
        player.isMoving = false;

        const other = room.players.find((p) => p !== player);
        if (other) {
            player.angle = Math.atan2(other.y - player.y, other.x - player.x);
        }

        room.events.push({
            type: "respawn",
            by: player.username,
            x: player.x,
            y: player.y
        });
    });
}

/* ------------------------------------------------------------------
 * Bullets
 * ---------------------------------------------------------------- */

function fire(room, player, now) {
    const cheat = player.cheatMode;
    const triple = player.tripleUntil > now;
    const baseBulletSpeed = (player.perks && player.perks.bulletSpeed) || CONFIG.bulletSpeed;
    const baseCooldown = (player.perks && player.perks.fireCooldownMs) || CONFIG.fireCooldownMs;
    const speed = cheat ? CONFIG.cheatBulletSpeed : baseBulletSpeed;
    const angles = triple
        ? [player.angle - CONFIG.tripleSpread, player.angle, player.angle + CONFIG.tripleSpread]
        : [player.angle];

    player.cooldownUntil =
        now + (cheat ? CONFIG.cheatCooldownMs : baseCooldown);

    angles.forEach((angle) => {
        const x = player.x + Math.cos(angle) * (CONFIG.tankRadius + 10);
        const y = player.y + Math.sin(angle) * (CONFIG.tankRadius + 10);

        room.bullets.push({
            id: `b${room.nextBulletId++}`,
            x,
            y,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            bounces: 0,
            owner: player.username,
            cheat,
            spawnedAt: now
        });

        player.shotsFired += 1;
        room.events.push({ type: "shoot", by: player.username, x, y, angle, cheat });
    });
}

function updateBullets(room, now, dt) {
    for (let i = room.bullets.length - 1; i >= 0; i--) {
        const bullet = room.bullets[i];
        const speed = Math.hypot(bullet.vx, bullet.vy);
        const steps = Math.max(1, Math.ceil((speed * dt) / 8));
        const stepDt = dt / steps;
        let dead = false;

        for (let step = 0; step < steps && !dead; step++) {
            let bounced = false;

            const nx = bullet.x + bullet.vx * stepDt;
            if (circleHitsAny(nx, bullet.y, CONFIG.bulletRadius)) {
                if (bullet.bounces >= CONFIG.maxBounces) {
                    dead = true;
                    break;
                }
                bullet.vx = -bullet.vx;
                bullet.bounces += 1;
                bounced = true;
            } else {
                bullet.x = nx;
            }

            const ny = bullet.y + bullet.vy * stepDt;
            if (circleHitsAny(bullet.x, ny, CONFIG.bulletRadius)) {
                if (bullet.bounces >= CONFIG.maxBounces) {
                    dead = true;
                    break;
                }
                bullet.vy = -bullet.vy;
                bullet.bounces += 1;
                bounced = true;
            } else {
                bullet.y = ny;
            }

            if (bounced) {
                room.events.push({ type: "bounce", x: bullet.x, y: bullet.y });
            }

            for (const player of room.players) {
                if (player.deadUntil > now) continue;
                if (player.username === bullet.owner) continue;

                const distance = Math.hypot(player.x - bullet.x, player.y - bullet.y);
                if (distance < CONFIG.tankRadius + CONFIG.bulletRadius) {
                    handleHit(room, bullet, player, now);
                    dead = true;
                    break;
                }
            }
        }

        if (dead || now - bullet.spawnedAt > CONFIG.bulletLifeMs) {
            room.bullets.splice(i, 1);
        }
    }
}

function handleHit(room, bullet, victim, now) {
    const shooter = room.players.find((p) => p.username === bullet.owner) || null;
    if (shooter) shooter.hits += 1;

    if (victim.cheatMode || victim.invulnUntil > now) {
        room.events.push({
            type: "hit",
            by: bullet.owner,
            target: victim.username,
            x: bullet.x,
            y: bullet.y,
            shield: true
        });
        return;
    }

    if (victim.shieldUntil > now) {
        victim.shieldUntil = 0;
        room.events.push({
            type: "hit",
            by: bullet.owner,
            target: victim.username,
            x: bullet.x,
            y: bullet.y,
            shield: true
        });
        return;
    }

    killPlayer(room, victim, shooter, bullet.bounces > 0, now);
}

function killPlayer(room, victim, shooter, ricochet, now) {
    victim.deaths += 1;
    victim.deadUntil = now + CONFIG.respawnMs;
    victim.shieldUntil = 0;
    victim.speedUntil = 0;
    victim.tripleUntil = 0;
    victim.isMoving = false;

    if (shooter && shooter.username !== victim.username) {
        shooter.kills += 1;
        if (ricochet) shooter.ricochetKills += 1;

        if (shooter.kills === CONFIG.killsToWin - 1) {
            room.events.push({ type: "matchPoint", by: shooter.username });
        }
    }

    room.events.push({
        type: "death",
        by: shooter ? shooter.username : null,
        target: victim.username,
        x: victim.x,
        y: victim.y,
        ricochet: !!ricochet
    });
}

/* ------------------------------------------------------------------
 * Power-ups
 * ---------------------------------------------------------------- */

function spawnPowerUp(room, now) {
    const position = randomPowerUpPosition(room, now);
    if (!position) return;

    const types = ["shield", "speed", "triple"];
    const type = types[Math.floor(Math.random() * types.length)];

    room.powerups.push({
        id: `p${room.nextPowerupId++}`,
        x: position.x,
        y: position.y,
        type
    });
}

function randomPowerUpPosition(room, now) {
    const maxX = MAZE[0].length - 1;
    const maxY = MAZE.length - 1;

    for (let attempt = 0; attempt < 80; attempt++) {
        const tx = 1 + Math.floor(Math.random() * (maxX - 1));
        const ty = 1 + Math.floor(Math.random() * (maxY - 1));
        if (MAZE[ty][tx] !== ".") continue;

        const x = tx * CONFIG.tile + CONFIG.tile / 2;
        const y = ty * CONFIG.tile + CONFIG.tile / 2;

        if (circleHitsAny(x, y, 20)) continue;

        if (room.powerups.some((item) => Math.hypot(item.x - x, item.y - y) < 80)) {
            continue;
        }

        if (
            room.players.some(
                (player) =>
                    player.deadUntil <= now &&
                    Math.hypot(player.x - x, player.y - y) < 70
            )
        ) {
            continue;
        }

        return { x, y };
    }

    return null;
}

function updatePowerups(room, now) {
    if (now >= room.nextPowerupAt) {
        room.nextPowerupAt = now + CONFIG.powerUpIntervalMs;
        if (room.powerups.length < CONFIG.maxPowerUps) spawnPowerUp(room, now);
    }

    for (let i = room.powerups.length - 1; i >= 0; i--) {
        const item = room.powerups[i];
        const picker = room.players.find(
            (player) =>
                player.deadUntil <= now &&
                Math.hypot(player.x - item.x, player.y - item.y) <
                    CONFIG.tankRadius + 14
        );

        if (!picker) continue;

        applyPowerUp(picker, item.type, now);
        picker.powerupsCollected += 1;
        room.events.push({
            type: "powerup",
            by: picker.username,
            kind: item.type,
            x: item.x,
            y: item.y
        });
        room.powerups.splice(i, 1);
    }
}

function applyPowerUp(player, type, now) {
    if (type === "shield") player.shieldUntil = now + CONFIG.shieldMs;
    if (type === "speed") player.speedUntil = now + CONFIG.speedMs;
    if (type === "triple") player.tripleUntil = now + CONFIG.tripleMs;
}

/* ------------------------------------------------------------------
 * Snapshots and match end
 * ---------------------------------------------------------------- */

function emitState(io, room, now) {
    io.to(room.id).emit("gameState", {
        roomId: room.id,
        tick: room.tick,
        serverNow: Date.now(),
        phase: room.phase,
        timeLeft: room.timeLeft,
        startsIn:
            room.phase === "countdown"
                ? Math.max(0, (room.startsAt - now) / 1000)
                : 0,
        players: room.players.map((player) => ({
            username: player.username,
            name: player.name,
            color: player.color,
            x: player.x,
            y: player.y,
            angle: player.angle,
            isMoving: player.isMoving,
            hasShield: player.shieldUntil > now,
            speedBoost: player.speedUntil > now,
            tripleShot: player.tripleUntil > now,
            cheatMode: player.cheatMode,
            isDead: player.deadUntil > now,
            respawnIn:
                player.deadUntil > now
                    ? Math.max(0, (player.deadUntil - now) / 1000)
                    : 0,
            invulnerable: player.invulnUntil > now,
            kills: player.kills,
            deaths: player.deaths,
            shieldRemaining: Math.max(0, (player.shieldUntil - now) / 1000),
            speedRemaining: Math.max(0, (player.speedUntil - now) / 1000),
            tripleRemaining: Math.max(0, (player.tripleUntil - now) / 1000)
        })),
        bullets: room.bullets.map((bullet) => ({
            id: bullet.id,
            x: bullet.x,
            y: bullet.y,
            vx: bullet.vx,
            vy: bullet.vy,
            bounces: bullet.bounces,
            owner: bullet.owner,
            cheat: bullet.cheat
        })),
        powerups: room.powerups.map((item) => ({
            id: item.id,
            x: item.x,
            y: item.y,
            type: item.type
        })),
        events: room.events
    });
}

function endMatch(io, room, reason, winner, now) {
    if (!room || room.ended) return;

    room.ended = true;
    room.phase = "ended";
    clearInterval(room.loop);
    room.loop = null;

    const durationSeconds = Math.max(
        0,
        Math.round((now - (room.startedAt || now)) / 1000)
    );

    const players = room.players.map((player) => ({
        username: player.username,
        name: player.name,
        color: player.color,
        socketId: player.socketId,
        kills: player.kills,
        deaths: player.deaths,
        shotsFired: player.shotsFired,
        hits: player.hits,
        ricochetKills: player.ricochetKills,
        powerupsCollected: player.powerupsCollected
    }));

    let payload;
    try {
        payload = statsAndRank.recordMatch({
            roomId: room.id,
            reason,
            durationSeconds,
            winner,
            players
        });
    } catch (err) {
        console.error("[gameEngine] Failed to record match:", err);
        payload = {
            roomId: room.id,
            reason,
            durationSeconds,
            isDraw: winner === null,
            winner,
            winnerName: winner,
            players: players.map((player) => ({
                ...player,
                accuracy: player.shotsFired
                    ? Number(((player.hits / player.shotsFired) * 100).toFixed(1))
                    : 0,
                outcome:
                    winner === null
                        ? "DRAW"
                        : player.username === winner
                          ? "WIN"
                          : "LOSE"
            })),
            leaderboard: []
        };
    }

    payload.leaderboard = visibleLeaderboard(payload.leaderboard);

    io.to(room.id).emit("gameOver", payload);

    rooms.delete(room.id);
    room.players.forEach((player) => socketRooms.delete(player.socketId));
}

function visibleLeaderboard(list) {
    return (list || []).filter(
        (row) =>
            row &&
            typeof row.username === "string" &&
            !row.username.startsWith("_") &&
            row.username !== "users"
    );
}

/* ------------------------------------------------------------------
 * Socket handlers
 * ---------------------------------------------------------------- */

function registerSocketHandlers(io, socket) {
    socket.on("input", (data) => {
        const room = roomForSocket(socket.id);
        if (!room || room.phase === "ended") return;

        const player = room.players.find((p) => p.socketId === socket.id);
        if (!player) return;

        player.input = {
            up: !!(data && data.up),
            down: !!(data && data.down),
            left: !!(data && data.left),
            right: !!(data && data.right),
            shoot: !!(data && data.shoot)
        };

        if (data && Number.isFinite(data.aim)) player.angle = data.aim;
    });

    socket.on("toggleCheat", () => {
        const room = roomForSocket(socket.id);
        if (!room || room.phase === "ended") return;

        const player = room.players.find((p) => p.socketId === socket.id);
        if (!player) return;

        player.cheatMode = !player.cheatMode;
        room.events.push({
            type: "cheat",
            by: player.username,
            on: player.cheatMode
        });
    });

    socket.on("disconnect", () => {
        const roomId = socketRooms.get(socket.id);
        if (!roomId) return;

        socketRooms.delete(socket.id);
        const room = rooms.get(roomId);
        if (!room || room.ended) return;

        const player = room.players.find((p) => p.socketId === socket.id);
        if (!player) return;

        player.connected = false;
        const other = room.players.find((p) => p !== player);
        endMatch(io, room, "disconnect", other ? other.username : null, performance.now());
    });
}

function roomForSocket(socketId) {
    const roomId = socketRooms.get(socketId);
    return roomId ? rooms.get(roomId) : null;
}

module.exports = {
    startRoom,
    registerSocketHandlers,
    CONFIG
};
