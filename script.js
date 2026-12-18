const API = "/api";
const CARS = window.CARS;

let authMode = "login";
let selectedCar = 1;
let currentUser = null;
let currentRoom = null;
let roomTimer = null;
let lastLaunchedRace = 0;
let inRace = false;
let progress = {wins:0, losses:0, coins:0};

const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
const carById = id => CARS.find(c => c.id === Number(id)) || CARS[0];

async function api(action, payload = {}) {
  let response;
  try {
    response = await fetch(API, {
      method: "POST", credentials: "same-origin",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({action, ...payload})
    });
  } catch (error) { throw new Error("Could not contact the server. Check your internet connection."); }
  const data = await response.json().catch(() => ({ok:false, message:"Server returned an invalid response."}));
  if (!response.ok || !data.ok) { const e = new Error(data.message || "Request failed."); e.status = response.status; throw e; }
  return data;
}
window.gameApi = api;   // race.js uses the same session

function showMessage(id, message, isError = false) {
  const el = $(id); if (!el) return;
  el.textContent = message || "";
  el.classList.toggle("error", isError);
}

/* ------------------------------------------------------------ auth */
function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll("[data-auth-tab]").forEach(b => b.classList.toggle("active", b.dataset.authTab === mode));
  $("emailLabel").classList.toggle("hidden", mode !== "register");
  $("emailInput").required = mode === "register";
  $("authSubmit").textContent = mode === "register" ? "CREATE ACCOUNT" : "LOGIN";
  $("passwordInput").autocomplete = mode === "register" ? "new-password" : "current-password";
  showMessage("authMessage", "");
}

/* ---------------------------------------------------------- garage */
function carTilesHTML() {
  return CARS.map(c => `
    <button type="button" class="car-tile ${c.id === selectedCar ? "selected" : ""}" data-car="${c.id}" style="--car-color:${c.hex}">
      <div class="car-bar"></div><span class="emoji">${c.emoji}</span>
      <strong>${esc(c.name)}</strong><small>SPEED ${Math.round(c.top*100)} · GRIP ${Math.round(c.grip*100)}</small>
    </button>`).join("");
}
function renderCars() {
  $("carGrid").innerHTML = carTilesHTML();
  $("roomCarGrid").innerHTML = carTilesHTML();
  const c = carById(selectedCar);
  $("selectedName").textContent = c.name;
  $("selectedStats").textContent = `TOP SPEED ${Math.round(c.top*100)} • GRIP ${Math.round(c.grip*100)}`;
}
function updateProgressUI() {
  $("record").textContent = `${progress.wins || 0} W / ${progress.losses || 0} L`;
  $("coins").textContent = progress.coins || 0;
}
async function loadProgress() {
  try {
    const data = await api("load_progress");
    progress = data.progress || progress;
    if (progress.selectedCar) { selectedCar = carById(progress.selectedCar).id; renderCars(); }
    updateProgressUI();
  } catch (error) { showMessage("globalMessage", error.message, true); }
}
async function saveProgress() {
  try { await api("save_progress", {progress:{...progress, selectedCar}}); }
  catch (error) { showMessage("globalMessage", "Progress could not be saved: " + error.message, true); }
}
async function pickCar(id) {
  selectedCar = id; renderCars();
  if (currentRoom && currentRoom.status === "open") { try { await api("set_car", {code:currentRoom.code, car:id}); pollRoom(); } catch (e) {} }
  await saveProgress();
}

