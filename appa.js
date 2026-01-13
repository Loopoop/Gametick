const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

// ================= CONFIG =================
const PORT = process.env.PORT || 3000;
const DATA_DIR = __dirname;
const LEADERBOARD_FILE = path.join(DATA_DIR, "leaderboard.json");
const ROOMS_FILE = path.join(DATA_DIR, "rooms.json");

// ================= SERVER =================
const app = express();
app.use(express.json());
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ================= STATE =================
let rooms = {};
let connections = {};
let leaderboard = {};
let matchQueue = [];

// ================= LOAD DATA =================
if (fs.existsSync(LEADERBOARD_FILE)) {
  try { leaderboard = JSON.parse(fs.readFileSync(LEADERBOARD_FILE)); }
  catch { leaderboard = {}; }
}

if (fs.existsSync(ROOMS_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(ROOMS_FILE));
    for (const r of saved) {
      rooms[r.name] = {
        name: r.name,
        board: "---------",
        players: [],
        spectators: [],
        turn: "X",
        aiEnabled: r.aiEnabled || false,
        aiPlays: r.aiPlays || "O"
      };
    }
  } catch {}
}

// ================= PERSIST =================
function saveLeaderboard() {
  fs.writeFileSync(LEADERBOARD_FILE, JSON.stringify(leaderboard, null, 2));
}

function saveRoomsMetadata() {
  fs.writeFileSync(
    ROOMS_FILE,
    JSON.stringify(
      Object.values(rooms).map(r => ({
        name: r.name,
        aiEnabled: r.aiEnabled,
        aiPlays: r.aiPlays
      })),
      null,
      2
    )
  );
}

// ================= GAME LOGIC =================
const WIN_LINES = [
  [0,1,2],[3,4,5],[6,7,8],
  [0,3,6],[1,4,7],[2,5,8],
  [0,4,8],[2,4,6]
];

function checkWinner(board) {
  for (const [a,b,c] of WIN_LINES) {
    if (board[a] !== '-' && board[a] === board[b] && board[b] === board[c]) {
      return board[a];
    }
  }
  if (!board.includes('-')) return "draw";
  return null;
}

function makeMove(board, index, mark) {
  if (board[index] !== '-') return board;
  return board.slice(0,index) + mark + board.slice(index+1);
}

// ================= AI (MINIMAX) =================
function bestMoveMinimax(board, ai) {
  const human = ai === "X" ? "O" : "X";

  function minimax(b, player) {
    const res = checkWinner(b);
    if (res === ai) return 10;
    if (res === human) return -10;
    if (res === "draw") return 0;

    let scores = [];
    for (let i=0;i<9;i++) {
      if (b[i] === '-') {
        scores.push(
          minimax(
            b.slice(0,i) + player + b.slice(i+1),
            player === "X" ? "O" : "X"
          )
        );
      }
    }
    return player === ai ? Math.max(...scores) : Math.min(...scores);
  }

  let best = -Infinity;
  let move = null;
  for (let i=0;i<9;i++) {
    if (board[i] === '-') {
      const score = minimax(
        board.slice(0,i) + ai + board.slice(i+1),
        human
      );
      if (score > best) {
        best = score;
        move = i;
      }
    }
  }
  return move;
}

// ================= ROOM HELPERS =================
function createRoom(name, opts={}) {
  if (rooms[name]) return rooms[name];
  rooms[name] = {
    name,
    board: "---------",
    players: [],
    spectators: [],
    turn: "X",
    aiEnabled: !!opts.aiEnabled,
    aiPlays: opts.aiPlays || "O"
  };
  saveRoomsMetadata();
  return rooms[name];
}

function broadcast(roomName, data) {
  console.log(data);
  const r = rooms[roomName];
  if (!r) return;
  const msg = JSON.stringify(data);
  console.log(msg);
  [...r.players, ...r.spectators].forEach(u => {
    const ws = connections[u];
    if (ws?.readyState === WebSocket.OPEN) ws.send(msg);
  });
}

// ================= REST =================
app.get("/rooms", (req,res)=>{
  res.json(Object.values(rooms).map(r=>({
    name:r.name,
    players:r.players.length,
    spectators:r.spectators.length,
    aiEnabled:r.aiEnabled
  })));
});

