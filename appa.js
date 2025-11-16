// server.js
// Complete TicTacToe server with rooms, matchmaking, leaderboard, AI, timers, chat, spectators.

const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

// Config
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.resolve(__dirname);
const LEADERBOARD_FILE = path.join(DATA_DIR, "leaderboard.json");
const ROOMS_FILE = path.join(DATA_DIR, "rooms.json");

const app = express();
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// In-memory state
let rooms = {};         // { roomName: Room }
let connections = {};   // username -> ws
let leaderboard = {};   // username -> wins
let matchQueue = [];    // [{ username, ws, preferredRoom? }] simple FIFO queue

// Load persistent data if exists
if (fs.existsSync(LEADERBOARD_FILE)) {
  try { leaderboard = JSON.parse(fs.readFileSync(LEADERBOARD_FILE)); } catch (e) { leaderboard = {}; }
}
if (fs.existsSync(ROOMS_FILE)) {
  try { const savedRooms = JSON.parse(fs.readFileSync(ROOMS_FILE)); 
    // only restore minimal metadata; do NOT restore live websockets
    for (const r of savedRooms) {
      rooms[r.name] = {
        name: r.name,
        board: "---------",
        players: [],
        spectators: [],
        turn: "X",
        timerSeconds: r.timerSeconds || 5,
        timerHandle: null,
        timeLeft: r.timerSeconds || 5,
        aiEnabled: r.aiEnabled || false,
        aiPlays: r.aiPlays || "O"
      };
    }
  } catch (e) { /* ignore corrupt file */ }
}

// Utility persistence functions
function saveLeaderboard() {
  fs.writeFileSync(LEADERBOARD_FILE, JSON.stringify(leaderboard, null, 2));
}
function saveRoomsMetadata() {
  // Save small metadata only
  const arr = Object.values(rooms).map(r => ({
    name: r.name,
    timerSeconds: r.timerSeconds,
    aiEnabled: r.aiEnabled,
    aiPlays: r.aiPlays
  }));
  fs.writeFileSync(ROOMS_FILE, JSON.stringify(arr, null, 2));
}

// --- Game utilities (board is string length 9, '-' empty) ---
const WIN_LINES = [
  [0,1,2],[3,4,5],[6,7,8],
  [0,3,6],[1,4,7],[2,5,8],
  [0,4,8],[2,4,6]
];

function checkWinner(board) {
  for (const [a,b,c] of WIN_LINES) {
    if (board[a] !== '-' && board[a] === board[b] && board[b] === board[c]) return board[a];
  }
  if (!board.includes('-')) return 'draw';
  return null;
}

function makeMove(board, index, mark) {
  if (board[index] !== '-') return null;
  return board.substring(0, index) + mark + board.substring(index+1);
}

// --- Minimax AI for perfect play ---
function bestMoveMinimax(board, aiMark) {
  // returns index (0..8)
  const human = aiMark === 'X' ? 'O' : 'X';

  function minimax(b, player) {
    const winner = checkWinner(b);
    if (winner === aiMark) return {score: 10};
    if (winner === human) return {score: -10};
    if (winner === 'draw') return {score: 0};

    const moves = [];
    for (let i = 0; i < 9; i++) {
      if (b[i] === '-') {
        const newBoard = b.substring(0,i) + player + b.substring(i+1);
        const result = minimax(newBoard, (player === 'X') ? 'O' : 'X');
        moves.push({index: i, score: result.score});
      }
    }

    // choose best move for current player
    if (player === aiMark) {
      let best = {score: -Infinity};
      for (const m of moves) if (m.score > best.score) best = m;
      return best;
    } else {
      let best = {score: Infinity};
      for (const m of moves) if (m.score < best.score) best = m;
      return best;
    }
  }

  const rootMoves = [];
  for (let i=0;i<9;i++){
    if (board[i] === '-') {
      const newB = board.substring(0,i) + aiMark + board.substring(i+1);
      const score = minimax(newB, (aiMark === 'X') ? 'O' : 'X').score;
      rootMoves.push({index:i, score});
    }
  }
  // pick highest score (if tie, first)
  rootMoves.sort((a,b) => b.score - a.score);
  return rootMoves.length ? rootMoves[0].index : null;
}

