// Game start page: profile, pre-match tank perks, quick search + cancel,
// Public/Private custom rooms, and global leaderboard.
export const HomePage = (function () {
  let socket = null;
  let currentUser = null;
  let lobbyState = "idle"; // "idle" | "searching" | "hosting" | "paired" | "error"
  let leaderboard = [];
  let lastRooms = [];
  let pairedTimer = 0;

  const byId = (id) => document.getElementById(id);

  function init(sharedSocket) {
    socket = sharedSocket || null;
    renderProfile();
    resetLobby();
    bindLobby();
    bindSocket();
    loadLeaderboard();
  }

  function setUser(user) {
    currentUser = user || null;
    renderProfile();
    renderLeaderboard();
    renderRoomsList(lastRooms);
    resetLobby();
    if (currentUser) loadLeaderboard();
  }

  /* ------------------------------------------------------------------
   * Profile / auth panel
   * ---------------------------------------------------------------- */

  function renderProfile() {
    const profile = byId("hs-profile");
    const guest = byId("hs-auth-guest");
    if (!profile || !guest) return;

    if (!currentUser) {
      profile.hidden = true;
      guest.hidden = false;
      return;
    }

    profile.hidden = false;
    guest.hidden = true;

    const name = currentUser.name || currentUser.username || "Player";
    const username = currentUser.username || "player";
    const colorEl = byId("lobby-tank-color");
    const chosen = (colorEl && colorEl.value) || currentUser.avatar || "blue";
    const color = ["blue", "red", "green", "yellow"].includes(chosen) ? chosen : "blue";

    const avatar = byId("hs-profile-avatar");
    if (avatar) {
      avatar.textContent = (name[0] || "P").toUpperCase();
      avatar.className = `hs-profile-avatar tank-${color}`;
    }

    const nameEl = byId("hs-profile-name");
    const usernameEl = byId("hs-profile-username");
    if (nameEl) nameEl.textContent = name;
    if (usernameEl) usernameEl.textContent = `@${username}`;
  }

  /* ------------------------------------------------------------------
   * Matchmaking: Quick Search + Public/Private Custom Rooms
   * ---------------------------------------------------------------- */

  function bindLobby() {
    const joinBtn = byId("join-lobby-button");
    if (joinBtn) joinBtn.addEventListener("click", joinLobby);

    const cancelBtn = byId("cancel-lobby-button");
    if (cancelBtn) cancelBtn.addEventListener("click", cancelLobby);

    const createBtn = byId("create-room-button");
    if (createBtn) createBtn.addEventListener("click", createRoom);

    const closeBtn = byId("close-room-button");
    if (closeBtn) closeBtn.addEventListener("click", closeRoom);

    const colorSelect = byId("lobby-tank-color");
    if (colorSelect) {
      colorSelect.addEventListener("change", () => {
        if (currentUser) renderProfile();
      });
    }

    const roomsList = byId("lobby-rooms-list");
    if (roomsList) {
      roomsList.addEventListener("click", (e) => {
        const btn = e.target.closest(".join-room-btn");
        if (!btn) return;
        joinCustomRoom(btn.dataset.roomId, btn.dataset.private === "true");
      });
    }
  }

  function joinLobby() {
    if (!socket || !socket.connected) {
      setLobbyState("error", "Not connected to the server — try again.");
      return;
    }
    if (!currentUser) {
      setLobbyState("error", "Sign in before searching for a match.");
      return;
    }
    if (lobbyState === "searching" || lobbyState === "hosting" || lobbyState === "paired") return;

    const color = (byId("lobby-tank-color") && byId("lobby-tank-color").value) || "blue";
    setLobbyState("searching", `Searching as ${color.toUpperCase()} tank…`);
    socket.emit("joinLobby", { username: currentUser.username, color });
  }

  function cancelLobby() {
    if (socket && socket.connected) {
      socket.emit("leaveLobby");
    }
    resetLobby();
  }

  function createRoom() {
    if (!socket || !socket.connected) {
      setLobbyState("error", "Not connected to the server — try again.");
      return;
    }
    if (!currentUser) {
      setLobbyState("error", "Sign in before creating a room.");
      return;
    }
    if (lobbyState === "searching" || lobbyState === "hosting" || lobbyState === "paired") return;

    const color = (byId("lobby-tank-color") && byId("lobby-tank-color").value) || "blue";
    const roomName = (byId("room-name-input") && byId("room-name-input").value.trim()) || "";
    const password = (byId("room-password-input") && byId("room-password-input").value.trim()) || "";

    socket.emit("createRoom", { roomName, password, color });
  }

  function closeRoom() {
    if (socket && socket.connected) {
      socket.emit("closeRoom");
    }
    resetLobby();
  }

  function joinCustomRoom(roomId, isPrivate) {
    if (!socket || !socket.connected) {
      setLobbyState("error", "Not connected to the server — try again.");
      return;
    }
    if (!currentUser) {
      setLobbyState("error", "Sign in first to join a room.");
      return;
    }
    let password = "";
    if (isPrivate) {
      const entered = window.prompt("This room is private. Enter room password:");
      if (entered === null) return;
      password = entered;
    }
    const color = (byId("lobby-tank-color") && byId("lobby-tank-color").value) || "blue";
    socket.emit("joinRoom", { roomId, password, color });
  }

  function bindSocket() {
    if (!socket) return;

    socket.on("lobbyUpdate", (data) => {
      renderWaitingList((data && data.waiting) || []);
      lastRooms = (data && data.rooms) || [];
      renderRoomsList(lastRooms);
    });

    socket.on("roomHosted", (info) => {
      const privacy = info && info.isPrivate ? "Private 🔒" : "Public 🌐";
      setLobbyState("hosting", `Hosting "${info.name}" (${privacy}) — waiting for rival…`);
    });

    socket.on("lobbyReady", (data) => {
      const players = (data && data.players) || [];
      const text = players.length >= 2
        ? `Opponent found: ${players.join(" vs ")}`
        : "Opponent found!";

      setLobbyState("paired", text);

      clearTimeout(pairedTimer);
      pairedTimer = setTimeout(() => {
        const msg = byId("lobby-message");
        if (lobbyState === "paired" && msg) {
          msg.textContent = `${text} — waiting for the arena…`;
        }
      }, 1200);
    });

    socket.on("lobbyError", (message) => {
      setLobbyState("error", message || "Could not join the lobby.");
    });

    socket.on("matchStart", () => {
      clearTimeout(pairedTimer);
      setLobbyState("idle", "Match starting…");
      setTimeout(resetLobby, 900);
    });

    socket.on("gameOver", () => {
      clearTimeout(pairedTimer);
      resetLobby();
      setTimeout(loadLeaderboard, 500);
    });

    socket.on("disconnect", () => {
      setLobbyState("error", "Connection lost — reconnecting…");
    });

    socket.on("connect", () => {
      socket.emit("getLobby");
      if (lobbyState === "error") resetLobby();
    });

    socket.emit("getLobby");
  }

  function renderWaitingList(list) {
    const el = byId("lobby-waiting-list");
    if (!el) return;
    if (!list.length) {
      el.innerHTML = "Waiting queue: <strong>0 players</strong> waiting.";
      return;
    }
    const items = list
      .map((p) => `<strong>${escapeHtml(p.name || p.username)}</strong> (${escapeHtml(p.color || "blue")})`)
      .join(", ");
    el.innerHTML = `Waiting queue (${list.length}): ${items}`;
  }

  function renderRoomsList(rooms) {
    const el = byId("lobby-rooms-list");
    if (!el) return;
    if (!rooms.length) {
      el.innerHTML = "Open rooms: <strong>0</strong>";
      return;
    }
    el.innerHTML = rooms.map((r) => {
      const lock = r.isPrivate ? "🔒 Private" : "🌐 Public";
      const isMine = currentUser && r.hostUsername === currentUser.username;
      const btnHtml = isMine
        ? `<em>(Your room)</em>`
        : `<button type="button" class="hs-btn hs-btn-primary join-room-btn" data-room-id="${escapeHtml(r.id)}" data-private="${r.isPrivate}" ${!currentUser ? "disabled" : ""} style="padding:2px 10px;font-size:0.78rem;">${currentUser ? "Join" : "Sign in"}</button>`;
      return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:6px;padding:6px 8px;border-radius:8px;background:rgba(15,23,42,0.55);border:1px solid rgba(148,163,184,0.18);">
          <span><strong>${escapeHtml(r.name)}</strong> · ${escapeHtml(r.hostName)} (${escapeHtml(r.hostColor)}) · ${lock}</span>
          ${btnHtml}
        </div>
      `;
    }).join("");
  }

  function setLobbyState(state, message) {
    lobbyState = state;

    const msg = byId("lobby-message");
    if (msg && message) msg.textContent = message;

    const ready = byId("lobby-ready");
    if (ready) {
      ready.hidden = state !== "paired";
      ready.textContent = state === "paired" ? "MATCH READY" : "";
    }

    const locked = state === "searching" || state === "hosting" || state === "paired";
    const labels = {
      searching: "Searching…",
      hosting: "Hosting Room…",
      paired: "Opponent Found"
    };

    const joinBtn = byId("join-lobby-button");
    if (joinBtn) {
      joinBtn.disabled = !currentUser || locked;
      joinBtn.textContent = !currentUser ? "Sign In to Play" : (labels[state] || "Find Match");
    }

    const cancelBtn = byId("cancel-lobby-button");
    if (cancelBtn) cancelBtn.hidden = state !== "searching";

    const createBtn = byId("create-room-button");
    if (createBtn) createBtn.disabled = !currentUser || locked;

    const closeBtn = byId("close-room-button");
    if (closeBtn) closeBtn.hidden = state !== "hosting";

    const colorSelect = byId("lobby-tank-color");
    if (colorSelect) colorSelect.disabled = locked;

    const roomNameInput = byId("room-name-input");
    if (roomNameInput) roomNameInput.disabled = !currentUser || locked;

    const roomPwInput = byId("room-password-input");
    if (roomPwInput) roomPwInput.disabled = !currentUser || locked;

    const suffix =
      {
        searching: " is-searching",
        hosting: " is-searching",
        paired: " is-ready",
        error: " is-error"
      }[state] || "";

    const dot = byId("hs-lobby-dot");
    if (dot) dot.className = "hs-lobby-dot" + suffix;

    const radar = byId("hs-radar");
    if (radar) radar.className = "hs-radar" + suffix;
  }

  function resetLobby() {
    clearTimeout(pairedTimer);
    if (!currentUser) {
      setLobbyState("idle", "Sign in to join the queue.");
      return;
    }
    setLobbyState("idle", "Ready to search or host a room.");
  }

  /* ------------------------------------------------------------------
   * Leaderboard
   * ---------------------------------------------------------------- */

  function loadLeaderboard() {
    fetch("/leaderboard")
      .then((res) => res.json())
      .then((json) => {
        const rows = Array.isArray(json.leaderboard) ? json.leaderboard : [];
        leaderboard = rows.filter(
          (row) =>
            row &&
            typeof row.username === "string" &&
            !row.username.startsWith("_") &&
            row.username !== "users"
        );
        renderLeaderboard();
      })
      .catch(() => {
        const el = byId("hs-leaderboard");
        if (el) el.innerHTML = '<p class="hs-muted">Leaderboard unavailable right now.</p>';
      });
  }

  function renderLeaderboard() {
    const el = byId("hs-leaderboard");
    if (!el) return;

    if (!leaderboard.length) {
      el.innerHTML = '<p class="hs-muted">No ranked commanders yet — be the first.</p>';
      return;
    }

    const maxWins = Math.max(1, ...leaderboard.map((row) => Number(row.wins) || 0));

    el.innerHTML = leaderboard
      .slice(0, 6)
      .map((row, index) => {
        const rank = Number(row.rank) || index + 1;
        const wins = Number(row.wins) || 0;
        const kills = Number(row.kills) || 0;
        const accuracy = Number(row.accuracy) || 0;
        const width = Math.max(6, Math.round((wins / maxWins) * 100));
        const me =
          currentUser && row.username === currentUser.username ? " is-me" : "";

        return `
          <div class="hs-lb-row${me}">
            <div class="hs-lb-bar" style="width:${width}%"></div>
            <div class="hs-lb-content">
              <div class="hs-lb-left">
                <span class="hs-lb-rank">#${rank}</span>
                <span class="hs-lb-name">${escapeHtml(row.name || row.username)}</span>
              </div>
              <div class="hs-lb-metrics">
                <span>${wins}W</span>
                <span>${kills}K</span>
                <span>${accuracy}%</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  return { init, setUser, refreshLeaderboard: loadLeaderboard };
})();