app.get("/leaderboard",(req,res)=>res.json(leaderboard));

// ================= MATCHMAKING =================
function tryMatchmaking() {
  while (matchQueue.length >= 2) {
    const a = matchQueue.shift();
    const b = matchQueue.shift();
    const room = createRoom(`room_${Date.now()}`);
    room.players.push(a.username, b.username);
    connections[a.username].send(JSON.stringify({type:"matched",room:room.name,mark:"X"}));
    connections[b.username].send(JSON.stringify({type:"matched",room:room.name,mark:"O"}));
    broadcast(room.name,{type:"board",board:room.board});
  }
}

// ================= WS =================
wss.on("connection", ws => {
  let username = null;
  let joinedRoom = null;

  ws.on("message", raw => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    if (data.type === "login") {
      username = data.username;
      connections[username] = ws;
      leaderboard[username] ??= 0;
      ws.send(JSON.stringify({type:"login_ok",username,wins:leaderboard[username]}));
      return;
    }

    if (data.type === "joinRoom") {
      const r = createRoom(data.room,{aiEnabled:data.aiEnabled,aiPlays:data.aiPlays});
      joinedRoom = r.name;
      if (data.spectator) r.spectators.push(username);
      else if (r.players.length < 2) r.players.push(username);
      else r.spectators.push(username);
      ws.send(JSON.stringify({type:"joined",room:r.name,board:r.board,players:r.players}));
      broadcast(r.name,{type:"status",text:`${username} joined`});
      return;
    }

    if (data.type === "joinMatchQueue") {
      matchQueue.push({username});
      ws.send(JSON.stringify({type:"queued"}));
      tryMatchmaking();
      return;
    }

    if (data.type === "move") {
      const r = rooms[joinedRoom];
      if (!r) return;
      const idx = r.players.indexOf(username);
      if (idx === -1) return;
      const mark = idx === 0 ? "X" : "O";
      if (r.turn !== mark) return;

      r.board = makeMove(r.board,data.index,mark);
      broadcast(joinedRoom,{type:"move",index:data.index,mark,board:r.board});

      const res = checkWinner(r.board);
      if (res) {
        if (res !== "draw") {
          const winner = res === "X" ? r.players[0] : r.players[1] || "AI";
          leaderboard[winner] = (leaderboard[winner]||0)+1;
          saveLeaderboard();
          broadcast(joinedRoom,{type:"result",winner});
        } else {
          broadcast(joinedRoom,{type:"result",result:"draw"});
        }
        r.board="---------"; r.turn="X";
        broadcast(joinedRoom,{type:"board",board:r.board});
        return;
      }

      r.turn = r.turn === "X" ? "O" : "X";

      if (r.aiEnabled && r.aiPlays === r.turn) {
        const aiMove = bestMoveMinimax(r.board,r.turn);
        if (aiMove !== null) {
          r.board = makeMove(r.board,aiMove,r.turn);
          broadcast(joinedRoom,{type:"move",index:aiMove,mark:r.turn,board:r.board});
          const aiRes = checkWinner(r.board);
          if (aiRes) {
            broadcast(joinedRoom,{type:"result",winner:"AI"});
            r.board="---------"; r.turn="X";
            broadcast(joinedRoom,{type:"board",board:r.board});
          } else {
            r.turn = r.turn === "X" ? "O" : "X";
          }
        }
      }
      return;
    }

    if (data.type === "reset") {
      const r = rooms[joinedRoom];
      if (!r) return;
      r.board="---------"; r.turn="X";
      broadcast(joinedRoom,{type:"board",board:r.board});
      return;
    }

    if (data.type === "chat") {
     // broadcast(joinedRoom,{type:"chat",message:data.message});
      ws.send(JSON.stringify({type:"chat",message:`from ${data.username} :  ${data.message}`}));
      console.log(data.message)
    }
  });

  ws.on("close",()=>{
    delete connections[username];
    if (joinedRoom && rooms[joinedRoom]) {
      const r = rooms[joinedRoom];
      r.players = r.players.filter(u=>u!==username);
      r.spectators = r.spectators.filter(u=>u!==username);
      broadcast(joinedRoom,{type:"status",text:`${username} left`});
    }
  });
});

// ================= START =================
server.listen(PORT,/*"0.0.0.0",*/()=>{
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