// --- Room management & helpers ---
function createRoom(name, opts={timerSeconds:5, aiEnabled:false, aiPlays:'O'}) {
  if (rooms[name]) return rooms[name];
  const r = {
    name,
    board: "---------",
    players: [],       // array of usernames (max 2 for players)
    spectators: [],    // array of usernames
    turn: "X",
    timerSeconds: opts.timerSeconds || 5,
    timerHandle: null,
    timeLeft: opts.timerSeconds || 5,
    aiEnabled: !!opts.aiEnabled,
    aiPlays: opts.aiPlays || "O",
  };
  rooms[name] = r;
  saveRoomsMetadata();
  return r;
}

function clearRoomTimer(room) {
  if (!room) return;
  if (room.timerHandle) {
    clearTimeout(room.timerHandle);
    room.timerHandle = null;
  }
}

function startTurnTimer(room) {
  clearRoomTimer(room);
  room.timeLeft = room.timerSeconds;
  // tick down with setInterval-like behavior using recursive setTimeout to keep track for potential broadcasting
  function tick() {
    room.timeLeft -= 1;
    broadcastToRoom(room.name, { type: "timer", timeLeft: room.timeLeft });
    if (room.timeLeft <= 0) {
      // timeout: apply auto-forfeit or auto-AI move
      handleTimeout(room);
    } else {
      room.timerHandle = setTimeout(tick, 1000);
    }
  }
  room.timerHandle = setTimeout(tick, 1000);
}

// When timer expires, if AI enabled and it's AI's turn, AI moves; else opponent wins (forfeit)
function handleTimeout(room) {
  clearRoomTimer(room);
  const current = room.turn;
  const opponent = current === 'X' ? 'O' : 'X';

  // who is playing as current mark?
  const players = room.players; // array of usernames
  // get username of player owning current mark (if any)
  let currentPlayerUsername = null;
  if (players.length >= 1) {
    // first player is X, second is O
    currentPlayerUsername = current === 'X' ? players[0] : players[1];
  }

  // if AI is enabled and AI plays current mark -> AI should move instead of forfeit
  if (room.aiEnabled && room.aiPlays === current) {
    // AI should pick move
    const idx = bestMoveMinimax(room.board, current);
    if (idx !== null) {
      room.board = makeMove(room.board, idx, current);
      room.turn = opponent;
      broadcastToRoom(room.name, { type: "move", index: idx, mark: current, board: room.board });
      // check winner
      const res = checkWinner(room.board);
      if (res) {
        finishRound(room, res, currentPlayerUsername);
        return;
      } else {
        // continue and start timer for next player
        startTurnTimer(room);
        return;
      }
    } else {
      // no move possible -> draw
      finishRound(room, 'draw', currentPlayerUsername);
      return;
    }
  }

  // otherwise, current player forfeits -> opponent gets win
  // find opponent username
  let opponentUsername = null;
  if (players.length >= 1) opponentUsername = opponent === 'X' ? players[0] : players[1];
  // Actually we should determine opponent properly:
  if (players.length === 2) {
    opponentUsername = opponent === 'X' ? players[0] : players[1];
  } else if (players.length === 1) {
    // only one human in room; opponent might be AI
    if (room.aiEnabled) {
      // AI wins
      finishRound(room, opponent, opponentUsername);
      return;
    } else {
      // no opponent -> declare nothing; reset
      room.board = "---------";
      broadcastToRoom(room.name, { type: "status", text: "Turn timed out; board reset" });
      broadcastToRoom(room.name, { type: "board", board: room.board });
      startTurnTimer(room);
      return;
    }
  }

  // award win to opponent
  finishRound(room, opponent, opponentUsername);
}