/* --------------------------------------------------- app / auth views */
function showApp(user) {
  currentUser = user;
  $("authView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  $("accountLabel").textContent = "@" + user.username;
  $("logoutBtn").classList.remove("hidden");
  renderCars();
  const linked = new URLSearchParams(window.location.search).get("room");
  if (linked) { $("roomCodeInput").value = linked.toUpperCase(); showMessage("roomMessage", "Room link detected. Press JOIN to enter."); }
  loadAllSocial(); loadProgress();
}
function showAuth() {
  currentUser = null; leaveRoomUI();
  $("authView").classList.remove("hidden");
  $("appView").classList.add("hidden");
  $("accountLabel").textContent = "Not signed in";
  $("logoutBtn").classList.add("hidden");
}

/* ------------------------------------------------------------ rooms */
function showRoom(room) {
  $("appView").querySelector(".hero").classList.add("hidden");
  $("appView").querySelector(".layout").classList.add("hidden");
  $("globalMessage").classList.add("hidden");
  $("roomView").classList.remove("hidden");
  applyRoom(room);
  if (roomTimer) clearInterval(roomTimer);
  roomTimer = setInterval(pollRoom, 1000);
}
function leaveRoomUI() {
  if (roomTimer) clearInterval(roomTimer); roomTimer = null;
  currentRoom = null; lastLaunchedRace = 0;
  if (!currentUser) return;
  $("roomView").classList.add("hidden");
  $("appView").querySelector(".hero").classList.remove("hidden");
  $("appView").querySelector(".layout").classList.remove("hidden");
  $("globalMessage").classList.remove("hidden");
}
function applyRoom(room) {
  currentRoom = room;
  const isHost = room.host === currentUser.uid;
  const players = room.players || [];
  $("roomViewCode").textContent = room.code;
  $("roomCount").textContent = `${players.length}/${room.maxPlayers}`;
  let html = "";
  for (let i = 0; i < room.maxPlayers; i++) {
    const p = players[i];
    if (!p) { html += `<div class="room-player empty"><div class="car-swatch" style="--car-color:#475569">?</div><strong>OPEN SLOT</strong><span>Waiting for a racer</span></div>`; continue; }
    const c = carById(p.car);
    html += `<div class="room-player ${p.uid === currentUser.uid ? "me" : ""}">
      <div class="car-swatch" style="--car-color:${c.hex}">${c.emoji}</div>
      <strong>${esc(p.username)}</strong><span>${esc(c.name)}</span>
      ${p.uid === room.host ? '<span class="host-tag">HOST</span>' : ""}<b>✓ READY</b></div>`;
  }
  $("roomPlayers").innerHTML = html;
  const btn = $("startRaceBtn");
  const open = room.status === "open";
  btn.classList.toggle("hidden", !isHost);
  btn.disabled = !open;
  btn.textContent = open ? "START RACE" : "RACE IN PROGRESS";
  $("roomNote").textContent = !open ? "A race is running. When it ends the host can start another one."
    : isHost ? `${room.laps} lap race. Press START RACE when everyone has joined (you can also race alone to practise).`
    : "Waiting for the host to start the race.";
  $("roomBackBtn").textContent = isHost ? "CLOSE ROOM" : "LEAVE ROOM";
}
async function pollRoom() {
  if (!currentRoom) return;
  try {
    const data = await api("room_state", {code:currentRoom.code});
    if (!currentRoom) return;
    applyRoom(data.room);
    const r = data.room;
    if (r.status === "racing" && r.raceId !== lastLaunchedRace && !inRace) {
      lastLaunchedRace = r.raceId;
      launchRace(r, data.now - Date.now());
    }
  } catch (error) {
    if (error.status === 404 || error.status === 401) {
      showMessage("globalMessage", "You are no longer in that room.", true);
      leaveRoomUI();
    }
  }
}
function launchRace(room, offset) {
  if (!window.__raceReady) {
    showMessage("roomViewMessage", "The 3D engine has not loaded yet. Check your internet connection (Three.js comes from a CDN) and refresh the page.", true);
    lastLaunchedRace = 0; return;
  }
  inRace = true;
  window.dispatchEvent(new CustomEvent("race:start", {detail:{
    room, offset, startAt:room.startAt, me:{uid:currentUser.uid, username:currentUser.username}
  }}));
}
async function createRoom() {
  const button = $("createRoomBtn"); button.disabled = true;
  try {
    const data = await api("create_room", {car:selectedCar, maxPlayers:Number($("maxPlayersSelect").value), laps:Number($("lapsSelect").value)});
    showRoom(data.room);
    showMessage("roomMessage", "");
    loadFriendRooms();
  } catch (error) { showMessage("roomMessage", error.message, true); }
  finally { button.disabled = false; }
}
async function leaveOrClose() {
  if (!currentRoom) return;
  const room = currentRoom;
  try {
    if (room.host === currentUser.uid) await api("close_room", {code:room.code});
    else await api("leave_room", {code:room.code});
  } catch (e) {}
  leaveRoomUI(); loadFriendRooms();
}
async function startRace() {
  if (!currentRoom) return;
  $("startRaceBtn").disabled = true;
  try { await api("start_race", {code:currentRoom.code}); showMessage("roomViewMessage", ""); await pollRoom(); }
  catch (error) { showMessage("roomViewMessage", error.message, true); $("startRaceBtn").disabled = false; }
}

/* race events coming back from race.js */
window.addEventListener("race:finished", e => {
  const {place, total} = e.detail || {};
  if (!place) return;
  if (total > 1) {
    if (place === 1) progress.wins = (progress.wins || 0) + 1; else progress.losses = (progress.losses || 0) + 1;
    progress.coins = (progress.coins || 0) + Math.max(1, total - place + 1) * 50;
  } else progress.coins = (progress.coins || 0) + 20;
  updateProgressUI(); saveProgress();
});
window.addEventListener("race:exit", async () => {
  inRace = false;
  if (currentRoom && currentRoom.host === currentUser.uid) { try { await api("end_race", {code:currentRoom.code}); } catch (e) {} }
  pollRoom();
});

/* ----------------------------------------------------------- social */
async function loadAllSocial() { await Promise.all([loadRequests(), loadFriends(), loadInvites(), loadFriendRooms()]); }

async function loadFriendRooms() {
  try {
    const data = await api("get_friend_rooms");
    const rooms = data.rooms || [];
    $("friendRoomsList").innerHTML = rooms.length ? rooms.map(room => {
      const canJoin = room.isMember || (room.status === "open" && room.playerCount < room.maxPlayers);
      const state = room.isMember ? "YOU ARE IN THIS ROOM" : (room.status === "open" ? (room.playerCount < room.maxPlayers ? "OPEN" : "FULL") : "RACING");
      return `<div class="list-item">
        <div><span class="name">${esc(room.hostUsername)}'s room</span>
        <div class="muted tiny">${room.players.map(esc).join(" + ")} · ${room.playerCount}/${room.maxPlayers} · ${state}</div>
        <div class="muted tiny">Code: ${esc(room.code)}</div></div>
        <span class="list-actions">${canJoin ? `<button class="btn primary" data-join-friend-room="${esc(room.code)}">${room.isMember ? "OPEN ROOM" : "JOIN"}</button>` : `<button class="btn secondary" disabled>${state}</button>`}</span>
      </div>`;
    }).join("") : '<p class="muted tiny">Your friends are not in any open rooms right now.</p>';
  } catch (error) { $("friendRoomsList").textContent = error.message; }
}
async function loadRequests() {
  try {
    const data = await api("get_requests"); const items = data.requests || [];
    $("requestsList").innerHTML = items.length ? items.map(item => `
      <div class="list-item"><span class="name">${esc(item.username)}</span>
      <span class="list-actions">
        <button class="btn primary" data-accept-request="${esc(item.uid)}">ACCEPT</button>
        <button class="btn secondary" data-reject-request="${esc(item.uid)}">DECLINE</button>
      </span></div>`).join("") : '<p class="muted tiny">No pending requests.</p>';
  } catch (error) { $("requestsList").textContent = error.message; }
}
async function loadFriends() {
  try {
    const data = await api("get_friends"); const items = data.friends || [];
    $("friendsList").innerHTML = items.length ? items.map(f => `
      <div class="list-item"><span class="name">${esc(f.username)}</span>
      <span class="list-actions"><button class="btn secondary" data-invite-friend="${esc(f.uid)}">INVITE</button></span></div>`).join("") : '<p class="muted tiny">No friends yet. Search for a username above.</p>';
  } catch (error) { $("friendsList").textContent = error.message; }
}
async function loadInvites() {
  try {
    const data = await api("get_invites"); const items = data.invites || [];
    $("invitesList").innerHTML = items.length ? items.map(i => `
      <div class="list-item"><div><span class="name">${esc(i.fromUsername)}</span><div class="muted tiny">Room: ${esc(i.code)}</div></div>
      <span class="list-actions">
        <button class="btn primary" data-accept-invite="${esc(i.id)}">ACCEPT</button>
        <button class="btn secondary" data-reject-invite="${esc(i.id)}">DECLINE</button>
      </span></div>`).join("") : '<p class="muted tiny">No invitations. Press REFRESH to check again.</p>';
  } catch (error) { $("invitesList").textContent = error.message; }
}

/* --------------------------------------------------------- listeners */
$("roomBackBtn").addEventListener("click", leaveOrClose);
$("startRaceBtn").addEventListener("click", startRace);
$("createRoomBtn").addEventListener("click", createRoom);
$("refreshSocialBtn").addEventListener("click", loadAllSocial);
$("copyRoomBtn").addEventListener("click", async () => {
  if (!currentRoom) return;
  const link = new URL(window.location.href); link.search = ""; link.searchParams.set("room", currentRoom.code);
  try { await navigator.clipboard.writeText(link.toString()); showMessage("roomViewMessage", "Room link copied! Send it to your friends."); }
  catch (e) { showMessage("roomViewMessage", "Room code: " + currentRoom.code + " | Link: " + link.toString()); }
});
document.querySelectorAll("[data-auth-tab]").forEach(b => b.addEventListener("click", () => setAuthMode(b.dataset.authTab)));
$("carGrid").addEventListener("click", e => { const b = e.target.closest("[data-car]"); if (b) pickCar(Number(b.dataset.car)); });
$("roomCarGrid").addEventListener("click", e => { const b = e.target.closest("[data-car]"); if (b) pickCar(Number(b.dataset.car)); });

$("authForm").addEventListener("submit", async event => {
  event.preventDefault();
  showMessage("authMessage", "Please wait...");
  const username = $("usernameInput").value.trim(), password = $("passwordInput").value;
  try {
    const payload = {username, password};
    if (authMode === "register") payload.email = $("emailInput").value.trim();
    const data = await api(authMode === "register" ? "register" : "login", payload);
    $("authForm").reset(); showMessage("authMessage", ""); showApp(data.user);
  } catch (error) { showMessage("authMessage", error.message, true); }
});
$("logoutBtn").addEventListener("click", async () => {
  if (currentRoom) { try { await api(currentRoom.host === currentUser.uid ? "close_room" : "leave_room", {code:currentRoom.code}); } catch (e) {} }
  try { await api("logout"); } catch (e) {}
  showAuth();
});
$("joinRoomForm").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const data = await api("join_room", {code:$("roomCodeInput").value.trim().toUpperCase(), car:selectedCar});
    showRoom(data.room); showMessage("roomMessage", "");
  } catch (error) { showMessage("roomMessage", error.message, true); }
});
$("friendSearchForm").addEventListener("submit", async event => {
  event.preventDefault();
  const username = $("friendSearchInput").value.trim(); if (!username) return;
  try {
    const data = await api("search_users", {username}); const users = data.users || [];
    $("searchResults").innerHTML = users.length ? users.map(u => `
      <div class="list-item"><span class="name">${esc(u.username)}</span>
      <span class="list-actions"><button class="btn secondary" data-add-friend="${esc(u.username)}">ADD FRIEND</button></span></div>`).join("") : '<p class="muted tiny">No matching users found.</p>';
  } catch (error) { $("searchResults").textContent = error.message; }
});