function finishRound(room, result, winningUsernameCandidate) {
  // result: 'X' or 'O' or 'draw'
  clearRoomTimer(room);
  if (result === 'draw') {
    broadcastToRoom(room.name, { type: "result", result: "draw", board: room.board });
  } else {
    // determine username who played that mark
    let winnerUsername = null;
    if (room.players.length >= 1) {
      if (room.players[0] && result === 'X') winnerUsername = room.players[0];
      if (room.players[1] && result === 'O') winnerUsername = room.players[1];
    }
    // fallback: use provided
    if (!winnerUsername) winnerUsername = winningUsernameCandidate || "AI";

    // update leaderboard
    if (!leaderboard[winnerUsername]) leaderboard[winnerUsername] = 0;
    leaderboard[winnerUsername] += 1;
    saveLeaderboard();

    broadcastToRoom(room.name, { type: "result", result: result, winner: winnerUsername, board: room.board });
    broadcastToRoom(room.name, { type: "leaderboard", table: leaderboard });
  }

  // reset board for next match
  room.board = "---------";
  room.turn = "X";
  broadcastToRoom(room.name, { type: "board", board: room.board });
  // restart timer for next game
  startTurnTimer(room);
}

// Broadcast helpers
function sendToWs(ws, obj) {
  try { ws.send(JSON.stringify(obj)); } catch (e) {}
}

function broadcastToRoom(roomName, obj) {
  const room = rooms[roomName];
  if (!room) return;
  const msg = JSON.stringify(obj);
  for (const username of room.players) {
    const cws = connections[username];
    if (cws && cws.readyState === WebSocket.OPEN) {
      try { cws.send(msg); } catch (e) {}
    }
  }
  for (const username of room.spectators) {
    const cws = connections[username];
    if (cws && cws.readyState === WebSocket.OPEN) {
      try { cws.send(msg); } catch (e) {}
    }
  }
}

// --- REST endpoints for room list & leaderboard ---
app.get("/rooms", (req, res) => {
  const list = Object.values(rooms).map(r => ({
    name: r.name,
    players: r.players.length,
    spectators: r.spectators.length,
    aiEnabled: r.aiEnabled,
    timerSeconds: r.timerSeconds
  }));
  res.json(list);
});

app.get("/leaderboard", (req, res) => {
  res.json(leaderboard);
});

// --- Matchmaking: simple queue: pair two players into auto room ---
function tryMatchmaking() {
  while (matchQueue.length >= 2) {
    const a = matchQueue.shift();
    const b = matchQueue.shift();
    const roomName = `room_${Date.now()}_${Math.floor(Math.random()*1000)}`;
    createRoom(roomName, { timerSeconds: 5, aiEnabled: false });
    const room = rooms[roomName];
    // assign players
    room.players.push(a.username);
    room.players.push(b.username);

    sendToWs(connections[a.username], { type: "matched", room: roomName, mark: "X" });
    sendToWs(connections[b.username], { type: "matched", room: roomName, mark: "O" });

    // Broadcast initial board
    broadcastToRoom(roomName, { type: "board", board: room.board });
    broadcastToRoom(roomName, { type: "status", text: `Matched ${a.username} vs ${b.username}` });

    // start timer
    startTurnTimer(room);
  }
}

// --- WebSocket message handling ---
wss.on("connection", (ws) => {
  let username = null;
  let joinedRoom = null;
  console.log("conn");
  ws.on("message", (raw) => {
    let data;
   // console.log(raw)
    try { data = JSON.parse(raw); console.log(data); } catch (e) {console.log(data); return; }

    // LOGIN
    if (data.type === "login") {
      username = data.username;
      connections[username] = ws;
      if (!leaderboard[username]) leaderboard[username] = 0;
      sendToWs(ws, { type: "login_ok", username, wins: leaderboard[username] });
      return;
    }

    // JOIN or CREATE ROOM
    if (data.type === "joinRoom") {
      if (!username) { sendToWs(ws, { type: "error", message: "Login first" }); return; }
      const roomName = data.room;
      const asSpectator = !!data.spectator;
      const createIfMissing = data.createIfMissing !== false;

      if (!rooms[roomName] && createIfMissing) createRoom(roomName, { timerSeconds: data.timerSeconds || 5, aiEnabled: !!data.aiEnabled, aiPlays: data.aiPlays || "O" });
      const room = rooms[roomName];
      if (!room) { sendToWs(ws, { type: "error", message: "Room does not exist" }); return; }

      // add user
      if (asSpectator) {
        if (!room.spectators.includes(username)) room.spectators.push(username);
      } else {
        if (!room.players.includes(username)) {
          if (room.players.length < 2) {
            room.players.push(username);
          } else {
            // room full -> invite to be spectator
            room.spectators.push(username);
            sendToWs(ws, { type: "notice", message: "Room full; joined as spectator" });
          }
        }
      }

      joinedRoom = roomName;
      sendToWs(ws, { type: "joined", room: roomName, board: room.board, players: room.players, aiEnabled: room.aiEnabled });
      broadcastToRoom(roomName, { type: "status", text: `${username} joined ${asSpectator ? "as spectator" : "the room"}` });

      // start timer if two players or AI vs human
      if (room.players.length >= 1) {
        startTurnTimer(room);
      }
      saveRoomsMetadata();
      return;
    }

    // MATCHMAKE
    if (data.type === "joinMatchQueue") {
      if (!username) { sendToWs(ws, { type: "error", message: "Login first" }); return; }
      // Avoid duplicate queue entries
      if (!matchQueue.find(e => e.username === username)) {
        matchQueue.push({ username });
        sendToWs(ws, { type: "queued" });
      }
      tryMatchmaking();
      return;
    }

    // MOVE
    if (data.type === "move") {
      if (!username || !joinedRoom) { sendToWs(ws, { type: "error", message: "Join a room first" }); return; }
      const room = rooms[joinedRoom];
      if (!room) return;

      // check which mark user controls
      const playerIndex = room.players.indexOf(username);
      if (playerIndex === -1) { sendToWs(ws, { type: "error", message: "Spectators cannot play" }); return; }
      const mark = playerIndex === 0 ? 'X' : 'O';

      // only allow move if it's that mark's turn
      if (room.turn !== mark) {
        sendToWs(ws, { type: "error", message: "Not your turn" });
        return;
      }

      const index = data.index;
      if (index < 0 || index > 8) return;

      if (room.board[index] !== '-') {
        sendToWs(ws, { type: "error", message: "Cell occupied" });
        return;
      }

      room.board = makeMove(room.board, index, mark);
      // broadcast move
      broadcastToRoom(joinedRoom, { type: "move", index, mark, board: room.board });

      // check winner
      const res = checkWinner(room.board);
      if (res) {
        finishRound(room, res, username);
      } else {
        // switch turn
        room.turn = room.turn === 'X' ? 'O' : 'X';
        startTurnTimer(room);
      }
      return;
    }

    // RESET
    if (data.type === "reset") {
      if (!joinedRoom) return;
      const room = rooms[joinedRoom];
      room.board = "---------";
      room.turn = "X";
      broadcastToRoom(joinedRoom, { type: "board", board: room.board });
      broadcastToRoom(joinedRoom, { type: "status", text: `${username} reset the board` });
      startTurnTimer(room);
      return;
    }

    // ENABLE AI for room
    if (data.type === "setAI") {
      if (!joinedRoom) return;
      const room = rooms[joinedRoom];
      room.aiEnabled = !!data.enabled;
      room.aiPlays = data.aiPlays || room.aiPlays;
      broadcastToRoom(joinedRoom, { type: "status", text: `AI ${room.aiEnabled ? 'enabled' : 'disabled'} in room` });
      saveRoomsMetadata();
      return;
    }

    // CHAT message
    if (data.type === "chat") {
      if (!joinedRoom) return;
      const msgText = data.message || "";
      const payload = { type: "chat", from: username, message: msgText, ts: Date.now() };
      // send to everyone in room
      broadcastToRoom(joinedRoom, payload);
      return;
    }

    // REQUEST leaderboards or rooms - handled via HTTP endpoints
    // (client can GET /leaderboard and /rooms)
  });

  ws.on("close", () => {
    if (username) {
      delete connections[username];
      // remove from any room lists
      if (joinedRoom && rooms[joinedRoom]) {
        const r = rooms[joinedRoom];
        r.players = r.players.filter(u => u !== username);
        r.spectators = r.spectators.filter(u => u !== username);
        broadcastToRoom(joinedRoom, { type: "status", text: `${username} disconnected` });
      }
    }
  });
});

// Start the HTTP + WS server
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
});