document.addEventListener("click", async event => {
  const target = event.target.closest("button"); if (!target) return;
  try {
    if (target.dataset.addFriend) {
      await api("friend_request", {username:target.dataset.addFriend}); target.disabled = true; target.textContent = "SENT";
    } else if (target.dataset.acceptRequest) { await api("accept_request", {uid:target.dataset.acceptRequest}); await loadAllSocial(); }
    else if (target.dataset.rejectRequest) { await api("reject_request", {uid:target.dataset.rejectRequest}); await loadRequests(); }
    else if (target.dataset.inviteFriend) {
      if (!currentRoom) { showMessage("globalMessage", "Create a room first, then invite your friend.", true); return; }
      await api("invite_friend", {uid:target.dataset.inviteFriend, code:currentRoom.code});
      showMessage("roomViewMessage", "Invitation sent. Your friend can press REFRESH to see it.");
    } else if (target.dataset.joinFriendRoom) {
      const data = await api("join_room", {code:target.dataset.joinFriendRoom, car:selectedCar});
      showRoom(data.room); loadFriendRooms();
    } else if (target.dataset.acceptInvite) {
      const data = await api("respond_invite", {inviteId:target.dataset.acceptInvite, accept:true, car:selectedCar});
      showRoom(data.room); loadInvites();
    } else if (target.dataset.rejectInvite) { await api("respond_invite", {inviteId:target.dataset.rejectInvite, accept:false}); await loadInvites(); }
  } catch (error) { showMessage("globalMessage", error.message, true); }
});

// leaving the tab while still waiting in a lobby frees the slot
window.addEventListener("pagehide", () => {
  if (currentRoom && currentRoom.status === "open" && !inRace && navigator.sendBeacon) {
    navigator.sendBeacon(API, new Blob([JSON.stringify({action:"leave_room", code:currentRoom.code})], {type:"application/json"}));
  }
});

(async function init() {
  setAuthMode("login");
  try { const data = await api("me"); if (data.user) showApp(data.user); else showAuth(); }
  catch (error) { showAuth(); }
})();
